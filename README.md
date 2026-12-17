# fiberRoom

**Pay-to-Enter, End-to-End Encrypted Group Chat powered by Nervos CKB & Fiber Network Hosted LSP (`v0.11.0-rc2`).**

> **Live Hosted Demo (PWA, Desktop & Mobile):** https://fiber-room.pages.dev  
> **Demo Video (End-to-End Live Walkthrough):** https://youtu.be/xUWO0LMZE2U  
> **Live Fiber Hosted LSP (`fnn v0.11.0-rc2`, Testnet):** `https://fiber-lsp.nervos.eu.cc`  
> **Zero Mocked Steps:** Every channel deposit, ticket unlock, `0.1 CKB` micro-tip, `@member` transfer, group red packet, and cooperative L1 channel close executes real non-custodial Fiber settlements on CKB Testnet.

---

## 1. Project Overview

**fiberRoom** lets anyone spin up a pay-to-enter, end-to-end encrypted private chat room in seconds — with **0% platform fees**, **zero server-side message storage**, and **100% non-custodial browser-side Fiber channel signing**.

Instead of relying on centralized paywall bots (which take 10–30% fees and custody funds) or cloud chat databases (which expose private group discussions), fiberRoom binds **cryptographic room access** directly to **Fiber Network off-chain payment settlement**:

1. A host creates an encrypted room (`AES-256-GCM`) and sets any entry ticket price in CKB.
2. A guest opens the `?room=...` invite link, requests a real Fiber invoice, and pays off-chain through their own non-custodial Fiber channel.
3. Once the host verifies invoice settlement (`Paid`), the 256-bit `roomKey` is sealed via **ECDH P-256** specifically for that guest's ephemeral public key — unlocking the room with zero trusted intermediaries.

---

## 2. Target Users, Market Research & Product-Market Fit

### The Problem
- **High platform take-rates & custody risk:** Paid Telegram groups (InviteMember, LaunchPass), Discord paywalls, Patreon, and Knowledge Planet charge **10–30% fees**, enforce payout delays, and can freeze creator revenue.
- **Micro-payments are broken on L1 & Web2:** Tipping `$0.01` on a great alpha call, dropping a 5-person group red packet, or charging `1 CKB` for a 1-hour AMA is uneconomical with credit card rails (`$0.30 + 2.9%`) or slow L1 block confirmations.
- **Privacy & ephemerality:** Alpha trading rooms, OTC desks, and independent research groups do not want sensitive discussions archived on third-party servers.

### Target Users
1. **Crypto Alpha & Research Groups:** Analysts and traders monetizing high-signal rooms with instant settlement and zero middleman cut.
2. **Paid Q&A / Expert Office Hours / AMAs:** Creators running ad-hoc, link-based paid sessions where attendees pay once to enter and tip individual answers (`0.1 CKB`).
3. **Web3 Communities & DAOs:** Privacy-first working groups using native CKB `@member` transfers and non-custodial group red packets to incentivize participation.

### Why Fiber Network Is Essential Here
- **Sub-cent fees & off-chain speed:** Enables `0.1 CKB` micro-tips, multi-share group red packets, and instant pay-to-enter tickets without waiting for L1 block confirmations.
- **Hosted LSP (`v0.11.0-rc2`) + Browser WASM Signing:** Eliminates the biggest Web3 UX barrier — users never install or sync a local Fiber node, yet still retain full self-custody of their `RootSigner` keys and V2 MuSig2 channel commitments inside the browser.

---

## 3. What Works Now (100% Live — Zero Mocked Steps)

- **Non-Custodial Browser Fiber Signer (WASM):** Compiles Nervos's official [`fiber-lsp-sdk`](https://github.com/nervosnetwork/fiber/tree/v0.11.0-rc2/crates/fiber-lsp-sdk) to WebAssembly (`crates/fiber-lsp-wasm`). Private keys and V2 MuSig2 nonces stay in the user's browser (`IndexedDB`) and never touch the server.
- **1-Click CKB Wallet Onboarding + Auto-Inbound Liquidity:** Connect **JoyID**, **MetaMask (Omnilock)**, or **OKX** via `@ckb-ccc/connector-react` to deposit CKB and open a private V2 channel (`open_channel_with_external_funding`). Our LSP automatically funds `~50 CKB` of inbound (`Recv`) capacity on every new channel so hosts and members can receive payments immediately.
- **Cryptographically Enforced Pay-to-Enter Rooms:** AES-256-GCM encrypted messages over a RAM-only zero-knowledge WebSocket relay (`wss://fiber-lsp.nervos.eu.cc/relay`), with a live **Privacy & Fiber Audit** panel showing ciphertext-only relay payloads and real `payment_hash` settlements.
- **In-Chat Social Payments:**
  - **⚡ `0.1 CKB` Message Micro-Tips** on any peer message.
  - **⇄ Direct `@member` Transfers** generating encrypted settlement cards in chat.
  - **🧧 Non-Custodial Group Red Packets** (random lucky shares `≥ 0.1 CKB`, settled on-demand via Fiber when claimed, with instant sender-offline detection).
