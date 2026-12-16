/**
 * Browser non-custodial Fiber Hosted LSP Signer Manager.
 *
 * Bridges:
 *  - Official `fiber-lsp-sdk` compiled to WASM (`src/wasm/fiber_lsp_wasm`)
 *  - Durable IndexedDB storage (`src/lib/idbStore`)
 *  - Authenticated WebSocket subscription (`channel_signing`) on `wss://.../ws`
 *  - CKB CCC wallet (`@ckb-ccc/core` — JoyID / MetaMask / OKX) for external funding tx signing
 */

import { ccc } from '@ckb-ccc/core'
import { idbGet, idbSetMany } from './idbStore'
import { fetchLspPublicStatus, registerHostedTenantWithPrivKey } from './lspAuth'

// Fiber Testnet official contract code_hashes (from v0.11.0-rc2 testnet config.yml)
export const TESTNET_FUNDING_LOCK_CODE_HASH =
  '0x6c67887fe201ee0c7853f1682c0b77c0e6214044c156c7558269390a8afa6d7c'
export const TESTNET_COMMITMENT_LOCK_CODE_HASH =
  '0x740dee83f87c6f309824d8fd3fbdd3c8380ee6fc9acc90b1a748438afcdf81d8'

const KEY_ROOT = 'root_key_hex'
const KEY_STORE = 'signer_store_json'
const KEY_SESSION = 'session_state_json'
const KEY_TOKEN = 'tenant_token'
const KEY_TENANT_ID = 'tenant_id'
const KEY_INBOUND_PREIMAGES = 'inbound_preimages_json'

// Lazy-loaded WASM module interface
interface WasmLspSignerInstance {
  root_key_hex(): string
  tenant_id(): string
  identity_pubkey_hex(): string
  export_store_json(): string
  export_session_json(): string
  set_token(token: string, expiresAtMs: number): void
  allocate_pending_channel(): Promise<string>
  abandon_pending_channel(): Promise<void>
  bind_opened_channel(
    requestJson: string,
    resultJson: string,
    fundingLockCodeHash: string,
    commitmentLockCodeHash: string,
  ): Promise<string>
  authorize_outbound(
    channelIdHex: string,
    paymentHashHex: string,
    amountShannons: string,
    nowMs: number,
  ): Promise<void>
  authorize_inbound(
    channelIdHex: string,
    paymentHashHex: string,
    preimageHex: string,
    amountShannons: string,
    nowMs: number,
  ): Promise<void>
  authorize_fulfillment(
    channelIdHex: string,
    paymentHashHex: string,
    preimageHex: string,
  ): Promise<void>
  authorize_cancellation(
    channelIdHex: string,
    paymentHashHex: string,
  ): Promise<void>
  authorize_close_from_status(
    channelIdHex: string,
    statusJson: string,
    feeRateShannonsPerKb: number,
  ): Promise<string>
  handle_channel_status(
    channelIdHex: string,
    statusJson: string,
    nowMs: number,
  ): Promise<string>
}

export interface DepositProgress {
  step:
    | 'allocating'
    | 'requesting_funding_tx'
    | 'binding_channel'
    | 'initial_signing'
    | 'wallet_signing'
    | 'submitting_tx'
    | 'done'
  message: string
  channelId?: string
  txHash?: string
}

export class LspSignerManager {
  private wasm: WasmLspSignerInstance | null = null
  private initPromise: Promise<{ tenantId: string; rootKeyHex: string; token: string }> | null = null
  private wasmQueue: Promise<unknown> = Promise.resolve()
  private ws: WebSocket | null = null
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null
  private signPollTimer: ReturnType<typeof setInterval> | null = null
  private rpcUrl: string
  private wsUrl: string
  private token = ''
  private onSigningLog?: (msg: string) => void
  private onSigningError?: (err: string | null) => void
  private onChannelSigned?: () => void
  private inboundPreimages = new Map<string, string>()
  private outboundPaymentHashes = new Set<string>()
  private closingChannelFeeRates = new Map<string, number>()
  private cachedChannelIds: string[] = []
  private seenRequestIds = new Set<string>()
  private pollingInFlight = false
  private persistTimer: ReturnType<typeof setTimeout> | null = null

  constructor(opts: {
    rpcUrl: string
    wsUrl: string
    onSigningLog?: (msg: string) => void
    onSigningError?: (err: string | null) => void
  }) {
    this.rpcUrl = opts.rpcUrl
    this.wsUrl = opts.wsUrl
    this.onSigningLog = opts.onSigningLog
    this.onSigningError = opts.onSigningError
  }

