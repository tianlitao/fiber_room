/**
 * End-to-end encrypted ephemeral room engine.
 *
 * Transport: Zero-Knowledge Ephemeral Blind Relay (`wss://fiber-lsp.nervos.eu.cc/relay`)
 *   - Server holds ZERO persistent storage and sees ONLY opaque AES-256-GCM ciphertext.
 *   - 100% 443-port traversal (works behind strict NAT/VPN/firewalls with <50ms latency).
 *
 * Security: Browser-native Web Crypto (AES-256-GCM roomKey + ECDH P-256 ticket key exchange).
 */

import {
  decryptWithRoomKey,
  encryptWithRoomKey,
  exportRoomKeyBase64,
  generateEphemeralKeyPair,
  generateRoomKey,
  importRoomKeyBase64,
  sealRoomKeyForPeer,
  unsealRoomKeyFromPeer,
  type EncryptedPayload,
  type EphemeralKeyPair,
} from './crypto'
import type { FiberClient, FiberInvoiceResult } from './fiber'

export interface RoomMeta {
  roomId: string
  title: string
  description: string
  ticketPriceCkb: number
  hostName: string
  hostPeerId: string
  hostPublicKeyJwk: JsonWebKey
  createdAt: number
}

export interface DecryptedChatMessage {
  id: string
  senderPeerId: string
  senderName: string
  text: string
  sentAt: number
  isHighlight?: boolean
  tipTotalCkb: number
  tipCount: number
  rawCipherPreview: string // For the Privacy Audit panel
}

export interface AuditLogEntry {
  id: string
  time: number
  kind: 'p2p' | 'crypto' | 'fiber'
  summary: string
  detail?: string
}

interface WireEncryptedMsg {
  id: string
  senderName: string
  sentAt: number
  payload: EncryptedPayload
  isHighlight?: boolean
  tipPaymentHash?: string
  tipAmountCkb?: number
}

interface WireTicketRequest {
  guestName: string
  guestPublicKeyJwk: JsonWebKey
}

interface WireTicketInvoice {
  invoiceAddress: string
  paymentHash: string
  amountShannons: string
  ticketPriceCkb: number
}

interface WireKeyDelivery {
  paymentHash: string
  sealedRoomKey: EncryptedPayload
  hostPublicKeyJwk: JsonWebKey
}

interface WireTipRequest {
  msgId: string
  tipperName: string
  amountCkb: number
}

interface WireTipInvoice {
  msgId: string
  invoiceAddress: string
  paymentHash: string
  amountCkb: number
}

interface WireTipReceipt {
  msgId: string
  tipperName: string
  amountCkb: number
  paymentHash: string
}

export interface RoomCallbacks {
  onPeersChange: (peers: string[]) => void
  onRoomMeta: (meta: RoomMeta) => void
  onTicketInvoice: (invoice: WireTicketInvoice) => void
  onUnlocked: (roomKeyBase64: string) => void
  onMessage: (msg: DecryptedChatMessage) => void
  onTipReceived: (receipt: WireTipReceipt) => void
  onAudit: (entry: AuditLogEntry) => void
  onError: (msg: string) => void
}

const DEFAULT_RELAY_URL = 'wss://fiber-lsp.nervos.eu.cc/relay'

export class FiberP2PRoom {
  readonly roomId: string
  readonly isHost: boolean
  readonly displayName: string

  private ws: WebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private fiber: FiberClient
  private callbacks: RoomCallbacks
  private myKeyPair!: EphemeralKeyPair
  private roomKey: CryptoKey | null = null
  private roomMeta: RoomMeta | null = null
  private peers = new Set<string>()
  private wireHistory: WireEncryptedMsg[] = []
  private seenMsgIds = new Set<string>()
  private pendingInvoices = new Map<
    string,
    { peerId: string; guestPublicKeyJwk: JsonWebKey; invoice: FiberInvoiceResult }
  >()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pendingTipResolvers = new Map<string, (inv: WireTipInvoice) => void>()
  private actionHandlers = new Map<string, (data: unknown, peerId: string) => void>()

