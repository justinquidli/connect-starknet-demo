import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { RpcProvider, TypedDataRevision } from 'starknet';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_PATH = path.join(__dirname, 'seed-links.json');
const STORE_PATH = path.join(__dirname, 'links.json');

const PORT = Number(process.env.PORT || 3456);
const CONNECT_API_BASE = (process.env.CONNECT_API_BASE_URL || 'https://api.connect.quid.li').replace(/\/$/, '');
const DEFAULT_API_KEY = process.env.CONNECT_API_KEY || '';
const STARKNET_UPPER_BOUND = 1n << 251n;
const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 20;

const RPC_URLS = Object.freeze({
  SN_MAIN: 'https://starknet-rpc.publicnode.com',
  SN_SEPOLIA: 'https://starknet-sepolia-rpc.publicnode.com',
});

const challenges = new Map();
const linksByDid = new Map();
const didByAlias = new Map(); // `${platform}:${valueLower}` -> did
const didByStarknetAddress = new Map(); // 66-char normalized -> did
const rateLimits = new Map();

// Immutable pre-seeded demo records (read-only)
const seededLinksByDid = new Map();
const seededDidByAlias = new Map();
const seededDidByAddr = new Map();
const seededDids = new Set();
const seededAliases = new Set();
const seededAddresses = new Set();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function normalizeStarknetAddress(addr) {
  if (typeof addr !== 'string') return null;
  const trimmed = addr.trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(trimmed)) return null;
  const val = BigInt(trimmed);
  if (val <= 0n || val >= STARKNET_UPPER_BOUND) return null;
  return `0x${val.toString(16).padStart(64, '0')}`;
}

function aliasKey(platform, value) {
  return `${String(platform).toLowerCase()}:${String(value).trim().replace(/^@/, '').toLowerCase()}`;
}

function registerSeedRecord(item) {
  const normalized = normalizeStarknetAddress(item.starknetWalletAddress);
  if (!item.did || !normalized) return;
  const record = {
    did: item.did,
    platform: item.platform || 'twitter',
    handle: item.handle || '',
    aliases: Array.isArray(item.aliases) ? item.aliases.map((a) => String(a).toLowerCase()) : [],
    starknetWalletAddress: normalized,
    chainId: item.chainId || 'SN_SEPOLIA',
    linkedAt: item.linkedAt || new Date().toISOString(),
    connectSnapshot: item.connectSnapshot || null,
  };
  seededLinksByDid.set(record.did, record);
  seededDidByAddr.set(normalized, record.did);
  seededDids.add(record.did);
  seededAddresses.add(normalized);

  linksByDid.set(record.did, record);
  didByStarknetAddress.set(normalized, record.did);

  if (record.handle) {
    const primary = aliasKey(record.platform, record.handle);
    seededDidByAlias.set(primary, record.did);
    seededAliases.add(primary);
    didByAlias.set(primary, record.did);
  }
  for (const alias of record.aliases) {
    seededDidByAlias.set(alias, record.did);
    seededAliases.add(alias);
    didByAlias.set(alias, record.did);
  }
}

function loadInitialLinks() {
  if (fs.existsSync(SEED_PATH)) {
    try {
      const seedItems = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
      if (Array.isArray(seedItems)) {
        for (const item of seedItems) registerSeedRecord(item);
      }
    } catch (err) {
      console.warn('Warning: failed to load seed-links.json:', err.message);
    }
  }

  if (!fs.existsSync(STORE_PATH)) return;
  try {
    const items = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const normalized = normalizeStarknetAddress(item.starknetWalletAddress);
      if (!item.did || !normalized) continue;
      const aliases = Array.isArray(item.aliases) ? item.aliases.map((a) => String(a).toLowerCase()) : [];
      if (item.handle) aliases.push(aliasKey(item.platform || 'twitter', item.handle));
      if (isSeededProtected({ did: item.did, aliases, address: normalized })) continue;

      const record = {
        did: item.did,
        platform: item.platform || 'twitter',
        handle: item.handle || '',
        aliases: [...new Set(aliases)],
        starknetWalletAddress: normalized,
        chainId: item.chainId || 'SN_SEPOLIA',
        linkedAt: item.linkedAt || new Date().toISOString(),
        connectSnapshot: item.connectSnapshot || null,
      };
      linksByDid.set(record.did, record);
      didByStarknetAddress.set(normalized, record.did);
      for (const alias of record.aliases) {
        didByAlias.set(alias, record.did);
      }
    }
  } catch (err) {
    console.warn(`Warning: failed to load ${path.basename(STORE_PATH)}:`, err.message);
  }
}