- **WeChat-Style Multi-Room & Mobile PWA:** Simultaneous multi-room sidebar with unread badges, auto-generated editable user profile & avatar, local-only rejoin keys & recent 200-message cache (permanently wiped on **Burn**), cooperative channel close back to CKB L1, and installable mobile/desktop PWA.

---

## 4. Technical Architecture & Fiber Integration

```mermaid
flowchart TB
    subgraph Browser["Browser Client (PWA · Host / Guest)"]
        UI["React + Vite + Tailwind UI"]
        CCC["CCC Wallet (JoyID / MetaMask / OKX)"]
        WASM["fiber-lsp-sdk (WASM)<br/>RootSigner + V2 MuSig2 Nonce Store (IndexedDB)"]
        CRYPTO["Web Crypto<br/>AES-256-GCM + ECDH P-256 Key Sealing"]
        UI --> CCC
        UI --> WASM
        UI --> CRYPTO
    end

    subgraph LSP["Self-Hosted Fiber LSP Server (fnn v0.11.0-rc2)"]
        NGINX["Nginx (HTTP/2 + TLS + CORS Cache)"]
        RPC["Tenant JSON-RPC & WS /ws (8227/8229)"]
        GW["LSP Gateway /lsp/register (8230)"]
        FNN["Multi-Tenant Fiber LSP Process<br/>Public T + Isolated HostedTenantActors"]
        RELAY["Zero-Knowledge Blind Relay /relay (8231)<br/>RAM-only Ciphertext Fan-out"]
        NGINX --> RPC --> FNN
        NGINX --> GW --> FNN
        NGINX --> RELAY
    end

    CCC -- "CKB Testnet L1 Funding Tx" --> FNN
    WASM <-- "Biscuit Auth RPC + channel_signing WS" --> NGINX
    CRYPTO <-- "Opaque AES-256-GCM Ciphertext" --> RELAY
```

### Fiber `v0.11.0-rc2` Integration Flow
1. **Tenant Registration:** Browser generates a local `RootSigner`, signs `TenantRegistryPayload` (`fiber-hosted-lsp-tenant-registry/v2`), and receives a scoped 30-day Tenant Biscuit token via `/lsp/register`.
2. **External-Funding Channel Open:** Browser allocates V2 MuSig2 public material in WASM → calls `open_channel_with_external_funding` → binds and signs initial commitments in WASM → user signs the L1 funding transaction in JoyID / MetaMask / OKX → `submit_signed_funding_tx`. Our LSP's `auto_accept_channel_ckb_funding_amount` automatically provides `~50 CKB` of `Recv` liquidity.
3. **Off-Chain Settlement (`AddTlc` + `RemoveTlc`):** Both payer and payee browsers subscribe to `channel_signing` over WSS (with resilient polling drain), verify every commitment update inside `fiber-lsp-sdk` WASM (`authorize_outbound`, `authorize_inbound`, `authorize_fulfillment`, `authorize_cancellation`), and submit MuSig2 signatures automatically.
4. **Cooperative Channel Close:** Users can click **Close Channel & Withdraw CKB to L1 Wallet** anytime; WASM computes exact closing transaction fees (`authorize_close_from_status`) and signs `SendClosingSigned` to settle funds back to their L1 wallet.

---

## 5. End-to-End Testing Guide for Judges (~3 Minutes)

No local node or backend setup is required — our live Fiber `v0.11.0-rc2` Hosted LSP is already running at `https://fiber-lsp.nervos.eu.cc`.

