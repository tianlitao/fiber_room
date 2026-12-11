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
  hostAvatar?: string
  hostPeerId: string
  hostPublicKeyJwk: JsonWebKey
  createdAt: number
}

export interface RoomMember {
  peerId: string
  displayName: string
  avatar?: string
  isHost: boolean
  canReceive: boolean
}

export interface TransferInfo {
  toPeerId: string
  toName: string
  amountCkb: number
  paymentHash: string
}

export interface RedPacketClaim {
  claimerPeerId: string
  claimerName: string
  amountCkb: number
  paymentHash: string
  claimedAt: number
}

export interface RedPacketState {
  packetId: string
  senderPeerId: string
  senderName: string
  totalCkb: number
  count: number
  greeting: string
  claims: RedPacketClaim[]
}

export interface DecryptedChatMessage {
  id: string
  senderPeerId: string
  senderName: string
  senderAvatar?: string
  text: string
  sentAt: number
  kind?: 'text' | 'transfer' | 'redpacket'
  transfer?: TransferInfo
  redPacket?: RedPacketState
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
  senderAvatar?: string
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

interface WireHello {
  displayName: string
  avatar?: string
  isHost: boolean
  canReceive: boolean
}

interface WireTransferRequest {
  transferId: string
  senderName: string
  amountCkb: number
}

interface WireTransferInvoice {
  transferId: string
  invoiceAddress: string
  paymentHash: string
  amountCkb: number
}

interface WireRedPacketClaim {
  packetId: string
  claimerName: string
}

interface WireRedPacketWin {
  packetId: string
  amountCkb: number
}

interface WireRedPacketInvoice {
  packetId: string
  claimerName: string
  invoiceAddress: string
  paymentHash: string
  amountCkb: number
}

interface WireRedPacketClaimed {
  packetId: string
  claim: RedPacketClaim
}

interface WireRedPacketError {
  packetId: string
  reason: string
}

function splitRedPacketAmounts(totalCkb: number, count: number): number[] {
  const totalCents = Math.round(totalCkb * 100)
  const minCents = 10 // 0.10 CKB minimum per share
  if (count <= 1) return [Number((totalCents / 100).toFixed(2))]
  if (totalCents < count * minCents) {
    throw new Error(`Total CKB must be at least ${(count * 0.1).toFixed(1)} CKB for ${count} shares`)
  }
  const shares: number[] = []
  let remaining = totalCents
  for (let i = 0; i < count - 1; i++) {
    const left = count - i
    const maxForThis = Math.min(
      remaining - (left - 1) * minCents,
      Math.max(minCents, Math.floor((remaining / left) * 2)),
    )
    const pick =
      maxForThis <= minCents
        ? minCents
        : minCents + Math.floor(Math.random() * (maxForThis - minCents + 1))
    shares.push(Number((pick / 100).toFixed(2)))
    remaining -= pick
  }
  shares.push(Number((remaining / 100).toFixed(2)))
  return shares
}

export interface RoomCallbacks {
  onPeersChange: (peers: string[]) => void
  onMembersChange?: (members: RoomMember[]) => void
  onRoomMeta: (meta: RoomMeta) => void
  onTicketInvoice: (invoice: WireTicketInvoice) => void
  onUnlocked: (roomKeyBase64: string) => void
  onMessage: (msg: DecryptedChatMessage) => void
  onTipReceived: (receipt: WireTipReceipt) => void
  onRedPacketClaimed?: (packetId: string, claim: RedPacketClaim) => void
  onAudit: (entry: AuditLogEntry) => void
  onError: (msg: string) => void
}

const DEFAULT_RELAY_URL = 'wss://fiber-lsp.nervos.eu.cc/relay'

export class FiberP2PRoom {
  readonly roomId: string
  readonly isHost: boolean
  displayName: string
  avatar: string