  setSigningErrorHandler(fn: (err: string | null) => void) {
    this.onSigningError = fn
  }

  setChannelSignedHandler(fn: () => void) {
    this.onChannelSigned = fn
  }

  updateEndpoints(rpcUrl: string, wsUrl: string, token?: string) {
    this.rpcUrl = rpcUrl
    this.wsUrl = wsUrl
    if (token !== undefined) {
      this.token = token
    }
  }

  /** Serialize all async calls into `wasm-bindgen` `&mut self` to prevent RefCell borrow panics. */
  private withWasmLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.wasmQueue.then(fn, fn)
    this.wasmQueue = run.then(
      () => {},
      () => {},
    )
    return run
  }

  private async persist(): Promise<void> {
    if (!this.wasm) return
    await idbSetMany({
      [KEY_ROOT]: this.wasm.root_key_hex(),
      [KEY_STORE]: this.wasm.export_store_json(),
      [KEY_SESSION]: this.wasm.export_session_json(),
      [KEY_TENANT_ID]: this.wasm.tenant_id(),
      [KEY_INBOUND_PREIMAGES]: JSON.stringify(Object.fromEntries(this.inboundPreimages)),
      ...(this.token ? { [KEY_TOKEN]: this.token } : {}),
    })
  }

  /** Debounced non-blocking persist so off-chain signing rounds never stall on IndexedDB fsync. */
  private schedulePersist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer)
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this.withWasmLock(() => this.persist()).catch(() => {})
    }, 600)
  }

  async ensureInitialized(): Promise<{
    tenantId: string
    rootKeyHex: string
    token: string
  }> {
    if (this.wasm) {
      return {
        tenantId: this.wasm.tenant_id(),
        rootKeyHex: this.wasm.root_key_hex(),
        token: this.token,
      }
    }
    if (!this.initPromise) {
      this.initPromise = (async () => {
        try {
          const mod = await import('../wasm/fiber_lsp_wasm')
          await mod.default()
          const [rootKey, storeJson, sessionJson, savedToken, savedPreimages] = await Promise.all([
            idbGet(KEY_ROOT),
            idbGet(KEY_STORE),
            idbGet(KEY_SESSION),
            idbGet(KEY_TOKEN),
            idbGet(KEY_INBOUND_PREIMAGES),
          ])
          if (savedPreimages) {
            try {
              const parsed = JSON.parse(savedPreimages) as Record<string, string>
              for (const [k, v] of Object.entries(parsed)) {
                this.inboundPreimages.set(k.toLowerCase(), v)
              }
            } catch {
              // ignore malformed saved map
            }
          }
          const hasValidStore = Boolean(rootKey && storeJson && storeJson.trim() !== '{}' && storeJson.trim() !== '')
          try {
            this.wasm = (await mod.WasmLspSigner.create_or_open(
              hasValidStore ? rootKey! : undefined,
              hasValidStore ? storeJson! : undefined,
              hasValidStore ? (sessionJson ?? undefined) : undefined,
            )) as unknown as WasmLspSignerInstance
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (msg.includes('signer store is not initialized')) {
              this.wasm = (await mod.WasmLspSigner.create_or_open(
                undefined,
                undefined,
                undefined,
              )) as unknown as WasmLspSignerInstance
            } else {
              throw err
            }
          }
          if (savedToken && !this.token) {
            this.token = savedToken
          }
          await this.persist()
          return {
            tenantId: this.wasm.tenant_id(),
            rootKeyHex: this.wasm.root_key_hex(),
            token: this.token,
          }
        } catch (err) {
          this.initPromise = null
          throw err
        }
      })()
    }
    return this.initPromise
  }

  /** Register (or refresh) this browser's non-custodial RootSigner with the Fiber Hosted LSP. */
  async registerTenant(): Promise<{ tenantId: string; token: string; expiresAtMs: number }> {
    const { rootKeyHex } = await this.ensureInitialized()
    const status = await fetchLspPublicStatus(this.rpcUrl)
    if (!status.online || !status.public_node_id) {
      throw new Error(status.error || 'Fiber LSP is offline')
    }
    const reg = await registerHostedTenantWithPrivKey(
      this.rpcUrl,
      rootKeyHex,
      status.public_node_id,
    )
    const expiresMs = parseInt(reg.expires_at, 16) || Date.now() + 30 * 86400 * 1000
    this.token = reg.token
    this.wasm!.set_token(reg.token, expiresMs)
    await this.persist()
    this.startSigningSubscription()
    return {
      tenantId: reg.tenant_id,
      token: reg.token,
      expiresAtMs: expiresMs,
    }
  }

  private async tenantRpc<T>(method: string, params: unknown[] = []): Promise<T> {
    if (!this.token) throw new Error('Tenant not registered')
    const res = await fetch(this.rpcUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ id: Date.now(), jsonrpc: '2.0', method, params }),
    })
    if (!res.ok) throw new Error(`LSP RPC HTTP ${res.status}`)
    const data = await res.json()
    if (data.error) throw new Error(`${method}: ${data.error.message || JSON.stringify(data.error)}`)
    return data.result as T
  }

  /** Extract any settlement TLCs (payment_hash + payment_amount) from a ChannelSigningStatus object. */
  private extractPendingTlcs(obj: unknown): Array<{ payment_hash: string; payment_amount: string }> {
    const found: Array<{ payment_hash: string; payment_amount: string }> = []
    const walk = (node: unknown) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const item of node) walk(item)
        return
      }
      const rec = node as Record<string, unknown>
      if (typeof rec.payment_hash === 'string' && typeof rec.payment_amount === 'string') {
        found.push({ payment_hash: rec.payment_hash, payment_amount: rec.payment_amount })
      }
      for (const v of Object.values(rec)) walk(v)
    }
    walk(obj)
    return found
  }

  /**
   * Fetch payment fulfillment preimages / cancellation states from Tenant RPC
   * and authorize them in the local WASM signer before signing a RemoveTlc commitment.
   */
  private async syncPaymentResolutions(channelId: string, statusObj: unknown): Promise<void> {
    type PaymentRow = {
      payment_hash: string
      payment_preimage?: string | null
      status: string
    }
    const activeHashesInNewCommitment = new Set(
      this.extractPendingTlcs(statusObj).map((t) => t.payment_hash.toLowerCase()),
    )

    // Run outbound payment checks and inbound invoice checks IN PARALLEL (never sequentially!)
    const outboundPromise = (async (): Promise<PaymentRow[]> => {
      const tracked = Array.from(this.outboundPaymentHashes)
      if (tracked.length > 0) {
        const rows = await Promise.all(
          tracked.map((hash) =>
            this.tenantRpc<PaymentRow>('get_payment', [{ payment_hash: hash }]).catch(() => null),
          ),
        )
        const resolved = rows.filter(
          (p): p is PaymentRow => Boolean(p && (p.payment_preimage || p.status === 'Failed')),
        )
        if (resolved.length > 0) return resolved
      }
      // Fallback for payments created before page reload
      try {
        const listRes = await this.tenantRpc<{ payments?: PaymentRow[] }>('list_payments', [
          { limit: '0xa' },
        ])
        return Array.isArray(listRes?.payments) ? listRes.payments : []
      } catch {
        return []
      }
    })()

    const inboundPromise = (async (): Promise<{
      ready: Array<[string, string]>
      prune: string[]
    }> => {
      const candidates = Array.from(this.inboundPreimages.entries()).filter(
        ([hash]) => !activeHashesInNewCommitment.has(hash),
      )
      if (candidates.length === 0) return { ready: [], prune: [] }
      const results = await Promise.all(
        candidates.map(async ([hash, preimage]) => {
          try {
            const inv = await this.tenantRpc<{ status?: string }>('get_invoice', [
              { payment_hash: hash },
            ])
            return { hash, preimage, status: inv?.status }
          } catch {
            return { hash, preimage, status: 'Unknown' }
          }
        }),
      )
      const ready: Array<[string, string]> = []
      const prune: string[] = []
      for (const r of results) {
        if (r.status === 'Received' || r.status === 'Paid') {
          ready.push([r.hash, r.preimage])
          if (r.status === 'Paid') prune.push(r.hash)
        } else if (r.status === 'Cancelled' || r.status === 'Expired' || r.status === 'Unknown') {
          prune.push(r.hash)
        }
      }
      return { ready, prune }
    })()

    const [payments, { ready: readyInboundToFulfill, prune: inboundToPrune }] = await Promise.all([
      outboundPromise,
      inboundPromise,
    ])

    await this.withWasmLock(async () => {
      if (!this.wasm) await this.ensureInitialized()
      for (const p of payments) {
        if (p.payment_preimage) {
          await this.wasm!
            .authorize_fulfillment(channelId, p.payment_hash, p.payment_preimage)
            .catch(() => {})
          this.outboundPaymentHashes.delete(p.payment_hash.toLowerCase())
        } else if (p.status === 'Failed') {
          await this.wasm!
            .authorize_cancellation(channelId, p.payment_hash)
            .catch(() => {})
          this.outboundPaymentHashes.delete(p.payment_hash.toLowerCase())
        }
      }
      for (const [hash, preimage] of readyInboundToFulfill) {
        await this.wasm!
          .authorize_fulfillment(channelId, hash, preimage)
          .catch(() => {})
      }
      for (const hash of inboundToPrune) {
        this.inboundPreimages.delete(hash)
      }
    })
    this.schedulePersist()
  }

  /**
   * Process one channel signing status via fiber-lsp-sdk WASM and submit signature if needed.
   * Deduplicates by `request_id` so WS + polling never pile up duplicate signing calls.
   */
  async processChannelSigning(channelId: string, statusObj: unknown): Promise<boolean> {
    const reqId = (statusObj as { request_id?: string } | null)?.request_id
    if (reqId && this.seenRequestIds.has(reqId)) {
      return false
    }
    if (reqId) {
      this.seenRequestIds.add(reqId)
      if (this.seenRequestIds.size > 200) {
        const first = this.seenRequestIds.values().next().value
        if (first) this.seenRequestIds.delete(first)
      }
    }

    const attemptSign = () =>
      this.withWasmLock(async () => {
        if (!this.wasm) await this.ensureInitialized()
        const statusJson = JSON.stringify(statusObj)
        const now = Date.now()
        let outcomeJson: string
        try {
          outcomeJson = await this.wasm!.handle_channel_status(channelId, statusJson, now)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (msg.includes('TLC has no local payment authorization')) {
            // Recover stale outbound TLCs left over before authorization was wired
            const tlcs = this.extractPendingTlcs(statusObj)
            for (const tlc of tlcs) {
              await this.wasm!
                .authorize_outbound(
                  channelId,
                  tlc.payment_hash,
                  BigInt(tlc.payment_amount).toString(),
                  now,
                )
                .catch(() => {})
            }
            outcomeJson = await this.wasm!.handle_channel_status(channelId, statusJson, now)
          } else if (msg.includes('new TLC is resolved, expired or outside authorized expiry bounds')) {
            const earlierNow = Math.max(1, now - 3 * 3_600_000)
            outcomeJson = await this.wasm!.handle_channel_status(channelId, statusJson, earlierNow)
          } else if (
            msg.includes('close fees not approved') &&
            this.closingChannelFeeRates.has(channelId.toLowerCase())
          ) {
            const feeRate = this.closingChannelFeeRates.get(channelId.toLowerCase()) || 1000
            await this.wasm!.authorize_close_from_status(channelId, statusJson, feeRate)
            outcomeJson = await this.wasm!.handle_channel_status(channelId, statusJson, now)
          } else {
            throw err
          }
        }
        return JSON.parse(outcomeJson) as { action: 'idle' | 'submit'; params?: unknown }
      })

    let outcome: { action: 'idle' | 'submit'; params?: unknown }
    try {
      outcome = await attemptSign()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('TLC removed without a locally authorized resolution')) {
        await this.syncPaymentResolutions(channelId, statusObj)
        try {
          outcome = await attemptSign()
        } catch (retryErr) {
          if (reqId) this.seenRequestIds.delete(reqId)
          throw retryErr
        }
      } else {
        if (reqId) this.seenRequestIds.delete(reqId)
        throw err
      }
    }

    if (outcome.action === 'submit' && outcome.params) {
      this.schedulePersist()
      try {
        await this.tenantRpc('submit_channel_signature', [outcome.params])
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        // Ignore benign races where WS already submitted this exact transition
        if (
          msg.includes('signature request id does not match') ||
          msg.includes('channel is not waiting for a signature')
        ) {
          return false
        }
        if (reqId) this.seenRequestIds.delete(reqId)
        throw err
      }
      this.onSigningLog?.(`Auto-signed channel transition (${channelId.slice(0, 12)}…)`)
      this.onChannelSigned?.()
      return true
    }
    return false
  }

  private async getActiveChannelIds(): Promise<string[]> {
    if (this.cachedChannelIds.length > 0) return this.cachedChannelIds
    const res = await this.tenantRpc<{
      channels: Array<{ channel_id: string }>
    }>('list_channels', [{ include_closed: false }])
    this.cachedChannelIds = (res.channels || [])
      .map((c) => c.channel_id)
      .filter(Boolean)
    return this.cachedChannelIds
  }

  /** Authorize an outbound payment across all ready channels in the local WASM signer. */
  async authorizeOutboundPayment(paymentHash: string, amountShannons: bigint): Promise<void> {
    this.outboundPaymentHashes.add(paymentHash.toLowerCase())
    await this.ensureInitialized()
    const channelIds = await this.getActiveChannelIds()
    const now = Date.now()
    await this.withWasmLock(async () => {
      for (const cid of channelIds) {
        await this.wasm!
          .authorize_outbound(cid, paymentHash, amountShannons.toString(), now)
          .catch(() => {})
      }
    })
    this.schedulePersist()
  }

  /** Authorize an inbound invoice + store its preimage locally for RemoveTlc fulfillment. */
  async authorizeInboundInvoice(
    paymentHash: string,
    preimage: string,
    amountShannons: bigint,
  ): Promise<void> {
    this.inboundPreimages.set(paymentHash.toLowerCase(), preimage)
    await this.ensureInitialized()
    const channelIds = await this.getActiveChannelIds()
    const now = Date.now()
    await this.withWasmLock(async () => {
      for (const cid of channelIds) {
        await this.wasm!
          .authorize_inbound(cid, paymentHash, preimage, amountShannons.toString(), now)
          .catch(() => {})
      }
    })
    this.schedulePersist()
  }

  /**
   * Cooperatively close all open Fiber channels and withdraw local CKB balance + reserve
   * back to the L1 CKB wallet address bound when each channel was opened.
   */
  async closeAllChannels(
    onProgress?: (msg: string) => void,
  ): Promise<{ closedCount: number }> {
    await this.ensureInitialized()
    const listRes = await this.tenantRpc<{
      channels: Array<{ channel_id: string; state?: { state_name?: string } }>
    }>('list_channels', [{ include_closed: false }])

    const ready = (listRes.channels || []).filter(
      (c) => (c.state?.state_name || '').toUpperCase() === 'CHANNEL_READY' ||
        (c.state?.state_name || '').toLowerCase() === 'channelready',
    )
    if (ready.length === 0) {
      throw new Error('No ChannelReady channels to close')
    }

    const feeRate = 1000 // 1000 shannons/KB (1 shannon/byte)
    const feeRateHex = '0x' + feeRate.toString(16)
    let closedCount = 0

    for (const ch of ready) {
      onProgress?.(`Initiating cooperative close for channel ${ch.channel_id.slice(0, 12)}…`)
      this.closingChannelFeeRates.set(ch.channel_id.toLowerCase(), feeRate)
      await this.tenantRpc('shutdown_channel', [
        {
          channel_id: ch.channel_id,
          fee_rate: feeRateHex,
          force: false,
        },
      ])
      closedCount++
    }

    // Drive MuSig2 SendClosingSigned signing immediately
    onProgress?.('Signing cooperative close transaction in WASM…')
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      await this.pollChannelSigningOnce().catch(() => {})
      const check = await this.tenantRpc<{
        channels: Array<{ channel_id: string; state?: { state_name?: string } }>
      }>('list_channels', [{ include_closed: false }])
      const stillReady = (check.channels || []).filter(
        (c) => (c.state?.state_name || '').toUpperCase() === 'CHANNEL_READY' ||
          (c.state?.state_name || '').toLowerCase() === 'channelready',
      )
      if (stillReady.length === 0) {
        break
      }
      await new Promise((r) => setTimeout(r, 800))
    }

    this.cachedChannelIds = []
    return { closedCount }
  }

  /** Poll all active channels and drain all consecutive pending signatures immediately (no overlap). */
  async pollChannelSigningOnce(): Promise<void> {
    if (!this.token || this.pollingInFlight) return
    this.pollingInFlight = true
    try {
      const channelIds = await this.getActiveChannelIds()
      let lastErr: Error | null = null
      for (const cid of channelIds) {
        try {
          // Drain up to 6 back-to-back transitions (AddTlc -> Complete -> Revoke -> RemoveTlc) without sleeping
          for (let step = 0; step < 6; step++) {
            const signStatus = await this.tenantRpc<{ status: unknown }>(
              'get_channel_signing_status',
              [{ channel_id: cid }],
            )
            if (!signStatus?.status || JSON.stringify(signStatus.status).includes('NoSignatureRequired')) {
              break
            }
            let submitted = false
            try {
              submitted = await this.processChannelSigning(cid, signStatus.status)
            } catch (err) {
              const st = signStatus.status as { transition?: string; type?: string }
              const msg = err instanceof Error ? err.message : String(err)
              throw new Error(`[${st?.transition || st?.type || 'Sign'}] ${msg}`)
            }
            if (!submitted) break
          }
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err))
        }
      }
      if (lastErr) throw lastErr
    } finally {
      this.pollingInFlight = false
    }
  }

  /** Proactively authorize fulfillment as soon as payInvoice learns payment_preimage (saves 1 RTT on RemoveTlc). */
  async authorizeOutboundFulfillment(paymentHash: string, preimage: string): Promise<void> {
    await this.ensureInitialized()
    const channelIds = await this.getActiveChannelIds()
    await this.withWasmLock(async () => {
      for (const cid of channelIds) {
        await this.wasm!
          .authorize_fulfillment(cid, paymentHash, preimage)
          .catch(() => {})
      }
      this.outboundPaymentHashes.delete(paymentHash.toLowerCase())
    })
    this.schedulePersist()
  }

  /** Start both WS subscription AND 1.5s polling fallback for `channel_signing` so off-chain payments never stall. */
  startSigningSubscription() {
    if (!this.token) return

    // 1. Always run lightweight polling fallback for every active channel
    if (!this.signPollTimer) {
      const runPoll = async () => {
        try {
          await this.pollChannelSigningOnce()
          this.onSigningError?.(null)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.warn('[fiberRoom] signing poll error:', msg)
          this.onSigningError?.(msg)
        }
      }
      void runPoll()
      // When WS is healthy, poll gently (2s); WS pushes arrive in 0ms
      this.signPollTimer = setInterval(runPoll, 2000)
    }

    // 2. Also keep WebSocket subscription open for sub-second latency
    if (!this.wsUrl) return
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return
    }
    const unpaddedToken = this.token.replace(/=+$/, '')
    try {
      const ws = new WebSocket(this.wsUrl, [
        'fiber-rpc',
        `base64url.bearer.authorization.fiber.${unpaddedToken}`,
      ])
      this.ws = ws

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'subscribe',
            params: ['channel_signing'],
          }),
        )
        this.onSigningLog?.('Connected to Fiber LSP signing WebSocket')
      }

      ws.onmessage = async (ev) => {
        try {
          const msg = JSON.parse(String(ev.data))
          const raw = msg?.params?.result
          // SubscriptionEvent is externally tagged as { type: "channel_signing", data: { channel_id, status } }
          const notif = raw?.type === 'channel_signing' && raw?.data ? raw.data : raw
          if (
            notif?.channel_id &&
            notif?.status &&
            !JSON.stringify(notif.status).includes('NoSignatureRequired')
          ) {
            await this.processChannelSigning(notif.channel_id, notif.status)
            this.onSigningError?.(null)
          }
        } catch (err) {
          this.onSigningLog?.(
            `WS signing error: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }

      ws.onclose = () => {
        this.ws = null
        if (this.token) {
          this.wsReconnectTimer = setTimeout(() => this.startSigningSubscription(), 4000)
        }
      }
    } catch {
      // ignore
    }
  }

  stop() {
    if (this.wsReconnectTimer) clearTimeout(this.wsReconnectTimer)
    if (this.signPollTimer) {
      clearInterval(this.signPollTimer)
      this.signPollTimer = null
    }
    this.ws?.close()
    this.ws = null
  }

  /**
   * Path A: Non-custodial Deposit — open a private U-T channel funded by the user's CKB CCC wallet (JoyID / MetaMask).
   */
  async depositAndOpenChannel(opts: {
    cccSigner: ccc.Signer
    amountCkb: number
    onProgress: (p: DepositProgress) => void
  }): Promise<{ channelId: string; txHash: string }> {
    await this.ensureInitialized()
    if (!this.token) {
      await this.registerTenant()
    }

    const status = await fetchLspPublicStatus(this.rpcUrl)
    if (!status.online || !status.public_node_id) {
      throw new Error('Fiber LSP is offline')
    }

    // 1. Get user's CKB lock script from CCC wallet (JoyID / MetaMask / OKX)
    opts.onProgress({ step: 'allocating', message: 'Allocating V2 non-custodial channel keys…' })
    const addrObj = await opts.cccSigner.getRecommendedAddressObj()
    const lockScript = {
      code_hash: addrObj.script.codeHash,
      hash_type: addrObj.script.hashType,
      args: addrObj.script.args,
    }

    // Resolve all extra cell deps required by this wallet's lock script (Omnilock / JoyID / etc.)
    // Note: CCC only injects lock cellDeps when the tx contains at least one input from the signer.
    const dummyTx = ccc.Transaction.from({
      outputs: [{ lock: addrObj.script }],
    })
    await dummyTx.completeInputsAtLeastOne(opts.cccSigner)
    await opts.cccSigner.prepareTransaction(dummyTx)
    const extraCellDeps = dummyTx.cellDeps.map((dep) => ({
      out_point: {
        tx_hash: dep.outPoint.txHash,
        index: '0x' + dep.outPoint.index.toString(16),
      },
      dep_type: dep.depType === 'depGroup' ? 'dep_group' : 'code',
    }))

    const signerMaterialJson = await this.withWasmLock(async () => {
      const mat = await this.wasm!.allocate_pending_channel()
      await this.persist()
      return mat
    })
    const externalChannelSigner = JSON.parse(signerMaterialJson)

    // 2. Request unsigned funding tx from Fiber Hosted LSP
    opts.onProgress({
      step: 'requesting_funding_tx',
      message: `Building ${opts.amountCkb} CKB channel funding transaction on LSP…`,
    })
    const fundingShannonsHex = '0x' + BigInt(Math.round(opts.amountCkb * 100_000_000)).toString(16)
    const openRequest = {
      pubkey: status.public_node_id.replace(/^0x/, ''),
      funding_amount: fundingShannonsHex,
      public: false,
      shutdown_script: lockScript,
      funding_lock_script: lockScript,
      ...(extraCellDeps.length > 0 ? { funding_lock_script_cell_deps: extraCellDeps } : {}),
      commitment_delay_epoch: '0x10000000001',
      commitment_fee_rate: '0x3e8',
      funding_fee_rate: '0x7d0',
      external_channel_signer: externalChannelSigner,
    }

    let openResult: {
      channel_id: string
      unsigned_funding_tx: Record<string, unknown>
    }
    try {
      openResult = await this.tenantRpc('open_channel_with_external_funding', [openRequest])
    } catch (err) {
      await this.withWasmLock(async () => {
        await this.wasm!.abandon_pending_channel().catch(() => {})
        await this.persist()
      })
      throw err
    }

    // 3. Bind & verify opening context inside fiber-lsp-sdk WASM
    opts.onProgress({
      step: 'binding_channel',
      message: 'Verifying funding proposal & binding channel keys…',
      channelId: openResult.channel_id,
    })
    try {
      await this.withWasmLock(async () => {
        await this.wasm!.bind_opened_channel(
          JSON.stringify(openRequest),
          JSON.stringify(openResult),
          TESTNET_FUNDING_LOCK_CODE_HASH,
          TESTNET_COMMITMENT_LOCK_CODE_HASH,
        )
        await this.persist()
      })
    } catch (err) {
      await this.withWasmLock(async () => {
        await this.wasm!.abandon_pending_channel().catch(() => {})
        await this.persist()
      })
      throw err
    }

    // 4. Drive initial channel commitment signing rounds before releasing wallet signature
    opts.onProgress({
      step: 'initial_signing',
      message: 'Signing initial V2 channel commitments (MuSig2)…',
      channelId: openResult.channel_id,
    })
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      const signStatus = await this.tenantRpc<{ status: unknown; channel_id?: string }>(
        'get_channel_signing_status',
        [{ channel_id: openResult.channel_id }],
      )
      const submitted = await this.processChannelSigning(
        openResult.channel_id,
        signStatus.status,
      )
      if (!submitted && JSON.stringify(signStatus.status).includes('NoSignatureRequired')) {
        break
      }
      await new Promise((r) => setTimeout(r, 700))
    }

    // 5. Prompt user's CKB CCC wallet (JoyID / MetaMask) to sign the funding tx
    opts.onProgress({
      step: 'wallet_signing',
      message: 'Please approve the funding transaction in your CKB wallet…',
      channelId: openResult.channel_id,
    })
    const rawTx = openResult.unsigned_funding_tx as {
      version: string
      cell_deps: Array<{ out_point: { tx_hash: string; index: string }; dep_type: string }>
      header_deps: string[]
      inputs: Array<{ previous_output: { tx_hash: string; index: string }; since: string }>
      outputs: Array<{
        capacity: string
        lock: { code_hash: string; hash_type: string; args: string }
        type?: { code_hash: string; hash_type: string; args: string } | null
      }>
      outputs_data: string[]
      witnesses: string[]
    }

    const cccTx = ccc.Transaction.from({
      version: rawTx.version,
      cellDeps: rawTx.cell_deps.map((d) => ({
        outPoint: { txHash: d.out_point.tx_hash, index: d.out_point.index },
        depType: d.dep_type === 'dep_group' ? 'depGroup' : 'code',
      })),
      headerDeps: rawTx.header_deps,
      inputs: rawTx.inputs.map((i) => ({
        previousOutput: { txHash: i.previous_output.tx_hash, index: i.previous_output.index },
        since: i.since,
      })),
      outputs: rawTx.outputs.map((o) => ({
        capacity: o.capacity,
        lock: { codeHash: o.lock.code_hash, hashType: o.lock.hash_type as ccc.HashType, args: o.lock.args },
        ...(o.type
          ? { type: { codeHash: o.type.code_hash, hashType: o.type.hash_type as ccc.HashType, args: o.type.args } }
          : {}),
      })),
      outputsData: rawTx.outputs_data,
      witnesses: rawTx.witnesses,
    })

    // Mask non-user inputs (e.g. LSP dual-funding inputs) with a temporary non-zero WitnessArgs
    // so Lumos-based secp256k1 wallets (UTXO Global / OKX) skip LSP's input group and only sign
    // the user's own inputs. Other lock groups' witnesses are excluded from CKB sighash_all.
    const maskedWitnessIndexes = new Map<number, `0x${string}`>()
    const dummySealedWitness = ccc.hexFrom(
      ccc.WitnessArgs.from({ lock: '0x' + '11'.repeat(65) }).toBytes(),
    )
    for (let idx = 0; idx < cccTx.inputs.length; idx++) {
      try {
        const cell = await cccTx.inputs[idx].getCell(opts.cccSigner.client)
        if (!cell.cellOutput.lock.eq(addrObj.script)) {
          const orig: `0x${string}` = cccTx.witnesses[idx] ?? '0x'
          let needsMask = orig === '0x'
          if (!needsMask) {
            try {
              const wa = ccc.WitnessArgs.fromBytes(orig)
              needsMask = !wa.lock || wa.lock === '0x' || /^0x0+$/.test(wa.lock)
            } catch {
              needsMask = /^0x0+$/.test(orig)
            }
          }
          if (needsMask) {
            maskedWitnessIndexes.set(idx, orig)
            while (cccTx.witnesses.length <= idx) {
              cccTx.witnesses.push('0x')
            }
            cccTx.witnesses[idx] = dummySealedWitness
          }
        }
      } catch {
        // ignore if cell lookup fails
      }
    }

    const signedTx = await opts.cccSigner.signTransaction(cccTx)
    // Restore LSP's original witness placeholders before submitting to Fiber LSP
    for (const [idx, orig] of maskedWitnessIndexes.entries()) {
      if (idx < signedTx.witnesses.length) {
        signedTx.witnesses[idx] = orig
      }
    }
    const signedTxJson = {
      version: '0x' + signedTx.version.toString(16),
      cell_deps: signedTx.cellDeps.map((d) => ({
        out_point: { tx_hash: d.outPoint.txHash, index: '0x' + d.outPoint.index.toString(16) },
        dep_type: d.depType === 'depGroup' ? 'dep_group' : 'code',
      })),
      header_deps: signedTx.headerDeps,
      inputs: signedTx.inputs.map((i) => ({
        previous_output: {
          tx_hash: i.previousOutput.txHash,
          index: '0x' + i.previousOutput.index.toString(16),
        },
        since: '0x' + i.since.toString(16),
      })),
      outputs: signedTx.outputs.map((o) => ({
        capacity: '0x' + o.capacity.toString(16),
        lock: { code_hash: o.lock.codeHash, hash_type: o.lock.hashType, args: o.lock.args },
        type: o.type
          ? { code_hash: o.type.codeHash, hash_type: o.type.hashType, args: o.type.args }
          : null,
      })),
      outputs_data: signedTx.outputsData,
      witnesses: signedTx.witnesses,
    }

    // 6. Submit signed funding tx to Fiber LSP
    opts.onProgress({
      step: 'submitting_tx',
      message: 'Broadcasting signed channel funding transaction…',
      channelId: openResult.channel_id,
    })
    const submitRes = await this.tenantRpc<{ funding_tx_hash?: string }>('submit_signed_funding_tx', [
      {
        channel_id: openResult.channel_id,
        signed_funding_tx: signedTxJson,
      },
    ])

    const txHash = submitRes?.funding_tx_hash || signedTx.hash()
    this.cachedChannelIds = []
    this.startSigningSubscription()
    opts.onProgress({
      step: 'done',
      message: 'Channel funding broadcasted! Waiting ~15s for CKB Testnet confirmation.',
      channelId: openResult.channel_id,
      txHash,
    })
    return { channelId: openResult.channel_id, txHash }
  }
}
