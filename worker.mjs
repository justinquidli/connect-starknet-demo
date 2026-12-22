import { RpcProvider, TypedDataRevision } from 'starknet';
import indexHtml from './index.html';
import seedLinks from './seed-links.json';

const STARKNET_UPPER_BOUND = 1n << 251n;
const DEFAULT_CONNECT_API = 'https://api.connect.quid.li';
const RPC_URLS = Object.freeze({
  SN_MAIN: 'https://starknet-rpc.publicnode.com',
  SN_SEPOLIA: 'https://starknet-sepolia-rpc.publicnode.com',
});
const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 20;

// In-isolate fallback when KV is not bound
const memChallenges = new Map();
const memLinksByDid = new Map();
const memDidByAlias = new Map();
const memDidByAddr = new Map();
const rateLimits = new Map();

// Immutable pre-seeded demo records (read-only)
const seededLinksByDid = new Map();
const seededDidByAlias = new Map();
const seededDidByAddr = new Map();
const seededDids = new Set();
const seededAliases = new Set();
const seededAddresses = new Set();
let seeded = false;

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

function ensureSeeded() {
  if (seeded) return;
  seeded = true;
  for (const item of seedLinks) {
    const normalized = normalizeStarknetAddress(item.starknetWalletAddress);
    if (!item.did || !normalized) continue;
    const record = {
      did: item.did,
      platform: item.platform || 'twitter',
      handle: item.handle || '',
      aliases: Array.isArray(item.aliases) ? item.aliases.map((a) => String(a).toLowerCase()) : [],
      starknetWalletAddress: normalized,
      chainId: item.chainId || 'SN_SEPOLIA',
      linkedAt: item.linkedAt || new Date().toISOString(),
    };
    seededLinksByDid.set(record.did, record);
    seededDidByAddr.set(normalized, record.did);
    seededDids.add(record.did);
    seededAddresses.add(normalized);

    memLinksByDid.set(record.did, record);
    memDidByAddr.set(normalized, record.did);

    if (record.handle) {
      const primary = aliasKey(record.platform, record.handle);
      seededDidByAlias.set(primary, record.did);
      seededAliases.add(primary);
      memDidByAlias.set(primary, record.did);
    }
    for (const a of record.aliases) {
      seededDidByAlias.set(a, record.did);
      seededAliases.add(a);
      memDidByAlias.set(a, record.did);
    }
  }
}

function isSeededProtected({ did = null, aliases = [], address = null }) {
  ensureSeeded();
  if (did && seededDids.has(did)) return true;
  if (address && seededAddresses.has(address)) return true;
  for (const a of aliases) {
    if (seededAliases.has(String(a).toLowerCase())) return true;
  }
  return false;
}

function pruneExpiredChallenges() {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [nonce, rec] of memChallenges) {
    if (!rec || typeof rec.expiresAt !== 'number' || nowSec > rec.expiresAt) {
      memChallenges.delete(nonce);
    }
  }
}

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

function getClientIp(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

async function readJsonBody(request) {
  const contentType = request.headers.get('content-type') || '';
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json');
  }

  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > MAX_BODY_BYTES) {
    throw new HttpError(413, 'Request body too large');
  }

  let raw = '';
  const reader = request.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder();
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        try { await reader.cancel(); } catch {}
        throw new HttpError(413, 'Request body too large');
      }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  }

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

async function kvGetJson(env, key) {
  if (!env.LINKS_KV) return null;
  const raw = await env.LINKS_KV.get(key);
  return raw ? JSON.parse(raw) : null;
}

async function kvPutJson(env, key, value, ttlSeconds) {
  if (!env.LINKS_KV) return;
  await env.LINKS_KV.put(key, JSON.stringify(value), ttlSeconds ? { expirationTtl: ttlSeconds } : undefined);
}

async function getLinkByDid(env, did) {
  ensureSeeded();
  if (seededLinksByDid.has(did)) return seededLinksByDid.get(did);
  const fromKv = await kvGetJson(env, `did:${did}`);
  if (fromKv) return fromKv;
  return memLinksByDid.get(did) || null;
}