1. **Open Window 1 (Host):** Visit **https://fiber-room.pages.dev** and click **Connect LSP** (top-right).
2. **Register & Fund Channel:**
   - Click **1. Register Non-Custodial Tenant**.
   - Connect a CKB Testnet wallet (**JoyID / MetaMask / OKX**; claim testnet CKB from [Nervos Faucet](https://faucet.nervos.org/) if needed) and click **Deposit 200 CKB**.
   - Wait ~15–30s for L1 confirmation → channel goes live with **~100 CKB Send · ~50 CKB Recv**.
3. **Create a Paid Room:**
   - Customize your room title and ticket price (e.g., `1 CKB`), click **Launch Encrypted Paid Room**, and click **Invite** to copy the `?room=...` link.
4. **Open Window 2 (Guest — use a separate Chrome Profile or Incognito window so each user has an independent WASM `IndexedDB` signer):**
   - Paste the invite link, open **Connect LSP** to register & fund Guest's channel (Step 2).
   - Click **Request Ticket Invoice** → **Pay 1 CKB to Unlock** → watch real-time Fiber settlement unlock the encrypted room.
5. **Test In-Chat Fiber Features:**
   - Send encrypted messages & emojis (inspect **Live Privacy & Fiber Audit** on desktop).
   - Click **⚡ Tip 0.1 CKB** on a peer's message, click **⇄** to transfer CKB to `@member`, or click **🎁** to drop a **Group Red Packet** and grab it from the other window.
   - Optionally test **Close Channel & Withdraw CKB to L1 Wallet** in Settings.

---

## 6. Current Limitations & Findings from Testing

- **Online Signing Requirement (Non-Custodial Boundary):** Because private keys stay strictly inside browser WASM, both payer and payee tabs must remain open during MuSig2 commitment signing (and red-packet senders must remain online while members grab). We added real-time presence checks (`canReceive` and `senderOnline`) to disable/mark expired actions immediately rather than timing out.
- **Latency Optimization Findings:** Early testing showed ~18s per cross-tenant tip due to uncached CORS `OPTIONS` preflights on every JSON-RPC call, redundant `dry_run` RPCs, and synchronous `IndexedDB` writes on the hot path. After enabling HTTP/2 + 24-hour CORS preflight caching in Nginx, debouncing `IndexedDB` persistence, parallelizing resolution syncs, and removing redundant `dry_run` calls, end-to-end 2-hop non-custodial settlement dropped to **~6–7s** across 8 sequential MuSig2 signing rounds.
- **Single-Asset Scope:** Currently configured for CKB on Testnet; UDT/stablecoin channels (`SUSD` / `cWBTC`) are planned next.

---

## 7. Roadmap & Go-to-Market Strategy

### Product Roadmap
1. **Multi-Asset Stablecoin Support (`SUSD` / `cWBTC` / `USDI`):** Enable USD-denominated room tickets, micro-tips, and red packets over Fiber UDT channels so creators avoid CKB price volatility.
2. **Always-On Background Signer (Tauri Desktop / Mobile Companion):** Leverage Fiber's Deferred Delivery with a lightweight local background signer so hosts and red-packet senders can settle payments even when their browser tab is closed.
3. **Time-Limited Passes & Paid Media:** Automatic room key rotation for daily/monthly passes and encrypted pay-per-view research PDFs/images.
4. **Self-Hostable LSP One-Click Kit:** Package our `fnn v0.11.0-rc2` + gateway + blind relay Docker/systemd template so any community can operate its own sovereign LSP.

### Go-to-Market (GTM)
- **Phase 1 (CKB Ecosystem Wedge):** Onboard CKB alpha groups, dev office hours, and NFT/DOB communities with zero setup friction (`?room=...` links + 0% platform fee + auto-funded inbound liquidity).
- **Phase 2 (Creator Migration):** Target crypto researchers and trading signal hosts on X and Telegram frustrated by 10–30% platform cuts and bot custody risks.
- **Phase 3 (LSP Operator Ecosystem):** Open-source the stack so regional LSP operators can run fiberRoom instances and earn routing fees on Fiber Network.

---

## 8. Local Development

Prebuilt WASM artifacts are committed under `src/wasm/`, so no Rust toolchain is required to run or build the frontend:

```bash
npm install
npm run dev
```

Build for production:

```bash
npm run build
```

### Rebuilding the WASM Signer (Optional)

Requires Rust (`wasm32-unknown-unknown`), LLVM `clang` (for `secp256k1-sys`), and `wasm-bindgen-cli` (`0.2.100`):

```bash
cd crates/fiber-lsp-wasm
CC_wasm32_unknown_unknown=/opt/homebrew/opt/llvm/bin/clang \
AR_wasm32_unknown_unknown=/opt/homebrew/opt/llvm/bin/llvm-ar \
cargo build --target wasm32-unknown-unknown --release

wasm-bindgen --target web --out-dir ../../src/wasm \
  target/wasm32-unknown-unknown/release/fiber_lsp_wasm.wasm
```

---

## 9. Builder & Contact

Built solo for **Show Me the Use Case: Fiber Network Product Hackathon**.

- **Developer:** tianlitao (Solo Builder)
- **Telegram:** [@tianlitao](https://t.me/tianlitao)
- **Email:** tianlitao3399@gmail.com
- **GitHub:** https://github.com/tianlitao/fiber_room