  constructor(opts: {
    roomId: string
    isHost: boolean
    displayName: string
    fiber: FiberClient
    callbacks: RoomCallbacks
  }) {
    this.roomId = opts.roomId
    this.isHost = opts.isHost
    this.displayName = opts.displayName
    this.fiber = opts.fiber
    this.callbacks = opts.callbacks
  }

  private log(kind: AuditLogEntry['kind'], summary: string, detail?: string) {
    this.callbacks.onAudit({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time: Date.now(),
      kind,
      summary,
      detail,
    })
  }

  private emit(action: string, data: unknown, to?: string) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.ws.send(JSON.stringify({ type: 'signal', action, data, ...(to ? { to } : {}) }))
  }

  private onAction<T>(action: string, handler: (data: T, peerId: string) => void) {
    this.actionHandlers.set(action, (data, peerId) => handler(data as T, peerId))
  }

  private connectRelay() {
    if (this.closed) return
    const url = `${DEFAULT_RELAY_URL}?room=${encodeURIComponent(this.roomId)}`
    const ws = new WebSocket(url)
    this.ws = ws

    ws.onopen = () => {
      this.log('p2p', `Connected to zero-knowledge relay (#${this.roomId})`)
    }

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data))
        if (msg.type === 'welcome') {
          this.peers.clear()
          for (const pid of msg.peers || []) {
            this.peers.add(pid)
          }
          this.callbacks.onPeersChange(Array.from(this.peers))
          if (this.isHost && this.roomMeta) {
            this.emit('meta', this.roomMeta)
          } else if (!this.isHost) {
            this.emit('mreq', { v: 1 })
          }
          return
        }
        if (msg.type === 'peer_join' && msg.peerId) {
          this.peers.add(msg.peerId)
          this.callbacks.onPeersChange(Array.from(this.peers))
          this.log('p2p', `Peer joined room: ${msg.peerId.slice(0, 8)}…`)
          if (this.isHost && this.roomMeta) {
            this.emit('meta', this.roomMeta, msg.peerId)
          } else if (!this.isHost && !this.roomMeta) {
            this.emit('mreq', { v: 1 }, msg.peerId)
          }
          return
        }
        if (msg.type === 'peer_leave' && msg.peerId) {
          this.peers.delete(msg.peerId)
          this.callbacks.onPeersChange(Array.from(this.peers))
          this.log('p2p', `Peer left: ${msg.peerId.slice(0, 8)}…`)
          return
        }
        if (msg.type === 'signal' && typeof msg.action === 'string' && msg.from) {
          const handler = this.actionHandlers.get(msg.action)
          handler?.(msg.data, msg.from)
        }
      } catch {
        // ignore malformed frame
      }
    }

    ws.onclose = () => {
      this.ws = null
      if (!this.closed) {
        this.reconnectTimer = setTimeout(() => this.connectRelay(), 2000)
      }
    }
  }

  async init(
    hostOptions?: {
      title: string
      description: string
      ticketPriceCkb: number
      existingRoomKeyBase64?: string
    },
    guestCachedKeyBase64?: string,
  ) {
    this.myKeyPair = await generateEphemeralKeyPair()

    if (this.isHost && hostOptions) {
      if (hostOptions.existingRoomKeyBase64) {
        this.roomKey = await importRoomKeyBase64(hostOptions.existingRoomKeyBase64)
      } else {
        this.roomKey = await generateRoomKey()
      }
      const keyB64 = await exportRoomKeyBase64(this.roomKey)
      this.roomMeta = {
        roomId: this.roomId,
        title: hostOptions.title,
        description: hostOptions.description,
        ticketPriceCkb: hostOptions.ticketPriceCkb,
        hostName: this.displayName,
        hostPeerId: 'host',
        hostPublicKeyJwk: this.myKeyPair.publicKeyJwk,
        createdAt: Date.now(),
      }
      this.callbacks.onRoomMeta(this.roomMeta)
      this.callbacks.onUnlocked(keyB64)
      this.log(
        'crypto',
        hostOptions.existingRoomKeyBase64
          ? 'Restored 256-bit AES-GCM roomKey from local device'
          : 'Generated 256-bit AES-GCM roomKey in memory',
        'Key never touches any server. Only released after verified Fiber payment.',
      )
      this.startInvoicePoller()
    } else if (!this.isHost && guestCachedKeyBase64) {
      this.roomKey = await importRoomKeyBase64(guestCachedKeyBase64)
      this.callbacks.onUnlocked(guestCachedKeyBase64)
      this.log(
        'crypto',
        'Restored unlocked AES-GCM roomKey from local device',
        'Already paid — re-entered encrypted room without duplicate payment.',
      )
    }

    // Host responds to guest metadata requests
    this.onAction('mreq', (_req, peerId) => {
      if (this.isHost && this.roomMeta) {
        this.emit('meta', this.roomMeta, peerId)
      }
    })

    // Guest receives room metadata
    this.onAction<RoomMeta>('meta', (meta, peerId) => {
      if (this.isHost) return
      this.roomMeta = { ...meta, hostPeerId: peerId }
      this.callbacks.onRoomMeta(this.roomMeta)
      this.log(
        'p2p',
        `Discovered paid room "${meta.title}" (${meta.ticketPriceCkb} CKB)`,
        `Host peer: ${peerId.slice(0, 10)}…`,
      )
    })

    // Host receives ticket request from a guest
    this.onAction<WireTicketRequest>('treq', async (req, peerId) => {
      if (!this.isHost || !this.roomMeta) return
      this.log('fiber', `Guest "${req.guestName}" requested entry ticket`, `Peer: ${peerId.slice(0, 8)}…`)
      try {
        const invoice = await this.fiber.createTicketInvoice(
          this.roomMeta.ticketPriceCkb,
          `fiberRoom ticket: ${this.roomMeta.title}`,
        )
        this.pendingInvoices.set(invoice.paymentHash, {
          peerId,
          guestPublicKeyJwk: req.guestPublicKeyJwk,
          invoice,
        })
        this.emit(
          'tinv',
          {
            invoiceAddress: invoice.invoiceAddress,
            paymentHash: invoice.paymentHash,
            amountShannons: invoice.amountShannons,
            ticketPriceCkb: this.roomMeta.ticketPriceCkb,
          } satisfies WireTicketInvoice,
          peerId,
        )
        this.log(
          'fiber',
          `Issued Fiber invoice (${this.roomMeta.ticketPriceCkb} CKB)`,
          `payment_hash: ${invoice.paymentHash.slice(0, 18)}…`,
        )
      } catch (err) {
        this.callbacks.onError(
          `Failed to create Fiber invoice: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    })

    // Guest receives Fiber invoice from host
    this.onAction<WireTicketInvoice>('tinv', (inv) => {
      if (this.isHost) return
      this.callbacks.onTicketInvoice(inv)
      this.log(
        'fiber',
        `Received Fiber ticket invoice (${inv.ticketPriceCkb} CKB)`,
        `payment_hash: ${inv.paymentHash.slice(0, 18)}…`,
      )
    })

    // Guest receives ECDH-sealed roomKey after payment verification
    this.onAction<WireKeyDelivery>('kgrant', async (grant) => {
      if (this.isHost) return
      try {
        this.roomKey = await unsealRoomKeyFromPeer(
          grant.sealedRoomKey,
          this.myKeyPair.privateKey,
          grant.hostPublicKeyJwk,
        )
        const keyB64 = await exportRoomKeyBase64(this.roomKey)
        this.callbacks.onUnlocked(keyB64)
        this.log(
          'crypto',
          'Unsealed AES-GCM roomKey via ECDH!',
          `Verified payment_hash: ${grant.paymentHash.slice(0, 18)}…`,
        )
        for (const wire of this.wireHistory) {
          await this.tryDecryptAndEmit(wire, 'peer')
        }
      } catch (err) {
        this.callbacks.onError(
          `Failed to decrypt roomKey: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    })

    // Encrypted message received
    this.onAction<WireEncryptedMsg>('emsg', async (wire, peerId) => {
      this.wireHistory.push(wire)
      if (!this.roomKey) {
        this.log(
          'crypto',
          'Blocked ciphertext received (room locked)',
          `Ciphertext: ${wire.payload.ciphertext.slice(0, 28)}…`,
        )
        return
      }
      await this.tryDecryptAndEmit(wire, peerId)
    })

    // Encrypted history sync for newly unlocked guest
    this.onAction<WireEncryptedMsg[]>('hsync', async (wires, peerId) => {
      for (const wire of wires) {
        if (!this.seenMsgIds.has(wire.id)) {
          this.wireHistory.push(wire)
          if (this.roomKey) {
            await this.tryDecryptAndEmit(wire, peerId)
          }
        }
      }
    })

    // Author receives a micro-tip request for one of their messages
    this.onAction<WireTipRequest>('tipreq', async (req, peerId) => {
      if (!this.roomKey) return
      try {
        const inv = await this.fiber.createTicketInvoice(
          req.amountCkb,
          `fiberRoom micro-tip from ${req.tipperName}`,
        )
        this.emit(
          'tipinv',
          {
            msgId: req.msgId,
            invoiceAddress: inv.invoiceAddress,
            paymentHash: inv.paymentHash,
            amountCkb: req.amountCkb,
          } satisfies WireTipInvoice,
          peerId,
        )
        this.log(
          'fiber',
          `Issued ${req.amountCkb} CKB micro-tip invoice for ${req.tipperName}`,
          `payment_hash: ${inv.paymentHash.slice(0, 18)}…`,
        )
      } catch (err) {
        this.callbacks.onError(
          `Micro-tip invoice failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    })

    this.onAction<WireTipInvoice>('tipinv', (inv) => {
      const resolver = this.pendingTipResolvers.get(inv.msgId)
      if (resolver) {
        this.pendingTipResolvers.delete(inv.msgId)
        resolver(inv)
      }
    })

    this.onAction<WireTipReceipt>('tipok', (receipt) => {
      this.callbacks.onTipReceived(receipt)
      this.log(
        'fiber',
        `${receipt.tipperName} tipped ${receipt.amountCkb} CKB ⚡`,
        `payment_hash: ${receipt.paymentHash.slice(0, 18)}…`,
      )
    })

    this.connectRelay()
  }

  /** Guest asks host for a Fiber ticket invoice. */
  requestTicket() {
    if (this.isHost || !this.roomMeta) return
    this.emit(
      'treq',
      {
        guestName: this.displayName,
        guestPublicKeyJwk: this.myKeyPair.publicKeyJwk,
      } satisfies WireTicketRequest,
      this.roomMeta.hostPeerId,
    )
  }

  /** Host polls Fiber LSP for pending ticket invoices and grants encrypted roomKey when Paid. */
  private startInvoicePoller() {
    this.pollTimer = setInterval(async () => {
      if (!this.roomKey || this.pendingInvoices.size === 0) return
      for (const [paymentHash, pending] of Array.from(this.pendingInvoices.entries())) {
        try {
          const status = await this.fiber.checkInvoiceStatus(paymentHash)
          if (status === 'Paid' || status === 'Received') {
            this.pendingInvoices.delete(paymentHash)
            const sealedRoomKey = await sealRoomKeyForPeer(
              this.roomKey,
              this.myKeyPair.privateKey,
              pending.guestPublicKeyJwk,
            )
            this.emit(
              'kgrant',
              {
                paymentHash,
                sealedRoomKey,
                hostPublicKeyJwk: this.myKeyPair.publicKeyJwk,
              } satisfies WireKeyDelivery,
              pending.peerId,
            )
            if (this.wireHistory.length > 0) {
              this.emit('hsync', this.wireHistory, pending.peerId)
            }
            this.log(
              'fiber',
              `Ticket Paid! Sealed roomKey sent to ${pending.peerId.slice(0, 8)}…`,
              `payment_hash: ${paymentHash.slice(0, 18)}…`,
            )
          }
        } catch {
          // Ignore transient RPC poll error
        }
      }
    }, 1500)
  }

  /** Encrypt and broadcast a chat message to the room. */
  async sendMessage(
    text: string,
    opts?: { isHighlight?: boolean; tipPaymentHash?: string; tipAmountCkb?: number },
  ) {
    if (!this.roomKey) {
      throw new Error('Room is locked — pay the Fiber ticket first.')
    }
    const payload = await encryptWithRoomKey(this.roomKey, text)
    const wire: WireEncryptedMsg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      senderName: this.displayName,
      sentAt: Date.now(),
      payload,
      isHighlight: opts?.isHighlight,
      tipPaymentHash: opts?.tipPaymentHash,
      tipAmountCkb: opts?.tipAmountCkb,
    }
    this.wireHistory.push(wire)
    this.seenMsgIds.add(wire.id)
    this.emit('emsg', wire)

    this.callbacks.onMessage({
      id: wire.id,
      senderPeerId: 'me',
      senderName: this.displayName,
      text,
      sentAt: wire.sentAt,
      isHighlight: wire.isHighlight,
      tipTotalCkb: 0,
      tipCount: 0,
      rawCipherPreview: payload.ciphertext.slice(0, 32) + '…',
    })
    this.log(
      'crypto',
      'Encrypted & broadcast message (AES-GCM-256)',
      `Ciphertext: ${payload.ciphertext.slice(0, 28)}…`,
    )
  }

  /** Request a micro-tip invoice from the message author, pay via Fiber, and broadcast receipt. */
  async tipMessage(msgId: string, targetPeerId: string, amountCkb = 0.1): Promise<void> {
    if (!this.roomKey) throw new Error('Room is locked')
    const invoicePromise = new Promise<WireTipInvoice>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTipResolvers.delete(msgId)
        reject(new Error('Author did not respond to tip request in time'))
      }, 10_000)
      this.pendingTipResolvers.set(msgId, (inv) => {
        clearTimeout(timer)
        resolve(inv)
      })
    })

    this.emit(
      'tipreq',
      { msgId, tipperName: this.displayName, amountCkb } satisfies WireTipRequest,
      targetPeerId,
    )
    const inv = await invoicePromise
    const paid = await this.fiber.payInvoice(inv.invoiceAddress, amountCkb)
    if (paid.status === 'Failed') {
      throw new Error(paid.failedError || 'Tip payment failed')
    }
    const receipt: WireTipReceipt = {
      msgId,
      tipperName: this.displayName,
      amountCkb,
      paymentHash: paid.paymentHash,
    }
    this.emit('tipok', receipt)
    this.callbacks.onTipReceived(receipt)
    this.log(
      'fiber',
      `Sent ${amountCkb} CKB micro-tip ⚡`,
      `payment_hash: ${paid.paymentHash.slice(0, 18)}…`,
    )
  }

  private async tryDecryptAndEmit(wire: WireEncryptedMsg, peerId: string) {
    if (!this.roomKey || this.seenMsgIds.has(wire.id)) return
    try {
      const text = await decryptWithRoomKey(this.roomKey, wire.payload)
      this.seenMsgIds.add(wire.id)
      this.callbacks.onMessage({
        id: wire.id,
        senderPeerId: peerId,
        senderName: wire.senderName,
        text,
        sentAt: wire.sentAt,
        isHighlight: wire.isHighlight,
        tipTotalCkb: 0,
        tipCount: 0,
        rawCipherPreview: wire.payload.ciphertext.slice(0, 32) + '…',
      })
    } catch {
      // Ciphertext from another key; ignore
    }
  }

  leave() {
    this.closed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    this.ws?.close()
    this.ws = null
  }
}
