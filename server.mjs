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

const DEFAULT_RPCS = {
  SN_MAIN: process.env.STARKNET_MAINNET_RPC_URL || 'https://starknet-rpc.publicnode.com',
  SN_SEPOLIA: process.env.STARKNET_SEPOLIA_RPC_URL || 'https://starknet-sepolia-rpc.publicnode.com',
};

const challenges = new Map();
const linksByDid = new Map();
const didByAlias = new Map(); // `${platform}:${valueLower}` -> did
const didByStarknetAddress = new Map(); // 66-char normalized -> did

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

function loadInitialLinks() {
  const fileToLoad = fs.existsSync(STORE_PATH) ? STORE_PATH : SEED_PATH;
  if (!fs.existsSync(fileToLoad)) return;
  try {
    const items = JSON.parse(fs.readFileSync(fileToLoad, 'utf8'));
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const normalized = normalizeStarknetAddress(item.starknetWalletAddress);
      if (!item.did || !normalized) continue;
      const record = {
        did: item.did,
        platform: item.platform || 'twitter',
        handle: item.handle || '',
        aliases: Array.isArray(item.aliases) ? item.aliases : [],
        starknetWalletAddress: normalized,
        chainId: item.chainId || 'SN_SEPOLIA',
        linkedAt: item.linkedAt || new Date().toISOString(),
        connectSnapshot: item.connectSnapshot || null,
      };
      linksByDid.set(record.did, record);
      didByStarknetAddress.set(normalized, record.did);
      if (record.handle) {
        didByAlias.set(aliasKey(record.platform, record.handle), record.did);
      }
      for (const alias of record.aliases) {
        didByAlias.set(String(alias).toLowerCase(), record.did);
      }
    }
  } catch (err) {
    console.warn(`Warning: failed to load ${path.basename(fileToLoad)}:`, err.message);
  }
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
    signal: AbortSignal.timeout(10000),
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

function collectAndRegisterAliases(did, platform, handle, connectData) {
  const aliases = new Set();
  const primary = aliasKey(platform, handle);
  aliases.add(primary);
  didByAlias.set(primary, did);

  const profile = connectData?.profile;
  if (profile?.username) {
    const k = aliasKey('username', profile.username);
    aliases.add(k);
    didByAlias.set(k, did);
  }
  if (Array.isArray(connectData?.accounts)) {
    for (const acc of connectData.accounts) {
      if (acc.platform && acc.socialId) {
        const k = aliasKey(acc.platform, acc.socialId);
        aliases.add(k);
        didByAlias.set(k, did);
      }
      if (acc.platform && acc.username) {
        const k = aliasKey(acc.platform, acc.username);
        aliases.add(k);
        didByAlias.set(k, did);
      }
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

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data, null, 2));
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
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
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';

      const recipient = buildRecipientPayload(platform, handle);
      let connectRes = null;
      try {
        connectRes = await fetchLiveConnectExposed(recipient, apiKey);
      } catch (err) {
        connectRes = { ok: false, status: 0, data: { error: err instanceof Error ? err.message : String(err) } };
      }

      const realDidSlug = connectRes?.ok ? connectRes.data?.profile?.did : null;
      const did = realDidSlug ? `did:privy:${realDidSlug}` : `did:privy:local-demo-${handle.toLowerCase()}`;
      const chainId = body.chainId === 'SN_SEPOLIA' ? 'SN_SEPOLIA' : 'SN_MAIN';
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
      const body = await readJson(req);
      const normalizedAddress = normalizeStarknetAddress(body.address);
      if (!normalizedAddress) {
        return sendJson(res, 400, { error: 'Invalid Starknet address' });
      }
      const challenge = challenges.get(body.nonce);
      if (!challenge) {
        return sendJson(res, 400, { error: 'Challenge not found or already used' });
      }
      challenges.delete(body.nonce);

      if (challenge.address !== normalizedAddress) {
        return sendJson(res, 400, { error: 'Address mismatch with challenge' });
      }
      if (!Array.isArray(body.signature) || body.signature.length === 0) {
        return sendJson(res, 400, { error: 'Signature must be a non-empty felt array' });
      }

      const rpcUrl = (typeof body.rpcUrl === 'string' && body.rpcUrl.trim()) || DEFAULT_RPCS[challenge.chainId];
      const provider = new RpcProvider({ nodeUrl: rpcUrl });

      let verified = false;
      let rpcError = null;
      try {
        verified = await provider.verifyMessageInStarknet(challenge.typedData, body.signature, normalizedAddress);
      } catch (err) {
        rpcError = err instanceof Error ? err.message : String(err);
      }

      if (!verified) {
        const notDeployed = rpcError && /Contract not found|CONTRACT_NOT_FOUND/i.test(rpcError);
        return sendJson(res, notDeployed ? 400 : 401, {
          verified: false,
          error: notDeployed
            ? 'Starknet account is not deployed on-chain yet. Deploy your account before linking.'
            : rpcError || 'Account contract returned invalid signature',
          rpcUrl,
          chainId: challenge.chainId,
          normalizedAddress,
        });
      }

      const aliases = collectAndRegisterAliases(challenge.did, challenge.platform, challenge.handle, challenge.connectData);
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
      persistLinks();

      return sendJson(res, 200, {
        verified: true,
        did: challenge.did,
        matchedLiveConnect: Boolean(challenge.connectData?.profile),
        starknetWalletAddress: normalizedAddress,
        chainId: challenge.chainId,
        rpcUrl,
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
      const live = await fetchLiveConnectExposed(recipient, apiKey);

      const liveDidSlug = live.ok ? live.data?.profile?.did : null;
      const did =
        (liveDidSlug ? `did:privy:${liveDidSlug}` : null) ||
        didByAlias.get(aliasKey(platform, value)) ||
        null;
      const linkRecord = did ? linksByDid.get(did) || null : null;

      if (!live.ok && !linkRecord) {
        return sendJson(res, live.status || 502, {
          direction: 'handle -> connect + starknet',
          source: 'live-connect-api',
          status: live.status,
          error: live.data,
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
      const did = didByStarknetAddress.get(normalized);
      const linkRecord = did ? linksByDid.get(did) : null;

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
      } catch {}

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
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Quidli Connect × Starknet demo running at http://localhost:${PORT} (Connect API: ${CONNECT_API_BASE})`);
});
