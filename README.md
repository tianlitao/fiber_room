# fiberRoom

**Pay-to-Enter Ephemeral End-to-End Encrypted Chat powered by Nervos CKB & Fiber Network Hosted LSP (`v0.11.0-rc2`).**

Create a private alpha group, paid AMA, or OTC negotiation room in seconds — zero platform fees, zero chat database, and 100% non-custodial browser-side Fiber channel signing.

---

## Key Features

- **Non-Custodial Browser Fiber Signer (WASM)**: Compiles Nervos's official [`fiber-lsp-sdk`](https://github.com/nervosnetwork/fiber/tree/v0.11.0-rc2/crates/fiber-lsp-sdk) to WebAssembly (`crates/fiber-lsp-wasm`). Your `RootSigner` secp256k1 key and MuSig2 nonces never leave your browser (`IndexedDB`).
- **One-Click CKB L1 Wallet Onboarding**: Connect JoyID, MetaMask (Omnilock), or OKX via `@ckb-ccc/connector-react` to fund and open a private V2 Fiber channel (`open_channel_with_external_funding`) directly against a Fiber Hosted LSP.
- **Instant Pay-to-Enter Ticket Paywall**: Hosts set any CKB ticket price. Guests pay over Fiber off-chain channels with sub-second settlement; once the Host verifies `Paid`, the 256-bit AES-GCM `roomKey` is sealed via **ECDH P-256** specifically for that guest.
- **Zero-Server-Storage E2E Encryption**: All messages are encrypted client-side with **AES-256-GCM** using Web Crypto. The minimal RAM-only WebSocket relay (`wss://fiber-lsp.nervos.eu.cc/relay`) sees only opaque ciphertext and stores nothing on disk.
- **In-Chat Micro-Tips**: Tip any message `0.1 CKB` directly over Fiber off-chain channels.
- **Local-Only Host Resume & Guest Key Cache**: Hosts can resume hosting an active room after refresh (or permanently burn the local `roomKey`), and paid guests won't be asked to pay twice on accidental reload — all stored strictly on the user's own device.

---

## Architecture

```text
┌──────────────────────────────┐        ┌────────────────────────────────────┐
│  Browser (Host / Guest)      │        │  Fiber Hosted LSP (fnn v0.11.0-rc2)│
│  ──────────────────────────  │        │  https://fiber-lsp.nervos.eu.cc    │
│  • CCC Wallet (JoyID/MM/OKX) │──L1───▶│  • Public T Routing Node (Testnet) │
│  • fiber-lsp-sdk (WASM)      │◀─WSS──▶│  • Tenant Biscuit Auth + V2 MuSig2 │
│    - RootSigner in IndexedDB │        │  • /lsp/register & /inbound-invoice│
│    - Auto channel_signing    │        └────────────────────────────────────┘
│  • Web Crypto (AES-256-GCM   │
│    + ECDH P-256 key sealing) │        ┌────────────────────────────────────┐
│                              │◀─WSS──▶│  Zero-Knowledge Blind Relay        │
│                              │        │  wss://fiber-lsp.nervos.eu.cc/relay│
└──────────────────────────────┘        │  (RAM-only ciphertext fan-out)     │
                                        └────────────────────────────────────┘
```

### Payment & Key Exchange Flow

1. **Tenant Registration**: Browser generates a local `RootSigner`, signs a `TenantRegistryPayload` (`fiber-hosted-lsp-tenant-registry/v2`), and receives a scoped 30-day Tenant Biscuit token.
2. **Channel Opening**: Browser allocates V2 MuSig2 signing material in WASM, requests `open_channel_with_external_funding`, verifies and signs initial commitments in WASM, and signs the L1 funding transaction with the user's CKB wallet.
3. **Receive Capacity**: Hosts activate inbound liquidity (`20 CKB`) via a one-click off-chain payment to the LSP's Public T node.
4. **Ticket Settlement**: Guest requests a ticket → Host issues a Fiber Testnet invoice and authorizes the inbound TLC in WASM → Guest authorizes the outbound TLC and pays via `send_payment` → both browser WASM signers automatically verify and sign `AddTlc` + `RemoveTlc(Fulfill)` → Host detects `Paid` and sends the ECDH-sealed `roomKey` to the Guest.

---

## Quick Start (Frontend)

Prebuilt WASM artifacts are committed under `src/wasm/`, so no Rust toolchain is required to run or build the web app:

```bash
npm install
npm run dev
```

Build for production:

```bash
npm run build
```

### Rebuilding the WASM Signer (Optional)

Requires Rust (`wasm32-unknown-unknown` target), LLVM `clang` (for `secp256k1-sys`), and `wasm-bindgen-cli` (`0.2.100`):

```bash
cd crates/fiber-lsp-wasm
CC_wasm32_unknown_unknown=/opt/homebrew/opt/llvm/bin/clang \
AR_wasm32_unknown_unknown=/opt/homebrew/opt/llvm/bin/llvm-ar \
cargo build --target wasm32-unknown-unknown --release

wasm-bindgen --target web --out-dir ../../src/wasm \
  target/wasm32-unknown-unknown/release/fiber_lsp_wasm.wasm
```

---

## Built For

**Show Me the Use Case: Fiber Network Product Hackathon** (Nervos CKB & Fiber Network).