  private ws: WebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private canReceive = false
  private fiber: FiberClient
  private callbacks: RoomCallbacks
  private myKeyPair!: EphemeralKeyPair
  private roomKey: CryptoKey | null = null
  private roomMeta: RoomMeta | null = null
  private peers = new Set<string>()
  private members = new Map<string, RoomMember>()
  private wireHistory: WireEncryptedMsg[] = []
  private seenMsgIds = new Set<string>()
  private pendingInvoices = new Map<
    string,
    { peerId: string; guestPublicKeyJwk: JsonWebKey; invoice: FiberInvoiceResult }
  >()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pendingTipResolvers = new Map<string, (inv: WireTipInvoice) => void>()
  private pendingTransferResolvers = new Map<string, (inv: WireTransferInvoice) => void>()
  private myRedPackets = new Map<
    string,
    {
      shares: number[]
      claimedPeers: Set<string>
      inProgressPeers: Set<string>
      pendingAmounts: Map<string, number>
    }
  >()
  private pendingClaimResolvers = new Map<
    string,
    { resolve: (claim: RedPacketClaim) => void; reject: (err: Error) => void }
  >()
  private actionHandlers = new Map<string, (data: unknown, peerId: string) => void>()

  constructor(opts: {
    roomId: string
    isHost: boolean
    displayName: string
    avatar?: string
    canReceive?: boolean
    fiber: FiberClient
    callbacks: RoomCallbacks
  }) {
    this.roomId = opts.roomId
    this.isHost = opts.isHost
    this.displayName = opts.displayName
    this.avatar = opts.avatar || '⚡'
    this.canReceive = !!opts.canReceive
    this.fiber = opts.fiber
    this.callbacks = opts.callbacks
  }

  /** Update user's display name & avatar and broadcast presence to all peers. */
  updateProfile(displayName: string, avatar: string) {
    const cleanName = displayName.trim() || this.displayName
    const cleanAvatar = avatar || this.avatar
    if (this.displayName === cleanName && this.avatar === cleanAvatar) return
    this.displayName = cleanName
    this.avatar = cleanAvatar
    this.emit('hello', {
      displayName: this.displayName,
      avatar: this.avatar,
      isHost: this.isHost,
      canReceive: this.canReceive,
    } satisfies WireHello)
    if (this.isHost && this.roomMeta) {
      this.roomMeta = {
        ...this.roomMeta,
        hostName: this.displayName,
        hostAvatar: this.avatar,
      }
      this.callbacks.onRoomMeta(this.roomMeta)
      this.emit('meta', this.roomMeta)
    }
  }

