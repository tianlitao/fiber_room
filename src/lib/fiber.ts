/**
 * Real Fiber Hosted LSP JSON-RPC client for fiberRoom.
 * Connects directly from browser to the Fiber Hosted LSP with Tenant Biscuit Bearer token.
 */

import { randomHex, sha256Hex } from './crypto'

export interface FiberConnectionConfig {
  rpcUrl: string
  wsUrl: string
  biscuitToken: string
  currency: 'Fibt' | 'Fibb'
  nodeLabel: string
}

export interface FiberInvoiceResult {
  invoiceAddress: string
  paymentHash: string
  amountShannons: string
  currency: string
  status: 'Open' | 'Received' | 'Paid' | 'Expired' | 'Cancelled'
  preimage?: string
}

export interface FiberPaymentResult {
  paymentHash: string
  status: 'Created' | 'Inflight' | 'Success' | 'Failed'
  feeShannons: string
  preimage?: string
  failedError?: string
}

export interface FiberNodeStatus {
  online: boolean
  nodeId?: string
  channelCount: number
  localBalanceShannons: bigint
  remoteBalanceShannons: bigint
  error?: string
}

export const SHANNONS_PER_CKB = 100_000_000n

export function ckbToShannonsHex(ckbAmount: number): string {
  const shannons = BigInt(Math.round(ckbAmount * 100_000_000))
  return '0x' + shannons.toString(16)
}

export function formatCkb(shannons: string | bigint): string {
  const val = typeof shannons === 'bigint' ? shannons : BigInt(shannons)
  const whole = val / SHANNONS_PER_CKB
  const frac = val % SHANNONS_PER_CKB
  if (frac === 0n) return `${whole} CKB`
  const fracStr = frac.toString().padStart(8, '0').replace(/0+$/, '').slice(0, 4)
  return `${whole}.${fracStr} CKB`
}

export interface PaymentAuthorizer {
  authorizeOutboundPayment(paymentHash: string, amountShannons: bigint): Promise<void>
  authorizeInboundInvoice(paymentHash: string, preimage: string, amountShannons: bigint): Promise<void>
  authorizeOutboundFulfillment?(paymentHash: string, preimage: string): Promise<void>
  pollChannelSigningOnce(): Promise<void>
}

export class FiberClient {
  private config: FiberConnectionConfig
  private authorizer: PaymentAuthorizer | null = null

  constructor(config: FiberConnectionConfig) {
    this.config = config
  }

  setAuthorizer(authorizer: PaymentAuthorizer) {
    this.authorizer = authorizer
  }

  updateConfig(config: FiberConnectionConfig) {
    this.config = config
  }

  getConfig(): FiberConnectionConfig {
    return this.config
  }