function isSeededProtected({ did = null, aliases = [], address = null }) {
  if (did && seededDids.has(did)) return true;
  if (address && seededAddresses.has(address)) return true;
  for (const alias of aliases) {
    if (seededAliases.has(String(alias).toLowerCase())) return true;
  }
  return false;
}

function persistLinks() {
  try {
    const serialized = [...linksByDid.values()].map((r) => ({
      did: r.did,
      platform: r.platform,
      handle: r.handle,
      aliases: r.aliases || [],
      starknetWalletAddress: r.starknetWalletAddress,
      chainId: r.chainId,
      linkedAt: r.linkedAt,
    }));
    fs.writeFileSync(STORE_PATH, JSON.stringify(serialized, null, 2) + '\n', 'utf8');
  } catch (err) {
    console.warn('Warning: failed to persist links.json:', err.message);
  }
}

loadInitialLinks();

function pruneExpiredChallenges() {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [nonce, rec] of challenges) {
    if (!rec || typeof rec.expiresAt !== 'number' || nowSec > rec.expiresAt) {
      challenges.delete(nonce);
    }
  }
}

setInterval(pruneExpiredChallenges, 60_000).unref();

function checkRateLimit(key) {
  const now = Date.now();
  if (rateLimits.size > 1000) {
    for (const [k, entry] of rateLimits) {
      if (entry.resetAt <= now) rateLimits.delete(k);
    }
  }
  let entry = rateLimits.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateLimits.set(key, entry);
  }
  entry.count += 1;
  if (entry.count > RATE_LIMIT_MAX) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

function buildRecipientPayload(platform, rawValue) {
  const val = String(rawValue || '').trim();
  if (platform === 'username') {
    return { type: 'username', id: val.replace(/^@/, '').toLowerCase() };
  }
  if (platform === 'wallet') {
    return { type: 'wallet', id: val };
  }
  if (platform === 'email' || platform === 'phone') {
    return { type: platform, id: val };
  }
  const cleaned = val.replace(/^@/, '');
  if (/^\d+$/.test(cleaned) && (platform === 'farcaster' || platform === 'telegram' || platform === 'discord')) {
    return { type: platform, id: cleaned };
  }
  return { type: platform, username: cleaned };
}

async function fetchLiveConnectExposed(recipient, apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  const key = (apiKey || DEFAULT_API_KEY).trim();
  if (key) headers['x-api-key'] = key;

  const res = await fetch(`${CONNECT_API_BASE}/lookup/exposed`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ recipient }),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { ok: res.ok, status: res.status, data: json };
}

function collectAliases(platform, handle, connectData) {
  const aliases = new Set([aliasKey(platform, handle)]);
  const profile = connectData?.profile;
  if (profile?.username) aliases.add(aliasKey('username', profile.username));
  if (Array.isArray(connectData?.accounts)) {
    for (const acc of connectData.accounts) {
      if (acc.platform && acc.socialId) aliases.add(aliasKey(acc.platform, acc.socialId));
      if (acc.platform && acc.username) aliases.add(aliasKey(acc.platform, acc.username));
    }
  }
  return [...aliases];
}