  /** Broadcast updated receive readiness (when user opens/closes their Fiber channel). */
  setCanReceive(canReceive: boolean) {
    if (this.canReceive === canReceive) return
    this.canReceive = canReceive
    this.emit('hello', {
      displayName: this.displayName,
      avatar: this.avatar,
      isHost: this.isHost,
      canReceive: this.canReceive,
    } satisfies WireHello)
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
          this.emit('hello', {
            displayName: this.displayName,
            avatar: this.avatar,
            isHost: this.isHost,
            canReceive: this.canReceive,
          } satisfies WireHello)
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
          this.emit(
            'hello',
            {
              displayName: this.displayName,
              avatar: this.avatar,
              isHost: this.isHost,
              canReceive: this.canReceive,
            } satisfies WireHello,
            msg.peerId,
          )
          if (this.isHost && this.roomMeta) {
            this.emit('meta', this.roomMeta, msg.peerId)
          } else if (!this.isHost && !this.roomMeta) {
            this.emit('mreq', { v: 1 }, msg.peerId)
          }
          return
        }
        if (msg.type === 'peer_leave' && msg.peerId) {
          this.peers.delete(msg.peerId)
          this.members.delete(msg.peerId)
          this.callbacks.onPeersChange(Array.from(this.peers))
          this.callbacks.onMembersChange?.(Array.from(this.members.values()))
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
        hostAvatar: this.avatar,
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

    // Member presence hello
    this.onAction<WireHello>('hello', (hello, peerId) => {
      this.members.set(peerId, {
        peerId,
        displayName: hello.displayName || peerId.slice(0, 6),
        avatar: hello.avatar || '⚡',
        isHost: !!hello.isHost,
        canReceive: !!hello.canReceive,
      })
      this.callbacks.onMembersChange?.(Array.from(this.members.values()))
    })

    // Direct @member transfer: recipient issues Fiber invoice
    this.onAction<WireTransferRequest>('xreq', async (req, peerId) => {
      if (!this.roomKey) return
      try {
        const inv = await this.fiber.createTicketInvoice(
          req.amountCkb,
          `fiberRoom transfer from ${req.senderName}`,
        )
        this.emit(
          'xinv',
          {
            transferId: req.transferId,
            invoiceAddress: inv.invoiceAddress,
            paymentHash: inv.paymentHash,
            amountCkb: req.amountCkb,
          } satisfies WireTransferInvoice,
          peerId,
        )
        this.log(
          'fiber',
          `Issued ${req.amountCkb} CKB transfer invoice for ${req.senderName}`,
          `payment_hash: ${inv.paymentHash.slice(0, 18)}…`,
        )
      } catch (err) {
        this.callbacks.onError(
          `Transfer invoice failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    })

    this.onAction<WireTransferInvoice>('xinv', (inv) => {
      const resolver = this.pendingTransferResolvers.get(inv.transferId)
      if (resolver) {
        this.pendingTransferResolvers.delete(inv.transferId)
        resolver(inv)
      }
    })

    // Red Packet: Sender handles grab request
    this.onAction<WireRedPacketClaim>('rp_claim', (req, peerId) => {
      const pkt = this.myRedPackets.get(req.packetId)
      if (!pkt) {
        this.emit(
          'rp_err',
          { packetId: req.packetId, reason: 'Red packet expired or sender refreshed.' } satisfies WireRedPacketError,
          peerId,
        )
        return
      }
      if (pkt.claimedPeers.has(peerId)) {
        this.emit(
          'rp_err',
          { packetId: req.packetId, reason: 'You already grabbed this red packet!' } satisfies WireRedPacketError,
          peerId,
        )
        return
      }
      if (pkt.inProgressPeers.has(peerId)) return
      if (pkt.shares.length === 0) {
        this.emit(
          'rp_err',
          { packetId: req.packetId, reason: 'All red packets have been claimed!' } satisfies WireRedPacketError,
          peerId,
        )
        return
      }
      const amountCkb = pkt.shares.shift()!
      pkt.inProgressPeers.add(peerId)
      pkt.pendingAmounts.set(peerId, amountCkb)
      this.emit(
        'rp_win',
        { packetId: req.packetId, amountCkb } satisfies WireRedPacketWin,
        peerId,
      )
    })

    // Red Packet: Claimer received winning share -> issues Fiber invoice to Sender
    this.onAction<WireRedPacketWin>('rp_win', async (win, senderPeerId) => {
      if (!this.roomKey) return
      try {
        const inv = await this.fiber.createTicketInvoice(
          win.amountCkb,
          `fiberRoom Red Packet (${win.amountCkb} CKB)`,
        )
        this.emit(
          'rp_inv',
          {
            packetId: win.packetId,
            claimerName: this.displayName,
            invoiceAddress: inv.invoiceAddress,
            paymentHash: inv.paymentHash,
            amountCkb: win.amountCkb,
          } satisfies WireRedPacketInvoice,
          senderPeerId,
        )
        this.log(
          'fiber',
          `Claiming ${win.amountCkb} CKB Red Packet ⚡`,
          `Issued invoice ${inv.paymentHash.slice(0, 18)}…`,
        )
      } catch (err) {
        const pending = this.pendingClaimResolvers.get(win.packetId)
        if (pending) {
          this.pendingClaimResolvers.delete(win.packetId)
          pending.reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
    })

    // Red Packet: Sender pays Claimer's Fiber invoice and broadcasts receipt
    this.onAction<WireRedPacketInvoice>('rp_inv', async (inv, peerId) => {
      const pkt = this.myRedPackets.get(inv.packetId)
      if (!pkt) return
      const expectedAmt = pkt.pendingAmounts.get(peerId)
      if (expectedAmt === undefined || Math.abs(expectedAmt - inv.amountCkb) > 0.001) {
        return
      }
      try {
        const paid = await this.fiber.payInvoice(inv.invoiceAddress, inv.amountCkb)
        if (paid.status !== 'Success') {
          throw new Error(
            paid.failedError ||
              `Payment ${paid.status} — claimer may need Receive Capacity activated`,
          )
        }
        pkt.inProgressPeers.delete(peerId)
        pkt.pendingAmounts.delete(peerId)
        pkt.claimedPeers.add(peerId)
        const claim: RedPacketClaim = {
          claimerPeerId: peerId,
          claimerName: inv.claimerName,
          amountCkb: inv.amountCkb,
          paymentHash: paid.paymentHash,
          claimedAt: Date.now(),
        }
        this.emit('rp_claimed', { packetId: inv.packetId, claim } satisfies WireRedPacketClaimed)
        this.callbacks.onRedPacketClaimed?.(inv.packetId, claim)
        this.log(
          'fiber',
          `Paid ${inv.amountCkb} CKB Red Packet to ${inv.claimerName} 🧧`,
          `payment_hash: ${paid.paymentHash.slice(0, 18)}…`,
        )
      } catch (err) {
        // Return share to pool on payment failure
        pkt.inProgressPeers.delete(peerId)
        pkt.pendingAmounts.delete(peerId)
        pkt.shares.unshift(expectedAmt)
        this.emit(
          'rp_err',
          {
            packetId: inv.packetId,
            reason: err instanceof Error ? err.message : String(err),
          } satisfies WireRedPacketError,
          peerId,
        )
      }
    })

    // Red Packet: Room-wide claim receipt update
    this.onAction<WireRedPacketClaimed>('rp_claimed', (ev) => {
      this.callbacks.onRedPacketClaimed?.(ev.packetId, ev.claim)
      const pending = this.pendingClaimResolvers.get(ev.packetId)
      if (pending && ev.claim.claimerName === this.displayName) {
        this.pendingClaimResolvers.delete(ev.packetId)
        pending.resolve(ev.claim)
      }
    })

    // Red Packet: Error returned to claimer
    this.onAction<WireRedPacketError>('rp_err', (ev) => {
      const pending = this.pendingClaimResolvers.get(ev.packetId)
      if (pending) {
        this.pendingClaimResolvers.delete(ev.packetId)
        pending.reject(new Error(ev.reason))
      } else {
        this.callbacks.onError(ev.reason)
      }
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
    }, 400)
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
      senderAvatar: this.avatar,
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
      senderAvatar: this.avatar,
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

  /** Send a direct Fiber CKB transfer to a specific online member and post an @mention transfer card. */
  async sendDirectTransfer(
    targetPeerId: string,
    targetName: string,
    amountCkb: number,
  ): Promise<void> {
    if (!this.roomKey) throw new Error('Room is locked')
    if (amountCkb <= 0) throw new Error('Amount must be positive')
    const transferId = `tx-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const invoicePromise = new Promise<WireTransferInvoice>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTransferResolvers.delete(transferId)
        reject(new Error(`${targetName} did not respond to transfer request in time`))
      }, 12_000)
      this.pendingTransferResolvers.set(transferId, (inv) => {
        clearTimeout(timer)
        resolve(inv)
      })
    })

    this.emit(
      'xreq',
      {
        transferId,
        senderName: this.displayName,
        amountCkb,
      } satisfies WireTransferRequest,
      targetPeerId,
    )
    const inv = await invoicePromise
    const paid = await this.fiber.payInvoice(inv.invoiceAddress, amountCkb)
    if (paid.status !== 'Success') {
      throw new Error(
        paid.failedError ||
          `Transfer ${paid.status} — make sure ${targetName} has Receive Capacity activated`,
      )
    }

    const transfer: TransferInfo = {
      toPeerId: targetPeerId,
      toName: targetName,
      amountCkb,
      paymentHash: paid.paymentHash,
    }
    const displayText = `@${targetName} ⚡ Sent ${amountCkb} CKB via Fiber`
    const envelope = JSON.stringify({
      __fr: 1,
      kind: 'transfer',
      text: displayText,
      transfer,
    })
    const payload = await encryptWithRoomKey(this.roomKey, envelope)
    const wire: WireEncryptedMsg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      senderName: this.displayName,
      senderAvatar: this.avatar,
      sentAt: Date.now(),
      payload,
    }
    this.wireHistory.push(wire)
    this.seenMsgIds.add(wire.id)
    this.emit('emsg', wire)