  private async rpcCall<T>(method: string, params: unknown[] = []): Promise<T> {
    if (!this.config.biscuitToken?.trim()) {
      throw new Error('Not registered with Fiber LSP yet. Open Wallet settings to register.')
    }

    const res = await fetch(this.config.rpcUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.biscuitToken.trim()}`,
      },
      body: JSON.stringify({
        id: Date.now(),
        jsonrpc: '2.0',
        method,
        params,
      }),
    })

    if (!res.ok) {
      throw new Error(`LSP HTTP ${res.status}: ${res.statusText}`)
    }

    const data = await res.json()
    if (data.error) {
      throw new Error(`Fiber RPC ${method}: ${data.error.message || JSON.stringify(data.error)}`)
    }
    return data.result as T
  }

  async getStatus(): Promise<FiberNodeStatus> {
    if (!this.config.biscuitToken?.trim()) {
      return {
        online: false,
        channelCount: 0,
        localBalanceShannons: 0n,
        remoteBalanceShannons: 0n,
        error: 'Tenant not registered',
      }
    }

    try {
      const channelsRes = await this.rpcCall<{
        channels: Array<{
          state?: { state_name?: string }
          local_balance?: string
          remote_balance?: string
        }>
      }>('list_channels', [{ include_closed: false }])

      let localBal = 0n
      let remoteBal = 0n
      const readyChannels = (channelsRes.channels || []).filter((c) => {
        const name = c.state?.state_name?.toUpperCase()
        return !name || name === 'CHANNEL_READY' || name === 'CHANNELREADY'
      })
      for (const ch of readyChannels) {
        if (ch.local_balance) localBal += BigInt(ch.local_balance)
        if (ch.remote_balance) remoteBal += BigInt(ch.remote_balance)
      }

      return {
        online: true,
        nodeId: this.config.nodeLabel || 'Hosted Tenant',
        channelCount: readyChannels.length,
        localBalanceShannons: localBal,
        remoteBalanceShannons: remoteBal,
      }
    } catch (err) {
      return {
        online: false,
        channelCount: 0,
        localBalanceShannons: 0n,
        remoteBalanceShannons: 0n,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /**
   * Create a hosted Fiber invoice with finite expiry.
   */
  async createTicketInvoice(
    amountCkb: number,
    description: string,
  ): Promise<FiberInvoiceResult> {
    const preimage = '0x' + randomHex(32)
    const paymentHash = await sha256Hex(preimage)
    const amountHex = ckbToShannonsHex(amountCkb)

    const res = await this.rpcCall<{
      invoice_address: string
      invoice: {
        currency: string
        amount?: string
        data: { payment_hash: string }
      }
    }>('new_invoice', [
      {
        amount: amountHex,
        currency: this.config.currency,
        description,
        payment_preimage: preimage,
        expiry: '0xe10', // 3600s
        hash_algorithm: 'sha256',
      },
    ])

    const finalHash = res.invoice?.data?.payment_hash || paymentHash
    const finalAmount = res.invoice?.amount || amountHex
    if (this.authorizer) {
      await this.authorizer.authorizeInboundInvoice(
        finalHash,
        preimage,
        BigInt(finalAmount),
      )
    }

    return {
      invoiceAddress: res.invoice_address,
      paymentHash: finalHash,
      amountShannons: finalAmount,
      currency: res.invoice?.currency || this.config.currency,
      status: 'Open',
      preimage,
    }
  }

  async checkInvoiceStatus(paymentHash: string): Promise<FiberInvoiceResult['status']> {
    const res = await this.rpcCall<{ status: FiberInvoiceResult['status'] }>('get_invoice', [
      { payment_hash: paymentHash },
    ])
    return res.status
  }

  async payInvoice(invoiceAddress: string, amountCkb: number): Promise<FiberPaymentResult> {
    // Pre-authorize outbound TLC in local non-custodial WASM signer using exact amount + dry_run fee
    if (this.authorizer) {
      const dryRun = await this.rpcCall<{
        payment_hash: string
        fee?: string
      }>('send_payment', [{ invoice: invoiceAddress, dry_run: true }])
      const baseAmount = BigInt(Math.round(amountCkb * 100_000_000))
      const fee = BigInt(dryRun.fee || '0x0')
      await this.authorizer.authorizeOutboundPayment(
        dryRun.payment_hash,
        baseAmount + fee,
      )
    }

    const sent = await this.rpcCall<{
      payment_hash: string
      payment_preimage?: string | null
      status: FiberPaymentResult['status']
      fee: string
      failed_error?: string
    }>('send_payment', [{ invoice: invoiceAddress }])

    // Immediately drain initial AddTlc signing rounds without waiting for timer
    void this.authorizer?.pollChannelSigningOnce().catch(() => {})

    let current = sent
    let preimageAuthorized = false
    const deadline = Date.now() + 30_000
    while (
      (current.status === 'Created' || current.status === 'Inflight') &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 150))
      current = await this.rpcCall<typeof sent>('get_payment', [
        { payment_hash: sent.payment_hash },
      ])
      if (current.payment_preimage && !preimageAuthorized) {
        preimageAuthorized = true
        await this.authorizer
          ?.authorizeOutboundFulfillment?.(sent.payment_hash, current.payment_preimage)
          .catch(() => {})
      }
      if (current.status === 'Created' || current.status === 'Inflight') {
        await this.authorizer?.pollChannelSigningOnce().catch(() => {})
      }
    }

    if (current.payment_preimage && !preimageAuthorized) {
      await this.authorizer
        ?.authorizeOutboundFulfillment?.(sent.payment_hash, current.payment_preimage)
        .catch(() => {})
    }
    if (current.status === 'Success') {
      // Let WS / drain loop finish RemoveTlc asynchronously without blocking UI
      void this.authorizer?.pollChannelSigningOnce().catch(() => {})
    }

    return {
      paymentHash: current.payment_hash,
      status: current.status,
      feeShannons: current.fee || '0x0',
      failedError: current.failed_error,
    }
  }
}