function overlayStarknet(connectData, linkRecord) {
  if (!connectData) return null;
  if (!linkRecord) return connectData;
  const profile = connectData.profile
    ? {
        ...connectData.profile,
        defaultStarknetWalletAddress: linkRecord.starknetWalletAddress,
      }
    : {
        did: linkRecord.did,
        username: linkRecord.handle,
        displayName: linkRecord.handle,
        defaultEthWalletAddress: null,
        defaultSolanaWalletAddress: null,
        defaultStarknetWalletAddress: linkRecord.starknetWalletAddress,
        scores: {},
      };
  return {
    ...connectData,
    profile,
    _localStarknetOverlay: {
      verifiedOnChain: true,
      chainId: linkRecord.chainId,
      linkedAt: linkRecord.linkedAt,
      starknetWalletAddress: linkRecord.starknetWalletAddress,
    },
  };
}

function buildLinkTypedData({ did, normalizedAddress, nonce, expiresAt, chainId }) {
  return {
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      LinkWallet: [
        { name: 'action', type: 'shortstring' },
        { name: 'account', type: 'ContractAddress' },
        { name: 'did', type: 'string' },
        { name: 'nonce', type: 'shortstring' },
        { name: 'expiresAt', type: 'u128' },
      ],
    },
    primaryType: 'LinkWallet',
    domain: {
      name: 'Quidli Connect',
      version: '1',
      chainId,
      revision: TypedDataRevision.ACTIVE,
    },
    message: {
      action: 'link_wallet',
      account: normalizedAddress,
      did,
      nonce,
      expiresAt,
    },
  };
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(data, null, 2));
}