async function getDidByAlias(env, key) {
  ensureSeeded();
  if (seededDidByAlias.has(key)) return seededDidByAlias.get(key);
  if (env.LINKS_KV) {
    const fromKv = await env.LINKS_KV.get(`alias:${key}`);
    if (fromKv) return fromKv;
  }
  return memDidByAlias.get(key) || null;
}

async function getDidByAddress(env, normalizedAddr) {
  ensureSeeded();
  if (seededDidByAddr.has(normalizedAddr)) return seededDidByAddr.get(normalizedAddr);
  if (env.LINKS_KV) {
    const fromKv = await env.LINKS_KV.get(`addr:${normalizedAddr}`);
    if (fromKv) return fromKv;
  }
  return memDidByAddr.get(normalizedAddr) || null;
}

async function saveLink(env, record) {
  ensureSeeded();
  if (
    isSeededProtected({
      did: record.did,
      aliases: record.aliases || [],
      address: record.starknetWalletAddress,
    })
  ) {
    throw new HttpError(403, 'Pre-seeded demo links are read-only and cannot be overwritten.');
  }

  memLinksByDid.set(record.did, record);
  memDidByAddr.set(record.starknetWalletAddress, record.did);
  for (const a of record.aliases || []) memDidByAlias.set(a, record.did);

  if (env.LINKS_KV) {
    await kvPutJson(env, `did:${record.did}`, record);
    await env.LINKS_KV.put(`addr:${record.starknetWalletAddress}`, record.did);
    for (const a of record.aliases || []) {
      await env.LINKS_KV.put(`alias:${a}`, record.did);
    }
  }
}

function randomHex(byteLen) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function buildRecipientPayload(platform, rawValue) {
  const val = String(rawValue || '').trim();
  if (platform === 'username') return { type: 'username', id: val.replace(/^@/, '').toLowerCase() };
  if (platform === 'wallet') return { type: 'wallet', id: val };
  if (platform === 'email' || platform === 'phone') return { type: platform, id: val };
  const cleaned = val.replace(/^@/, '');
  if (/^\d+$/.test(cleaned) && (platform === 'farcaster' || platform === 'telegram' || platform === 'discord')) {
    return { type: platform, id: cleaned };
  }
  return { type: platform, username: cleaned };
}

async function fetchLiveConnectExposed(env, recipient, apiKey) {
  const base = (env.CONNECT_API_BASE_URL || DEFAULT_CONNECT_API).replace(/\/$/, '');
  const headers = { 'Content-Type': 'application/json' };
  const key = (apiKey || env.CONNECT_API_KEY || '').trim();
  if (key) headers['x-api-key'] = key;

  const res = await fetch(`${base}/lookup/exposed`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ recipient }),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { ok: res.ok, status: res.status, data: json };
}

function collectAliases(platform, handle, connectData) {
  const set = new Set([aliasKey(platform, handle)]);
  if (connectData?.profile?.username) set.add(aliasKey('username', connectData.profile.username));
  if (Array.isArray(connectData?.accounts)) {
    for (const acc of connectData.accounts) {
      if (acc.platform && acc.socialId) set.add(aliasKey(acc.platform, acc.socialId));
      if (acc.platform && acc.username) set.add(aliasKey(acc.platform, acc.username));
    }
  }
  return [...set];
}