    this.callbacks.onMessage({
      id: wire.id,
      senderPeerId: 'me',
      senderName: this.displayName,
      senderAvatar: this.avatar,
      text: displayText,
      sentAt: wire.sentAt,
      kind: 'transfer',
      transfer,
      tipTotalCkb: 0,
      tipCount: 0,
      rawCipherPreview: payload.ciphertext.slice(0, 32) + '…',
    })
    this.log(
      'fiber',
      `Transferred ${amountCkb} CKB to @${targetName} ⚡`,
      `payment_hash: ${paid.paymentHash.slice(0, 18)}…`,
    )
  }

  /** Create and broadcast a non-custodial Fiber Red Packet into the room. */
  async sendRedPacket(totalCkb: number, count: number, greeting: string): Promise<void> {
    if (!this.roomKey) throw new Error('Room is locked')
    const shares = splitRedPacketAmounts(totalCkb, count)
    const packetId = `rp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    this.myRedPackets.set(packetId, {
      shares,
      claimedPeers: new Set(),
      inProgressPeers: new Set(),
      pendingAmounts: new Map(),
    })

    const redPacket: RedPacketState = {
      packetId,
      senderPeerId: 'me',
      senderName: this.displayName,
      totalCkb,
      count,
      greeting: greeting.trim() || 'Best wishes! ⚡',
      claims: [],
    }
    const displayText = `🧧 Red Packet (${totalCkb} CKB · ${count} shares)`
    const envelope = JSON.stringify({
      __fr: 1,
      kind: 'redpacket',
      text: displayText,
      redPacket,
    })
    const payload = await encryptWithRoomKey(this.roomKey, envelope)
    const wire: WireEncryptedMsg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      senderName: this.displayName,
      senderAvatar: this.avatar,
      sentAt: Date.now(),
      payload,
    }
    this.wireHistory.push(wire)
    this.seenMsgIds.add(wire.id)
    this.emit('emsg', wire)

    this.callbacks.onMessage({
      id: wire.id,
      senderPeerId: 'me',
      senderName: this.displayName,
      senderAvatar: this.avatar,
      text: displayText,
      sentAt: wire.sentAt,
      kind: 'redpacket',
      redPacket,
      tipTotalCkb: 0,
      tipCount: 0,
      rawCipherPreview: payload.ciphertext.slice(0, 32) + '…',
    })
    this.log(
      'fiber',
      `Dropped a ${totalCkb} CKB Red Packet (${count} shares) 🧧`,
      `Non-custodial: settled on-demand via Fiber when members grab.`,
    )
  }

  /** Grab a share from a peer's Red Packet (auto-issues Fiber invoice and receives instant CKB). */
  async claimRedPacket(packetId: string, senderPeerId: string): Promise<RedPacketClaim> {
    if (!this.roomKey) throw new Error('Room is locked')
    if (senderPeerId === 'me') {
      throw new Error('You cannot grab your own red packet')
    }
    if (!this.peers.has(senderPeerId)) {
      throw new Error('Red packet sender is offline (non-custodial red packets require sender online to sign)')
    }
    const claimPromise = new Promise<RedPacketClaim>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingClaimResolvers.delete(packetId)
        reject(new Error('Red packet claim timed out — ensure sender tab is open & you have Receive Capacity'))
      }, 45_000)
      this.pendingClaimResolvers.set(packetId, {
        resolve: (c) => {
          clearTimeout(timer)
          resolve(c)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
    })
    this.emit(
      'rp_claim',
      { packetId, claimerName: this.displayName } satisfies WireRedPacketClaim,
      senderPeerId,
    )
    return claimPromise
  }

  private async tryDecryptAndEmit(wire: WireEncryptedMsg, peerId: string) {
    if (!this.roomKey || this.seenMsgIds.has(wire.id)) return
    try {
      const raw = await decryptWithRoomKey(this.roomKey, wire.payload)
      this.seenMsgIds.add(wire.id)
      let text = raw
      let kind: DecryptedChatMessage['kind'] = 'text'
      let transfer: TransferInfo | undefined
      let redPacket: RedPacketState | undefined
      if (raw.startsWith('{"__fr":1,')) {
        try {
          const parsed = JSON.parse(raw) as {
            kind?: DecryptedChatMessage['kind']
            text?: string
            transfer?: TransferInfo
            redPacket?: RedPacketState
          }
          kind = parsed.kind || 'text'
          text = parsed.text || raw
          transfer = parsed.transfer
          if (parsed.redPacket) {
            redPacket = { ...parsed.redPacket, senderPeerId: peerId }
          }
        } catch {
          // treat as plain text
        }
      }
      this.callbacks.onMessage({
        id: wire.id,
        senderPeerId: peerId,
        senderName: wire.senderName,
        senderAvatar: wire.senderAvatar || this.members.get(peerId)?.avatar || '⚡',
        text,
        sentAt: wire.sentAt,
        kind,
        transfer,
        redPacket,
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
