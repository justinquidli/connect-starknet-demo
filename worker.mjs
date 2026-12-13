import { RpcProvider, TypedDataRevision } from 'starknet';
import indexHtml from './index.html';
import seedLinks from './seed-links.json';

const STARKNET_UPPER_BOUND = 1n << 251n;
const DEFAULT_CONNECT_API = 'https://api.connect.quid.li';
const DEFAULT_RPCS = {
  SN_MAIN: 'https://starknet-rpc.publicnode.com',
  SN_SEPOLIA: 'https://starknet-sepolia-rpc.publicnode.com',
};

// In-isolate fallback when KV is not bound
const memChallenges = new Map();
const memLinksByDid = new Map();
const memDidByAlias = new Map();
const memDidByAddr = new Map();
let seeded = false;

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
      aliases: Array.isArray(item.aliases) ? item.aliases : [],
      starknetWalletAddress: normalized,
      chainId: item.chainId || 'SN_SEPOLIA',
      linkedAt: item.linkedAt || new Date().toISOString(),
    };
    memLinksByDid.set(record.did, record);
    memDidByAddr.set(normalized, record.did);
    if (record.handle) memDidByAlias.set(aliasKey(record.platform, record.handle), record.did);
    for (const a of record.aliases) memDidByAlias.set(String(a).toLowerCase(), record.did);
  }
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
  const fromKv = await kvGetJson(env, `did:${did}`);
  if (fromKv) return fromKv;
  return memLinksByDid.get(did) || null;
}

async function getDidByAlias(env, key) {
  ensureSeeded();
  if (env.LINKS_KV) {
    const fromKv = await env.LINKS_KV.get(`alias:${key}`);
    if (fromKv) return fromKv;
  }
  return memDidByAlias.get(key) || null;
}

async function getDidByAddress(env, normalizedAddr) {
  ensureSeeded();
  if (env.LINKS_KV) {
    const fromKv = await env.LINKS_KV.get(`addr:${normalizedAddr}`);
    if (fromKv) return fromKv;
  }
  return memDidByAddr.get(normalizedAddr) || null;
}

async function saveLink(env, record) {
  ensureSeeded();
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

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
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
        const body = await request.json().catch(() => ({}));
        const normalizedAddress = normalizeStarknetAddress(body.address);
        if (!normalizedAddress) return jsonResponse({ error: 'Invalid Starknet address' }, 400);

        const platform = String(body.platform || 'twitter').trim().toLowerCase();
        const handle = String(body.handle || '').trim().replace(/^@/, '');
        if (!handle) return jsonResponse({ error: 'Enter your Connect handle/username first' }, 400);

        const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
        let connectRes = null;
        try {
          connectRes = await fetchLiveConnectExposed(env, buildRecipientPayload(platform, handle), apiKey);
        } catch (err) {
          connectRes = { ok: false, status: 0, data: { error: err instanceof Error ? err.message : String(err) } };
        }

        const realDidSlug = connectRes?.ok ? connectRes.data?.profile?.did : null;
        const did = realDidSlug ? `did:privy:${realDidSlug}` : `did:privy:local-demo-${handle.toLowerCase()}`;
        const chainId = body.chainId === 'SN_SEPOLIA' ? 'SN_SEPOLIA' : 'SN_MAIN';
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
        const body = await request.json().catch(() => ({}));
        const normalizedAddress = normalizeStarknetAddress(body.address);
        if (!normalizedAddress) return jsonResponse({ error: 'Invalid Starknet address' }, 400);

        let challenge = (await kvGetJson(env, `challenge:${body.nonce}`)) || memChallenges.get(body.nonce);
        if (!challenge) return jsonResponse({ error: 'Challenge not found or already used' }, 400);

        memChallenges.delete(body.nonce);
        if (env.LINKS_KV) await env.LINKS_KV.delete(`challenge:${body.nonce}`);

        if (challenge.address !== normalizedAddress) {
          return jsonResponse({ error: 'Address mismatch with challenge' }, 400);
        }
        if (!Array.isArray(body.signature) || body.signature.length === 0) {
          return jsonResponse({ error: 'Signature must be a non-empty felt array' }, 400);
        }

        const rpcUrl =
          (typeof body.rpcUrl === 'string' && body.rpcUrl.trim()) ||
          (challenge.chainId === 'SN_SEPOLIA'
            ? env.STARKNET_SEPOLIA_RPC_URL || DEFAULT_RPCS.SN_SEPOLIA
            : env.STARKNET_MAINNET_RPC_URL || DEFAULT_RPCS.SN_MAIN);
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
          return jsonResponse(
            {
              verified: false,
              error: notDeployed
                ? 'Starknet account is not deployed on-chain yet. Deploy your account before linking.'
                : rpcError || 'Account contract returned invalid signature',
              rpcUrl,
              chainId: challenge.chainId,
              normalizedAddress,
            },
            notDeployed ? 400 : 401,
          );
        }

        const aliases = collectAliases(challenge.platform, challenge.handle, challenge.connectData);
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
          rpcUrl,
          mergedProfile: overlayStarknet(challenge.connectData || { accounts: [] }, linkRecord),
        });
      }

      if (request.method === 'POST' && url.pathname === '/lookup/handle') {
        const body = await request.json().catch(() => ({}));
        const platform = String(body.platform || 'twitter').trim().toLowerCase();
        const value = String(body.value || '').trim();
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
        if (!value) return jsonResponse({ error: 'Missing handle/value' }, 400);

        const live = await fetchLiveConnectExposed(env, buildRecipientPayload(platform, value), apiKey);
        const liveDidSlug = live.ok ? live.data?.profile?.did : null;
        const did =
          (liveDidSlug ? `did:privy:${liveDidSlug}` : null) ||
          (await getDidByAlias(env, aliasKey(platform, value))) ||
          null;
        const linkRecord = did ? await getLinkByDid(env, did) : null;

        if (!live.ok && !linkRecord) {
          return jsonResponse(
            { direction: 'handle -> connect + starknet', source: 'live-connect-api', status: live.status, error: live.data },
            live.status || 502,
          );
        }

        return jsonResponse({
          direction: 'handle -> connect + starknet',
          source: live.ok ? 'live-connect-api + starknet-overlay' : 'starknet-overlay',
          response: overlayStarknet(live.ok ? live.data : { accounts: [] }, linkRecord),
        });
      }

      if (request.method === 'POST' && url.pathname === '/lookup/starknet') {
        const body = await request.json().catch(() => ({}));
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
        } catch {}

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
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  },
};