async function readJson(req) {
  const contentType = String(req.headers['content-type'] || '');
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json');
  }

  const contentLength = req.headers['content-length'];
  if (contentLength !== undefined && Number(contentLength) > MAX_BODY_BYTES) {
    throw new HttpError(413, 'Request body too large');
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return parsed;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://localhost:${PORT}`);

    if (req.method === 'GET' && url.pathname === '/') {
      const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/challenge') {
      const clientIp = req.socket?.remoteAddress || 'unknown';
      const limit = checkRateLimit(`/challenge:${clientIp}`);
      if (!limit.allowed) {
        return sendJson(
          res,
          429,
          { error: 'Too many requests. Please wait and try again.' },
          { 'Retry-After': String(limit.retryAfterSec) },
        );
      }

      pruneExpiredChallenges();
      const body = await readJson(req);
      const normalizedAddress = normalizeStarknetAddress(body.address);
      if (!normalizedAddress) {
        return sendJson(res, 400, { error: 'Invalid Starknet address' });
      }
      const platform = String(body.platform || 'twitter').trim().toLowerCase();
      const handle = String(body.handle || '').trim().replace(/^@/, '');
      if (!handle) {
        return sendJson(res, 400, { error: 'Enter your Connect handle/username first' });
      }
      const chainId = body.chainId === undefined || body.chainId === '' ? 'SN_SEPOLIA' : String(body.chainId);
      if (!Object.prototype.hasOwnProperty.call(RPC_URLS, chainId)) {
        return sendJson(res, 400, { error: 'Unsupported chainId. Use SN_SEPOLIA or SN_MAIN.' });
      }

      if (isSeededProtected({ aliases: [aliasKey(platform, handle)], address: normalizedAddress })) {
        return sendJson(res, 403, { error: 'Pre-seeded demo links are read-only and cannot be overwritten.' });
      }

      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      const recipient = buildRecipientPayload(platform, handle);
      let connectRes = null;
      try {
        connectRes = await fetchLiveConnectExposed(recipient, apiKey);
      } catch (err) {
        console.error('Connect lookup error during /challenge:', err instanceof Error ? err.message : String(err));
        connectRes = { ok: false, status: 0, data: null };
      }

      const realDidSlug = connectRes?.ok ? connectRes.data?.profile?.did : null;
      const did = realDidSlug ? `did:privy:${realDidSlug}` : `did:privy:local-demo-${handle.toLowerCase()}`;
      const aliases = collectAliases(platform, handle, connectRes?.ok ? connectRes.data : null);

      if (isSeededProtected({ did, aliases, address: normalizedAddress })) {
        return sendJson(res, 403, { error: 'Pre-seeded demo links are read-only and cannot be overwritten.' });
      }

      const nonce = randomBytes(12).toString('hex');
      const expiresAt = Math.floor(Date.now() / 1000) + 300;
      const typedData = buildLinkTypedData({ did, normalizedAddress, nonce, expiresAt, chainId });

      challenges.set(nonce, {
        did,
        platform,
        handle,
        address: normalizedAddress,
        chainId,
        expiresAt,
        typedData,
        connectStatus: connectRes?.status ?? 0,
        connectData: connectRes?.ok ? connectRes.data : null,
      });

      return sendJson(res, 200, {
        nonce,
        address: normalizedAddress,
        did,
        matchedLiveConnect: Boolean(realDidSlug),
        connectStatus: connectRes?.status ?? 0,
        chainId,
        expiresAt,
        typedData,
      });
    }

    if (req.method === 'POST' && url.pathname === '/verify') {
      const clientIp = req.socket?.remoteAddress || 'unknown';
      const limit = checkRateLimit(`/verify:${clientIp}`);
      if (!limit.allowed) {
        return sendJson(
          res,
          429,
          { error: 'Too many requests. Please wait and try again.' },
          { 'Retry-After': String(limit.retryAfterSec) },
        );
      }

      pruneExpiredChallenges();
      const body = await readJson(req);
      const normalizedAddress = normalizeStarknetAddress(body.address);
      if (!normalizedAddress) {
        return sendJson(res, 400, { error: 'Invalid Starknet address' });
      }
      if (typeof body.nonce !== 'string' || !body.nonce.trim()) {
        return sendJson(res, 400, { error: 'Missing challenge nonce' });
      }
      const challenge = challenges.get(body.nonce);
      if (!challenge) {
        return sendJson(res, 400, { error: 'Challenge not found or already used' });
      }
      challenges.delete(body.nonce);

      const nowSec = Math.floor(Date.now() / 1000);
      if (typeof challenge.expiresAt !== 'number' || nowSec > challenge.expiresAt) {
        return sendJson(res, 400, { error: 'Challenge expired' });
      }

      if (challenge.address !== normalizedAddress) {
        return sendJson(res, 400, { error: 'Address mismatch with challenge' });
      }
      if (!Array.isArray(body.signature) || body.signature.length === 0) {
        return sendJson(res, 400, { error: 'Signature must be a non-empty felt array' });
      }

      const aliases = collectAliases(challenge.platform, challenge.handle, challenge.connectData);
      if (isSeededProtected({ did: challenge.did, aliases, address: normalizedAddress })) {
        return sendJson(res, 403, { error: 'Pre-seeded demo links are read-only and cannot be overwritten.' });
      }

      if (!Object.prototype.hasOwnProperty.call(RPC_URLS, challenge.chainId)) {
        return sendJson(res, 400, { error: 'Unsupported chainId' });
      }
      const rpcUrl = RPC_URLS[challenge.chainId];
      const provider = new RpcProvider({ nodeUrl: rpcUrl });

      let verified = false;
      let notDeployed = false;
      try {
        verified = await provider.verifyMessageInStarknet(challenge.typedData, body.signature, normalizedAddress);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        notDeployed = /Contract not found|CONTRACT_NOT_FOUND/i.test(msg);
        console.error('Starknet verification error:', msg);
      }

      if (!verified) {
        return sendJson(res, notDeployed ? 400 : 401, {
          verified: false,
          error: notDeployed
            ? 'Starknet account is not deployed on-chain yet. Deploy your account before linking.'
            : 'Signature verification failed',
          chainId: challenge.chainId,
          normalizedAddress,
        });
      }

      const linkRecord = {
        did: challenge.did,
        platform: challenge.platform,
        handle: challenge.handle,
        aliases,
        starknetWalletAddress: normalizedAddress,
        chainId: challenge.chainId,
        linkedAt: new Date().toISOString(),
        connectSnapshot: challenge.connectData,
      };

      linksByDid.set(challenge.did, linkRecord);
      didByStarknetAddress.set(normalizedAddress, challenge.did);
      for (const alias of aliases) didByAlias.set(alias, challenge.did);
      persistLinks();

      return sendJson(res, 200, {
        verified: true,
        did: challenge.did,
        matchedLiveConnect: Boolean(challenge.connectData?.profile),
        starknetWalletAddress: normalizedAddress,
        chainId: challenge.chainId,
        mergedProfile: overlayStarknet(challenge.connectData || { accounts: [] }, linkRecord),
      });
    }

    if (req.method === 'POST' && url.pathname === '/lookup/handle') {
      const body = await readJson(req);
      const platform = String(body.platform || 'twitter').trim().toLowerCase();
      const value = String(body.value || '').trim();
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      if (!value) {
        return sendJson(res, 400, { error: 'Missing handle/value' });
      }

      const recipient = buildRecipientPayload(platform, value);
      let live = { ok: false, status: 502, data: null };
      try {
        live = await fetchLiveConnectExposed(recipient, apiKey);
      } catch (err) {
        console.error('Connect lookup error during /lookup/handle:', err instanceof Error ? err.message : String(err));
      }

      const liveDidSlug = live.ok ? live.data?.profile?.did : null;
      const key = aliasKey(platform, value);
      const did =
        (liveDidSlug ? `did:privy:${liveDidSlug}` : null) ||
        seededDidByAlias.get(key) ||
        didByAlias.get(key) ||
        null;
      const linkRecord = did ? seededLinksByDid.get(did) || linksByDid.get(did) || null : null;

      if (!live.ok && !linkRecord) {
        const safeStatus = live.status === 404 ? 404 : 502;
        return sendJson(res, safeStatus, {
          direction: 'handle -> connect + starknet',
          source: 'live-connect-api',
          status: live.status,
          error: live.status === 404 ? 'Profile not found' : 'Upstream Connect lookup failed',
        });
      }

      return sendJson(res, 200, {
        direction: 'handle -> connect + starknet',
        source: live.ok ? 'live-connect-api + local-starknet-overlay' : 'local-starknet-overlay',
        response: overlayStarknet(live.ok ? live.data : { accounts: [] }, linkRecord),
      });
    }

    if (req.method === 'POST' && url.pathname === '/lookup/starknet') {
      const body = await readJson(req);
      const normalized = normalizeStarknetAddress(body.address);
      if (!normalized) {
        return sendJson(res, 400, { error: 'Invalid Starknet address' });
      }
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      const did = seededDidByAddr.get(normalized) || didByStarknetAddress.get(normalized);
      const linkRecord = did ? seededLinksByDid.get(did) || linksByDid.get(did) : null;

      if (!linkRecord) {
        return sendJson(res, 200, {
          direction: 'starknet -> connect profile',
          normalizedAddress: normalized,
          found: false,
          response: null,
        });
      }

      let connectData = linkRecord.connectSnapshot || { accounts: [] };
      try {
        const live = await fetchLiveConnectExposed(buildRecipientPayload(linkRecord.platform, linkRecord.handle), apiKey);
        if (live.ok && live.data?.profile) {
          connectData = live.data;
          linkRecord.connectSnapshot = live.data;
        }
      } catch (err) {
        console.error('Connect lookup error during /lookup/starknet:', err instanceof Error ? err.message : String(err));
      }

      return sendJson(res, 200, {
        direction: 'starknet -> connect profile',
        normalizedAddress: normalized,
        found: true,
        source: connectData?.profile ? 'live-connect-api + local-starknet-overlay' : 'local-starknet-overlay',
        response: overlayStarknet(connectData, linkRecord),
      });
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    if (err instanceof HttpError) {
      return sendJson(res, err.status, { error: err.message });
    }
    console.error('Unhandled server error:', err);
    sendJson(res, 500, { error: 'Internal server error' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Quidli Connect x Starknet demo running at http://localhost:${PORT} (Connect API: ${CONNECT_API_BASE})`);
});
