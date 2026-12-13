# Quidli Connect × Starknet — Track 1 Sepolia Prototype

**Live demo (Sepolia):** https://connect-starknet-demo.quidli-starknet.workers.dev

A lightweight, zero-Cairo prototype demonstrating **Track 1 (Cross-Ecosystem Identity)** for [Quidli Connect](https://connect.quid.li) on Starknet Sepolia:

1. **Link a Starknet wallet via SNIP-12 Rev 1:** Connect **Bramble**, **Ready (Argent)**, or **Braavos**, sign a `LinkWallet` typed-data challenge bound to a Connect DID, and verify it on-chain against the account contract's `is_valid_signature` via `starknet.js`.
2. **Bidirectional Connect lookup:** Resolve social handles (`X / Twitter`, Connect username, Farcaster, GitHub, Telegram) to live Connect profiles (EVM + Solana + Starknet + Quidli score), and reverse-lookup any padded or unpadded Starknet address back to the owner's Connect profile.
3. **Pay by handle via Bramble:** Resolve a recipient's handle via Connect and send a real Sepolia STRK transfer directly from your connected Starknet wallet (no backend custody).

## Quick Start

```bash
npm install
npm start
```

Open **http://localhost:3456** in Chrome with **Bramble** (or Ready / Braavos) installed on **Starknet Sepolia**.

> **Pre-seeded demo handle:** `X / Twitter` → `ahn_going` (and `Connect username` → `justin`) is pre-seeded in `seed-links.json` with a deployed Sepolia address (`0x075227e0247afe521854636f3b85bb7c5e440b0519f77c0fe9e8ab78adc3982a`), so you can test lookup and pay-by-handle immediately out of the box, or link your own wallet + handle (persisted locally to `links.json`).

## Architecture Notes

- **Zero custom Cairo:** Verification uses standard SNIP-12 Rev 1 + SNIP-6 (`RpcProvider.verifyMessageInStarknet` → `is_valid_signature`).
- **Canonical 66-char addresses:** All Starknet addresses are normalized to lowercase zero-padded `0x` + 64 hex chars before storage and lookup.
- **Read-only against live Connect:** Reads real profiles from `https://api.connect.quid.li/lookup/exposed` and overlays verified Starknet links locally. In production Connect (`sns-backend`), social handle ownership is verified via Privy OAuth before linking.
- **Account deployment note:** Starknet account contracts must be deployed on-chain before `is_valid_signature` can verify a signature (fresh `$0` counterfactual accounts need a first outgoing tx after funding from [faucet.starknet.io](https://faucet.starknet.io/)).

## Track 2 (Next)

Cold-handle auto-provisioning (deriving deterministic counterfactual Starknet addresses via Privy `chain_type: 'starknet'`) and API-initiated sends via an audited session-key account + paymaster are scoped separately as Track 2.

## Environment Variables (Optional)

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3456` | Local HTTP port |
| `CONNECT_API_BASE_URL` | `https://api.connect.quid.li` | Connect API base URL |
| `CONNECT_API_KEY` | *(empty)* | Optional `x-api-key` for paid Connect profiles |
| `STARKNET_SEPOLIA_RPC_URL` | `https://starknet-sepolia-rpc.publicnode.com` | Starknet Sepolia JSON-RPC |
| `STARKNET_MAINNET_RPC_URL` | `https://starknet-rpc.publicnode.com` | Starknet Mainnet JSON-RPC |