function overlayStarknet(connectData, linkRecord) {
  if (!connectData) return null;
  if (!linkRecord) return connectData;
  const profile = connectData.profile
    ? { ...connectData.profile, defaultStarknetWalletAddress: linkRecord.starknetWalletAddress }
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
    domain: { name: 'Quidli Connect', version: '1', chainId, revision: TypedDataRevision.ACTIVE },
    message: { action: 'link_wallet', account: normalizedAddress, did, nonce, expiresAt },
  };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);

      if (request.method === 'GET' && url.pathname === '/') {
        return new Response(indexHtml, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      if (request.method === 'POST' && url.pathname === '/challenge') {
        const limit = checkRateLimit(`/challenge:${getClientIp(request)}`);
        if (!limit.allowed) {
          return jsonResponse(
            { error: 'Too many requests. Please wait and try again.' },
            429,
            { 'Retry-After': String(limit.retryAfterSec) },
          );
        }

        pruneExpiredChallenges();
        const body = await readJsonBody(request);
        const normalizedAddress = normalizeStarknetAddress(body.address);
        if (!normalizedAddress) return jsonResponse({ error: 'Invalid Starknet address' }, 400);

        const platform = String(body.platform || 'twitter').trim().toLowerCase();
        const handle = String(body.handle || '').trim().replace(/^@/, '');
        if (!handle) return jsonResponse({ error: 'Enter your Connect handle/username first' }, 400);

        const chainId = body.chainId === undefined || body.chainId === '' ? 'SN_SEPOLIA' : String(body.chainId);
        if (!Object.prototype.hasOwnProperty.call(RPC_URLS, chainId)) {
          return jsonResponse({ error: 'Unsupported chainId. Use SN_SEPOLIA or SN_MAIN.' }, 400);
        }

        if (isSeededProtected({ aliases: [aliasKey(platform, handle)], address: normalizedAddress })) {
          return jsonResponse({ error: 'Pre-seeded demo links are read-only and cannot be overwritten.' }, 403);
        }

        const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
        let connectRes = null;
        try {
          connectRes = await fetchLiveConnectExposed(env, buildRecipientPayload(platform, handle), apiKey);
        } catch (err) {
          console.error('Connect lookup error during /challenge:', err instanceof Error ? err.message : String(err));
          connectRes = { ok: false, status: 0, data: null };
        }

        const realDidSlug = connectRes?.ok ? connectRes.data?.profile?.did : null;
        const did = realDidSlug ? `did:privy:${realDidSlug}` : `did:privy:local-demo-${handle.toLowerCase()}`;
        const aliases = collectAliases(platform, handle, connectRes?.ok ? connectRes.data : null);

        if (isSeededProtected({ did, aliases, address: normalizedAddress })) {
          return jsonResponse({ error: 'Pre-seeded demo links are read-only and cannot be overwritten.' }, 403);
        }

        const nonce = randomHex(12);
        const expiresAt = Math.floor(Date.now() / 1000) + 300;
        const typedData = buildLinkTypedData({ did, normalizedAddress, nonce, expiresAt, chainId });

        const record = {
          did,
          platform,
          handle,
          address: normalizedAddress,
          chainId,
          expiresAt,
          typedData,
          connectData: connectRes?.ok ? connectRes.data : null,
        };
        memChallenges.set(nonce, record);
        await kvPutJson(env, `challenge:${nonce}`, record, 300);

        return jsonResponse({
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

      if (request.method === 'POST' && url.pathname === '/verify') {
        const limit = checkRateLimit(`/verify:${getClientIp(request)}`);
        if (!limit.allowed) {
          return jsonResponse(
            { error: 'Too many requests. Please wait and try again.' },
            429,
            { 'Retry-After': String(limit.retryAfterSec) },
          );
        }

        pruneExpiredChallenges();
        const body = await readJsonBody(request);
        const normalizedAddress = normalizeStarknetAddress(body.address);
        if (!normalizedAddress) return jsonResponse({ error: 'Invalid Starknet address' }, 400);

        if (typeof body.nonce !== 'string' || !body.nonce.trim()) {
          return jsonResponse({ error: 'Missing challenge nonce' }, 400);
        }

        const challenge = (await kvGetJson(env, `challenge:${body.nonce}`)) || memChallenges.get(body.nonce);
        if (!challenge) return jsonResponse({ error: 'Challenge not found or already used' }, 400);

        memChallenges.delete(body.nonce);
        if (env.LINKS_KV) await env.LINKS_KV.delete(`challenge:${body.nonce}`);

        const nowSec = Math.floor(Date.now() / 1000);
        if (typeof challenge.expiresAt !== 'number' || nowSec > challenge.expiresAt) {
          return jsonResponse({ error: 'Challenge expired' }, 400);
        }

        if (challenge.address !== normalizedAddress) {
          return jsonResponse({ error: 'Address mismatch with challenge' }, 400);
        }
        if (!Array.isArray(body.signature) || body.signature.length === 0) {
          return jsonResponse({ error: 'Signature must be a non-empty felt array' }, 400);
        }

        const aliases = collectAliases(challenge.platform, challenge.handle, challenge.connectData);
        if (isSeededProtected({ did: challenge.did, aliases, address: normalizedAddress })) {
          return jsonResponse({ error: 'Pre-seeded demo links are read-only and cannot be overwritten.' }, 403);
        }

        if (!Object.prototype.hasOwnProperty.call(RPC_URLS, challenge.chainId)) {
          return jsonResponse({ error: 'Unsupported chainId' }, 400);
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
          return jsonResponse(
            {
              verified: false,
              error: notDeployed
                ? 'Starknet account is not deployed on-chain yet. Deploy your account before linking.'
                : 'Signature verification failed',
              chainId: challenge.chainId,
              normalizedAddress,
            },
            notDeployed ? 400 : 401,
          );
        }

        const linkRecord = {
          did: challenge.did,
          platform: challenge.platform,
          handle: challenge.handle,
          aliases,
          starknetWalletAddress: normalizedAddress,
          chainId: challenge.chainId,
          linkedAt: new Date().toISOString(),
        };
        await saveLink(env, linkRecord);

        return jsonResponse({
          verified: true,
          did: challenge.did,
          matchedLiveConnect: Boolean(challenge.connectData?.profile),
          starknetWalletAddress: normalizedAddress,
          chainId: challenge.chainId,
          mergedProfile: overlayStarknet(challenge.connectData || { accounts: [] }, linkRecord),
        });
      }

      if (request.method === 'POST' && url.pathname === '/lookup/handle') {
        const body = await readJsonBody(request);
        const platform = String(body.platform || 'twitter').trim().toLowerCase();
        const value = String(body.value || '').trim();
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
        if (!value) return jsonResponse({ error: 'Missing handle/value' }, 400);

        let live = { ok: false, status: 502, data: null };
        try {
          live = await fetchLiveConnectExposed(env, buildRecipientPayload(platform, value), apiKey);
        } catch (err) {
          console.error('Connect lookup error during /lookup/handle:', err instanceof Error ? err.message : String(err));
        }

        const liveDidSlug = live.ok ? live.data?.profile?.did : null;
        const did =
          (liveDidSlug ? `did:privy:${liveDidSlug}` : null) ||
          (await getDidByAlias(env, aliasKey(platform, value))) ||
          null;
        const linkRecord = did ? await getLinkByDid(env, did) : null;

        if (!live.ok && !linkRecord) {
          const safeStatus = live.status === 404 ? 404 : 502;
          return jsonResponse(
            {
              direction: 'handle -> connect + starknet',
              source: 'live-connect-api',
              status: live.status,
              error: live.status === 404 ? 'Profile not found' : 'Upstream Connect lookup failed',
            },
            safeStatus,
          );
        }

        return jsonResponse({
          direction: 'handle -> connect + starknet',
          source: live.ok ? 'live-connect-api + starknet-overlay' : 'starknet-overlay',
          response: overlayStarknet(live.ok ? live.data : { accounts: [] }, linkRecord),
        });
      }

      if (request.method === 'POST' && url.pathname === '/lookup/starknet') {
        const body = await readJsonBody(request);
        const normalized = normalizeStarknetAddress(body.address);
        if (!normalized) return jsonResponse({ error: 'Invalid Starknet address' }, 400);

        const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
        const did = await getDidByAddress(env, normalized);
        const linkRecord = did ? await getLinkByDid(env, did) : null;
        if (!linkRecord) {
          return jsonResponse({
            direction: 'starknet -> connect profile',
            normalizedAddress: normalized,
            found: false,
            response: null,
          });
        }

        let connectData = { accounts: [] };
        try {
          const live = await fetchLiveConnectExposed(env, buildRecipientPayload(linkRecord.platform, linkRecord.handle), apiKey);
          if (live.ok && live.data?.profile) connectData = live.data;
        } catch (err) {
          console.error('Connect lookup error during /lookup/starknet:', err instanceof Error ? err.message : String(err));
        }

        return jsonResponse({
          direction: 'starknet -> connect profile',
          normalizedAddress: normalized,
          found: true,
          source: connectData?.profile ? 'live-connect-api + starknet-overlay' : 'starknet-overlay',
          response: overlayStarknet(connectData, linkRecord),
        });
      }

      return jsonResponse({ error: 'Not found' }, 404);
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonResponse({ error: err.message }, err.status);
      }
      console.error('Unhandled worker error:', err);
      return jsonResponse({ error: 'Internal server error' }, 500);
    }
  },
};
