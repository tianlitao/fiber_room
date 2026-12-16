import { useEffect, useMemo, useRef, useState } from 'react'
import { ccc } from '@ckb-ccc/connector-react'
import { QRCodeSVG } from 'qrcode.react'
import {
  ArrowDownToLine,
  ArrowRightLeft,
  Check,
  Copy,
  Download,
  ExternalLink,
  Gift,
  KeyRound,
  Lock,
  LogOut,
  Menu,
  Plus,
  Radio,
  RotateCcw,
  Send,
  Settings,
  ShieldCheck,
  Shuffle,
  Smile,
  Sparkles,
  Trash2,
  Unlock,
  Users,
  Wallet,
  X,
  Zap,
} from 'lucide-react'
import {
  FiberClient,
  formatCkb,
  type FiberConnectionConfig,
  type FiberNodeStatus,
} from './lib/fiber'
import {
  fetchLspPublicStatus,
  type LspPublicStatus,
} from './lib/lspAuth'
import {
  LspSignerManager,
  type DepositProgress,
} from './lib/lspSigner'
import {
  FiberP2PRoom,
  type AuditLogEntry,
  type DecryptedChatMessage,
  type RoomMember,
  type RoomMeta,
} from './lib/p2pRoom'
import {
  AVATAR_PRESETS,
  generateRandomProfile,
  getAvatarBg,
  loadOrCreateProfile,
  saveProfile,
} from './lib/profile'
import {
  clearRoomMessages,
  loadRoomMessages,
  saveRoomMessages,
} from './lib/roomHistory'

const DEFAULT_CONFIG: FiberConnectionConfig = {
  rpcUrl: 'https://fiber-lsp.nervos.eu.cc',
  wsUrl: 'wss://fiber-lsp.nervos.eu.cc/ws',
  biscuitToken: '',
  currency: 'Fibt',
  nodeLabel: '',
}

interface SavedHostedRoom {
  roomId: string
  title: string
  description: string
  ticketPriceCkb: number
  hostName: string
  roomKeyBase64: string
  updatedAt: number
}

interface SavedGuestKey {
  roomKeyBase64: string
  title?: string
  updatedAt: number
}

interface RoomSessionState {
  roomId: string
  isHost: boolean
  displayName: string
  meta: RoomMeta | null
  unlocked: boolean
  peers: string[]
  members: RoomMember[]
  messages: DecryptedChatMessage[]
  auditLogs: AuditLogEntry[]
  ticketInvoice: {
    invoiceAddress: string
    paymentHash: string
    ticketPriceCkb: number
  } | null
  requestingTicket: boolean
  payingTicket: boolean
  unreadCount: number
  lastMessagePreview: string
  lastActivityAt: number
}

const EMOJI_GROUPS: Array<{ label: string; emojis: string[] }> = [
  {
    label: 'Crypto & Fiber',
    emojis: ['⚡', '🔥', '🚀', '💎', '🪙', '💰', '🔒', '🔓', '🛡️', '🌐', '📈', '🧠'],
  },
  {
    label: 'Faces',
    emojis: ['😀', '😂', '🥹', '😍', '😎', '🤔', '🤯', '🫡', '😅', '😭', '🥳', '👀'],
  },
  {
    label: 'Gestures',
    emojis: ['👍', '👏', '🙌', '🤝', '🫶', '🙏', '💯', '🎉', '❤️', '✨', '🎯', '✅'],
  },
]

function isEmojiOnly(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 16) return false
  return /^(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}|\uFE0F|\u200D|\s)+$/u.test(trimmed)
}

const HOSTED_ROOMS_KEY = 'fiberroom_hosted_rooms'
const GUEST_KEYS_KEY = 'fiberroom_guest_keys'

function loadHostedRooms(): SavedHostedRoom[] {
  try {
    const raw = localStorage.getItem(HOSTED_ROOMS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function loadGuestKeys(): Record<string, SavedGuestKey> {
  try {
    const raw = localStorage.getItem(GUEST_KEYS_KEY)
    if (!raw) return {}
    return JSON.parse(raw) || {}
  } catch {
    return {}
  }
}

function generateRoomSlug(): string {
  const words = ['alpha', 'fiber', 'silk', 'ckb', 'orbit', 'nova', 'pulse', 'zen']
  const w1 = words[Math.floor(Math.random() * words.length)]
  const w2 = words[Math.floor(Math.random() * words.length)]
  const suffix = Math.random().toString(36).slice(2, 6)
  return `${w1}-${w2}-${suffix}`
}

export default function App() {
  // Parse room ID from URL hash (?room=xxx)
  const initialRoomFromUrl = useMemo(() => {
    const params = new URLSearchParams(window.location.search)
    return params.get('room') || ''
  }, [])

  // Fiber connection config (persisted in localStorage)
  const [fiberConfig, setFiberConfig] = useState<FiberConnectionConfig>(() => {
    try {
      const saved = localStorage.getItem('fiberroom_config')
      if (saved) return { ...DEFAULT_CONFIG, ...JSON.parse(saved) }
    } catch {
      // ignore
    }
    return DEFAULT_CONFIG
  })
  const fiberClient = useMemo(() => new FiberClient(fiberConfig), [])
  const [nodeStatus, setNodeStatus] = useState<FiberNodeStatus>({
    online: false,
    channelCount: 0,
    localBalanceShannons: 0n,
    remoteBalanceShannons: 0n,
  })
  const [showSettings, setShowSettings] = useState(false)
  const [lspPublicStatus, setLspPublicStatus] = useState<LspPublicStatus | null>(null)
  const [registeringTenant, setRegisteringTenant] = useState(false)
  const [tenantId, setTenantId] = useState<string>(() => localStorage.getItem('fiberroom_tenant_id') || '')

  // CKB CCC Wallet (JoyID / MetaMask / OKX) & Deposit to Fiber Channel
  const { open: openWalletModal, disconnect: disconnectWallet } = ccc.useCcc()
  const cccSigner = ccc.useSigner()
  const [ckbAddress, setCkbAddress] = useState<string>('')
  const [ckbBalance, setCkbBalance] = useState<string>('')
  const [depositAmountCkb, setDepositAmountCkb] = useState('200')
  const [depositing, setDepositing] = useState(false)
  const [activatingInbound, setActivatingInbound] = useState(false)
  const [closingChannels, setClosingChannels] = useState(false)
  const [closeNotice, setCloseNotice] = useState<string | null>(null)
  const [confirmingChannel, setConfirmingChannel] = useState(false)
  const [depositProgress, setDepositProgress] = useState<DepositProgress | null>(null)
  const [signerError, setSignerError] = useState<string | null>(null)

  const lspSignerRef = useRef<LspSignerManager | null>(null)
  if (!lspSignerRef.current) {
    lspSignerRef.current = new LspSignerManager({
      rpcUrl: DEFAULT_CONFIG.rpcUrl,
      wsUrl: DEFAULT_CONFIG.wsUrl,
    })
  }
  lspSignerRef.current.setSigningErrorHandler(setSignerError)
  lspSignerRef.current.setChannelSignedHandler(() => {
    setTimeout(() => {
      fiberClient.getStatus().then(setNodeStatus).catch(() => {})
    }, 250)
  })
  fiberClient.setAuthorizer(lspSignerRef.current)

  // Lobby form & persistent user profile (random on first visit, editable anytime)
  const [modeTab, setModeTab] = useState<'create' | 'join'>(
    initialRoomFromUrl ? 'join' : 'create',
  )
  const initialProfile = useMemo(() => loadOrCreateProfile(), [])
  const [displayName, setDisplayName] = useState(initialProfile.displayName)
  const [avatar, setAvatar] = useState(initialProfile.avatar)
  const [showProfileModal, setShowProfileModal] = useState(false)
  const [showLobbyAvatarPicker, setShowLobbyAvatarPicker] = useState(false)
  const [profileDraftName, setProfileDraftName] = useState(initialProfile.displayName)
  const [profileDraftAvatar, setProfileDraftAvatar] = useState(initialProfile.avatar)

  // Persist profile & broadcast live updates to all connected rooms
  const applyProfile = (nextName: string, nextAvatar: string) => {
    const cleanName = nextName.trim() || 'Anon'
    const cleanAvatar = nextAvatar || '⚡'
    setDisplayName(cleanName)
    setAvatar(cleanAvatar)
    saveProfile({ displayName: cleanName, avatar: cleanAvatar })
    roomsRef.current.forEach((room) => room.updateProfile(cleanName, cleanAvatar))
    setRoomStates((prev) => {
      const next = { ...prev }
      for (const id of Object.keys(next)) {
        next[id] = { ...next[id], displayName: cleanName }
      }
      return next
    })
  }

  const handleRandomizeProfile = (inModal = false) => {
    const fresh = generateRandomProfile()
    if (inModal) {
      setProfileDraftName(fresh.displayName)
      setProfileDraftAvatar(fresh.avatar)
    } else {
      applyProfile(fresh.displayName, fresh.avatar)
    }
  }
  const [roomTitle, setRoomTitle] = useState('CKB Alpha Signals #1')
  const [roomDesc, setRoomDesc] = useState(
    'Zero-server encrypted alpha group. Pay once via Fiber Network, zero platform fee.',
  )
  const [ticketPriceCkb, setTicketPriceCkb] = useState('1')
  const [joinRoomId, setJoinRoomId] = useState(initialRoomFromUrl)
  const [hostedRooms, setHostedRooms] = useState<SavedHostedRoom[]>(loadHostedRooms)
  const [guestKeys, setGuestKeys] = useState<Record<string, SavedGuestKey>>(loadGuestKeys)

  // Multi-room sessions (simultaneous WeChat-style live rooms)
  const roomsRef = useRef<Map<string, FiberP2PRoom>>(new Map())
  const [roomStates, setRoomStates] = useState<Record<string, RoomSessionState>>({})
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null)
  const selectedRoomIdRef = useRef<string | null>(null)
  selectedRoomIdRef.current = selectedRoomId

  const [errorBanner, setErrorBanner] = useState<string | null>(null)

  // Chat composer, emoji picker, @transfer & red packet popovers
  const [draft, setDraft] = useState('')
  const [showMobileRooms, setShowMobileRooms] = useState(false)
  const [installPrompt, setInstallPrompt] = useState<{
    prompt: () => Promise<void>
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
  } | null>(null)

  useEffect(() => {
    const onBeforeInstall = (e: Event) => {
      e.preventDefault()
      setInstallPrompt(
        e as unknown as {
          prompt: () => Promise<void>
          userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
        },
      )
    }
    const onInstalled = () => setInstallPrompt(null)
    window.addEventListener('beforeinstallprompt', onBeforeInstall)
    window.addEventListener('appinstalled', onInstalled)
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  const handleInstallPwa = async () => {
    if (!installPrompt) return
    await installPrompt.prompt()
    const choice = await installPrompt.userChoice.catch(() => ({ outcome: 'dismissed' as const }))
    if (choice.outcome === 'accepted') setInstallPrompt(null)
  }
  const [showEmojiPicker, setShowEmojiPicker] = useState(false)
  const [showTransferPopover, setShowTransferPopover] = useState(false)
  const [transferTargetPeerId, setTransferTargetPeerId] = useState('')
  const [transferAmountCkb, setTransferAmountCkb] = useState('1')
  const [sendingTransfer, setSendingTransfer] = useState(false)
  const [showRedPacketPopover, setShowRedPacketPopover] = useState(false)
  const [rpTotalCkb, setRpTotalCkb] = useState('3')
  const [rpCount, setRpCount] = useState('2')
  const [rpGreeting, setRpGreeting] = useState('CKB Fiber to the moon! 🚀')
  const [sendingRedPacket, setSendingRedPacket] = useState(false)
  const [claimingPacketId, setClaimingPacketId] = useState<string | null>(null)
  const [tippingMsgId, setTippingMsgId] = useState<string | null>(null)
  const [copiedLink, setCopiedLink] = useState(false)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const composerInputRef = useRef<HTMLInputElement>(null)

  const activeSession = selectedRoomId ? roomStates[selectedRoomId] ?? null : null
  const activeRoomId = activeSession?.roomId ?? null
  const isHost = activeSession?.isHost ?? false
  const roomMeta = activeSession?.meta ?? null
  const unlocked = activeSession?.unlocked ?? false
  const peers = activeSession?.peers ?? []
  const members = activeSession?.members ?? []
  const messages = activeSession?.messages ?? []
  const auditLogs = activeSession?.auditLogs ?? []
  const ticketInvoice = activeSession?.ticketInvoice ?? null
  const requestingTicket = activeSession?.requestingTicket ?? false
  const payingTicket = activeSession?.payingTicket ?? false

  const updateRoomState = (
    roomId: string,
    updater: (prev: RoomSessionState) => RoomSessionState,
  ) => {
    setRoomStates((prev) => {
      const cur = prev[roomId]
      if (!cur) return prev
      return { ...prev, [roomId]: updater(cur) }
    })
  }

  useEffect(() => {
    fiberClient.updateConfig(fiberConfig)
    lspSignerRef.current?.updateEndpoints(
      fiberConfig.rpcUrl,
      fiberConfig.wsUrl,
      fiberConfig.biscuitToken,
    )
    localStorage.setItem('fiberroom_config', JSON.stringify(fiberConfig))
    fiberClient.getStatus().then(setNodeStatus)
  }, [fiberConfig, fiberClient])

  // Start background WebSocket signing daemon if tenant is already registered
  useEffect(() => {
    if (!fiberConfig.biscuitToken) return
    lspSignerRef.current
      ?.ensureInitialized()
      .then(({ tenantId: activeTid }) => {
        const savedTid = localStorage.getItem('fiberroom_tenant_id')
        if (savedTid && activeTid && savedTid !== activeTid) {
          // Local IndexedDB signer was reset; clear mismatched old tenant token
          localStorage.removeItem('fiberroom_tenant_id')
          setTenantId('')
          setFiberConfig((c) => ({ ...c, biscuitToken: '', nodeLabel: '' }))
          return
        }
        lspSignerRef.current?.startSigningSubscription()
      })
      .catch(() => {})
    return () => {
      lspSignerRef.current?.stop()
    }
  }, [fiberConfig.biscuitToken])

  // Load connected CKB CCC wallet address & Testnet balance
  useEffect(() => {
    if (!cccSigner) {
      setCkbAddress('')
      setCkbBalance('')
      return
    }
    let cancelled = false
    Promise.all([cccSigner.getRecommendedAddress(), cccSigner.getBalance()])
      .then(([addr, bal]) => {
        if (cancelled) return
        setCkbAddress(addr)
        setCkbBalance(ccc.fixedPointToString(bal))
      })
      .catch(() => {})
    const connectedRooms = Object.values(roomStates).sort(
    (a, b) => b.lastActivityAt - a.lastActivityAt,
  )
  const offlineHostedRooms = hostedRooms.filter((r) => !roomStates[r.roomId])

  return () => {
      cancelled = true
    }
  }, [cccSigner])

  useEffect(() => {
    if (!showSettings) return
    fetchLspPublicStatus(fiberConfig.rpcUrl)
      .then(setLspPublicStatus)
      .catch(() => setLspPublicStatus(null))
  }, [showSettings, fiberConfig.rpcUrl])

  const handleRegisterTenant = async () => {
    setRegisteringTenant(true)
    setErrorBanner(null)
    try {
      const reg = await lspSignerRef.current!.registerTenant()
      setTenantId(reg.tenantId)
      localStorage.setItem('fiberroom_tenant_id', reg.tenantId)
      setFiberConfig((c) => ({
        ...c,
        biscuitToken: reg.token,
        nodeLabel: reg.tenantId.slice(0, 8),
      }))
      const updated = await fetchLspPublicStatus(fiberConfig.rpcUrl).catch(() => null)
      if (updated) setLspPublicStatus(updated)
    } catch (err) {
      setErrorBanner(
        `Tenant registration failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      setRegisteringTenant(false)
    }
  }

  const handleDepositAndOpenChannel = async () => {
    if (!cccSigner) {
      openWalletModal()
      return
    }
    const amt = Math.max(100, parseFloat(depositAmountCkb) || 200)
    const prevChannelCount = nodeStatus.channelCount
    const prevBalance = nodeStatus.localBalanceShannons
    setDepositing(true)
    setConfirmingChannel(false)
    setDepositProgress(null)
    setErrorBanner(null)
    try {
      const res = await lspSignerRef.current!.depositAndOpenChannel({
        cccSigner,
        amountCkb: amt,
        onProgress: (p) => setDepositProgress(p),
      })
      // Refresh tenant token if auto-registered during deposit
      const { tenantId: tid, token } = await lspSignerRef.current!.ensureInitialized()
      if (token && token !== fiberConfig.biscuitToken) {
        setTenantId(tid)
        localStorage.setItem('fiberroom_tenant_id', tid)
        setFiberConfig((c) => ({ ...c, biscuitToken: token, nodeLabel: tid.slice(0, 8) }))
      }

      // Poll Fiber LSP until the new channel reaches ChannelReady on-chain
      setDepositing(false)
      setConfirmingChannel(true)
      const pollStart = Date.now()
      const pollDeadline = pollStart + 120_000
      let confirmed = false
      while (Date.now() < pollDeadline) {
        await new Promise((r) => setTimeout(r, 3000))
        const st = await fiberClient.getStatus()
        setNodeStatus(st)
        const elapsedSec = Math.round((Date.now() - pollStart) / 1000)
        if (st.channelCount > prevChannelCount || st.localBalanceShannons > prevBalance) {
          confirmed = true
          setDepositProgress({
            step: 'done',
            message: `Channel Ready! Available Fiber balance: ${formatCkb(st.localBalanceShannons)} (${st.channelCount} ch)`,
            channelId: res.channelId,
            txHash: res.txHash,
          })
          // Also refresh L1 CKB balance
          cccSigner.getBalance().then((bal) => setCkbBalance(ccc.fixedPointToString(bal))).catch(() => {})
          break
        }
        setDepositProgress({
          step: 'done',
          message: `Waiting for CKB Testnet confirmation… (${elapsedSec}s)`,
          channelId: res.channelId,
          txHash: res.txHash,
        })
      }
      if (!confirmed) {
        setDepositProgress({
          step: 'done',
          message: 'Funding tx broadcasted. Click "Save & Test Connection" in a moment to refresh balance.',
          channelId: res.channelId,
          txHash: res.txHash,
        })
      }
    } catch (err) {
      const errMsg =
        err instanceof Error
          ? err.message
          : typeof err === 'object' && err !== null
            ? ((err as { message?: string; reason?: string }).message ||
                (err as { reason?: string }).reason ||
                JSON.stringify(err))
            : String(err)
      setErrorBanner(`Deposit / Open Channel failed: ${errMsg}`)
    } finally {
      setDepositing(false)
      setConfirmingChannel(false)
    }
  }

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length, selectedRoomId])

  useEffect(() => {
    return () => {
      for (const room of roomsRef.current.values()) {
        room.leave()
      }
      roomsRef.current.clear()
    }
  }, [])

  const isFiberReady = nodeStatus.online && nodeStatus.channelCount > 0
  const hasRecvCapacity = nodeStatus.remoteBalanceShannons > 0n
  const canSendCkb = isFiberReady && nodeStatus.localBalanceShannons > 0n
  const receivableMembers = members.filter((m) => m.canReceive)

  // Auto-enter room when opening an invite link (?room=xxx)
  const autoEnteredRef = useRef(false)
  useEffect(() => {
    if (!initialRoomFromUrl || autoEnteredRef.current) return
    const savedHost = hostedRooms.find((r) => r.roomId === initialRoomFromUrl)
    if (savedHost) {
      if (isFiberReady && hasRecvCapacity) {
        autoEnteredRef.current = true
        void startRoom(true, savedHost)
      }
      return
    }
    autoEnteredRef.current = true
    void startRoom(false, undefined, initialRoomFromUrl)
  }, [initialRoomFromUrl, isFiberReady, hasRecvCapacity])

  // Broadcast live receive-readiness to all active rooms whenever channel balance changes
  useEffect(() => {
    for (const room of roomsRef.current.values()) {
      room.setCanReceive(hasRecvCapacity)
    }
  }, [hasRecvCapacity])

  const saveHostedRoomLocal = (entry: SavedHostedRoom) => {
    setHostedRooms((prev) => {
      const next = [entry, ...prev.filter((r) => r.roomId !== entry.roomId)].slice(0, 8)
      localStorage.setItem(HOSTED_ROOMS_KEY, JSON.stringify(next))
      return next
    })
  }

  const destroyHostedRoomLocal = (roomIdToRemove: string) => {
    clearRoomMessages(roomIdToRemove)
    setHostedRooms((prev) => {
      const next = prev.filter((r) => r.roomId !== roomIdToRemove)
      localStorage.setItem(HOSTED_ROOMS_KEY, JSON.stringify(next))
      return next
    })
  }

  const saveGuestKeyLocal = (roomIdToSave: string, keyB64: string, title?: string) => {
    setGuestKeys((prev) => {
      const next = {
        ...prev,
        [roomIdToSave]: {
          roomKeyBase64: keyB64,
          title: title || prev[roomIdToSave]?.title,
          updatedAt: Date.now(),
        },
      }
      localStorage.setItem(GUEST_KEYS_KEY, JSON.stringify(next))
      return next
    })
  }

  const updateGuestKeyTitleLocal = (roomIdToSave: string, title: string) => {
    setGuestKeys((prev) => {
      const existing = prev[roomIdToSave]
      if (!existing || existing.title === title) return prev
      const next = {
        ...prev,
        [roomIdToSave]: { ...existing, title },
      }
      localStorage.setItem(GUEST_KEYS_KEY, JSON.stringify(next))
      return next
    })
  }

  const destroyGuestKeyLocal = (roomIdToRemove: string) => {
    clearRoomMessages(roomIdToRemove)
    setGuestKeys((prev) => {
      const next = { ...prev }
      delete next[roomIdToRemove]
      localStorage.setItem(GUEST_KEYS_KEY, JSON.stringify(next))
      return next
    })
  }

  const selectRoom = (roomId: string | null) => {
    setSelectedRoomId(roomId)
    setShowMobileRooms(false)
    setShowEmojiPicker(false)
    setShowTransferPopover(false)
    setShowRedPacketPopover(false)
    const url = new URL(window.location.href)
    if (roomId) {
      url.searchParams.set('room', roomId)
      updateRoomState(roomId, (cur) => ({ ...cur, unreadCount: 0 }))
    } else {
      url.searchParams.delete('room')
    }
    window.history.replaceState({}, '', url.toString())
  }

  const startRoom = async (
    asHost: boolean,
    resumeHosted?: SavedHostedRoom,
    joinRoomIdOverride?: string,
  ) => {
    setErrorBanner(null)
    if (asHost && !isFiberReady) {
      setShowSettings(true)
      setErrorBanner('Please connect to Fiber LSP and deposit CKB to open a channel before creating a paid room.')
      return
    }
    if (asHost && !hasRecvCapacity) {
      setErrorBanner('Please activate 20 CKB Receive Capacity first so your channel can receive guest ticket payments.')
      return
    }
    const targetRoomId = asHost
      ? resumeHosted?.roomId || generateRoomSlug()
      : (joinRoomIdOverride ?? joinRoomId).trim()
    if (!targetRoomId) {
      setErrorBanner('Please enter a Room ID or paste an invite link.')
      return
    }
    const cleanId = targetRoomId.includes('room=')
      ? new URL(targetRoomId).searchParams.get('room') || targetRoomId
      : targetRoomId

    // If already connected to this room, just switch focus to it
    if (roomsRef.current.has(cleanId)) {
      selectRoom(cleanId)
      return
    }

    const effectiveTitle = resumeHosted?.title || roomTitle.trim() || 'Private Fiber Room'
    const effectiveDesc = resumeHosted?.description ?? roomDesc.trim()
    const effectivePrice =
      resumeHosted?.ticketPriceCkb ?? Math.max(0.01, parseFloat(ticketPriceCkb) || 1)
    const effectiveName = resumeHosted?.hostName || displayName.trim() || (asHost ? 'Host' : 'Guest')
    const cachedGuestKey = !asHost ? guestKeys[cleanId]?.roomKeyBase64 : undefined
    const restoredMessages = asHost || cachedGuestKey ? loadRoomMessages(cleanId) : []
    const lastRestored = restoredMessages[restoredMessages.length - 1]

    const initialSession: RoomSessionState = {
      roomId: cleanId,
      isHost: asHost,
      displayName: effectiveName,
      meta: null,
      unlocked: false,
      peers: [],
      members: [],
      messages: restoredMessages,
      auditLogs: [],
      ticketInvoice: null,
      requestingTicket: false,
      payingTicket: false,
      unreadCount: 0,
      lastMessagePreview: lastRestored
        ? `${lastRestored.senderName}: ${lastRestored.text}`
        : asHost
          ? 'Room live · waiting for guests'
          : 'Connecting…',
      lastActivityAt: lastRestored?.sentAt || Date.now(),
    }

    setRoomStates((prev) => ({ ...prev, [cleanId]: initialSession }))
    selectRoom(cleanId)

    const p2p = new FiberP2PRoom({
      roomId: cleanId,
      isHost: asHost,
      displayName: effectiveName,
      avatar,
      canReceive: hasRecvCapacity,
      fiber: fiberClient,
      callbacks: {
        onPeersChange: (p) => updateRoomState(cleanId, (cur) => ({ ...cur, peers: p })),
        onMembersChange: (m) => updateRoomState(cleanId, (cur) => ({ ...cur, members: m })),
        onRoomMeta: (meta) => {
          updateRoomState(cleanId, (cur) => ({
            ...cur,
            meta,
            lastMessagePreview:
              cur.messages.length === 0 ? `${meta.ticketPriceCkb} CKB ticket` : cur.lastMessagePreview,
          }))
          if (!asHost && meta.title) {
            updateGuestKeyTitleLocal(cleanId, meta.title)
          }
        },
        onTicketInvoice: (inv) =>
          updateRoomState(cleanId, (cur) => ({
            ...cur,
            requestingTicket: false,
            ticketInvoice: {
              invoiceAddress: inv.invoiceAddress,
              paymentHash: inv.paymentHash,
              ticketPriceCkb: inv.ticketPriceCkb,
            },
          })),
        onUnlocked: (roomKeyBase64) => {
          updateRoomState(cleanId, (cur) => ({
            ...cur,
            unlocked: true,
            payingTicket: false,
            lastMessagePreview: cur.messages.length === 0 ? 'Unlocked · E2E encrypted' : cur.lastMessagePreview,
          }))
          if (asHost) {
            saveHostedRoomLocal({
              roomId: cleanId,
              title: effectiveTitle,
              description: effectiveDesc,
              ticketPriceCkb: effectivePrice,
              hostName: effectiveName,
              roomKeyBase64,
              updatedAt: Date.now(),
            })
          } else {
            saveGuestKeyLocal(cleanId, roomKeyBase64)
          }
        },
        onMessage: (msg) =>
          updateRoomState(cleanId, (cur) => {
            if (cur.messages.some((m) => m.id === msg.id)) return cur
            const isBackground = selectedRoomIdRef.current !== cleanId
            const nextMessages = [...cur.messages, msg]
            saveRoomMessages(cleanId, nextMessages)
            return {
              ...cur,
              messages: nextMessages,
              unreadCount: isBackground ? cur.unreadCount + 1 : 0,
              lastMessagePreview: `${msg.senderName}: ${msg.text}`,
              lastActivityAt: msg.sentAt || Date.now(),
            }
          }),
        onTipReceived: (receipt) =>
          updateRoomState(cleanId, (cur) => {
            const nextMessages = cur.messages.map((m) =>
              m.id === receipt.msgId
                ? {
                    ...m,
                    tipTotalCkb: Number((m.tipTotalCkb + receipt.amountCkb).toFixed(4)),
                    tipCount: m.tipCount + 1,
                  }
                : m,
            )
            saveRoomMessages(cleanId, nextMessages)
            return {
              ...cur,
              messages: nextMessages,
            }
          }),
        onRedPacketClaimed: (packetId, claim) => {
          setErrorBanner(null)
          fiberClient.getStatus().then(setNodeStatus)
          updateRoomState(cleanId, (cur) => {
            const nextMessages = cur.messages.map((m) => {
              if (m.kind !== 'redpacket' || m.redPacket?.packetId !== packetId) return m
              if (m.redPacket.claims.some((c) => c.paymentHash === claim.paymentHash)) return m
              return {
                ...m,
                redPacket: {
                  ...m.redPacket,
                  claims: [...m.redPacket.claims, claim],
                },
              }
            })
            saveRoomMessages(cleanId, nextMessages)
            return {
              ...cur,
              messages: nextMessages,
            }
          })
        },
        onAudit: (entry) =>
          updateRoomState(cleanId, (cur) => ({
            ...cur,
            auditLogs: [entry, ...cur.auditLogs].slice(0, 60),
          })),
        onError: (err) => setErrorBanner(`[#${cleanId}] ${err}`),
      },
    })

    roomsRef.current.set(cleanId, p2p)
    await p2p.init(
      asHost
        ? {
            title: effectiveTitle,
            description: effectiveDesc,
            ticketPriceCkb: effectivePrice,
            existingRoomKeyBase64: resumeHosted?.roomKeyBase64,
          }
        : undefined,
      cachedGuestKey,
    )
  }

  const leaveRoom = (roomIdToLeave: string) => {
    const inst = roomsRef.current.get(roomIdToLeave)
    inst?.leave()
    roomsRef.current.delete(roomIdToLeave)
    setRoomStates((prev) => {
      const next = { ...prev }
      delete next[roomIdToLeave]
      if (selectedRoomIdRef.current === roomIdToLeave) {
        const remaining = Object.keys(next)
        selectRoom(remaining.length > 0 ? remaining[0] : null)
      }
      return next
    })
  }

  const handleLeave = () => {
    if (!selectedRoomId) return
    leaveRoom(selectedRoomId)
  }

  const handleRequestTicket = () => {
    if (!selectedRoomId) return
    const p2p = roomsRef.current.get(selectedRoomId)
    if (!p2p) return
    setErrorBanner(null)
    updateRoomState(selectedRoomId, (cur) => ({ ...cur, requestingTicket: true }))
    p2p.requestTicket()
  }

  const handleActivateInbound = async () => {
    setActivatingInbound(true)
    setErrorBanner(null)
    try {
      const base = fiberConfig.rpcUrl.replace(/\/+$/, '')
      const invRes = await fetch(`${base}/lsp/inbound-invoice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount_ckb: 20 }),
      })
      const invData = await invRes.json()
      if (!invRes.ok || !invData.invoice_address) {
        throw new Error(invData.error?.message || invData.error || 'Failed to get inbound invoice')
      }
      const paid = await fiberClient.payInvoice(invData.invoice_address, 20)
      if (paid.status !== 'Success') {
        throw new Error(paid.failedError || `Payment ended with status: ${paid.status}`)
      }
      const st = await fiberClient.getStatus()
      setNodeStatus(st)
      setDepositProgress({
        step: 'done',
        message: `Receive capacity activated! Spendable: ${formatCkb(st.localBalanceShannons)} · Receivable: ${formatCkb(st.remoteBalanceShannons)}`,
      })
    } catch (err) {
      setErrorBanner(
        `Inbound activation failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      setActivatingInbound(false)
    }
  }

  const handleCloseChannels = async () => {
    if (!window.confirm('Cooperatively close open Fiber channel(s) and withdraw your CKB balance + reserve back to your L1 CKB wallet?')) {
      return
    }
    setClosingChannels(true)
    setCloseNotice(null)
    setErrorBanner(null)
    try {
      const res = await lspSignerRef.current!.closeAllChannels((msg) => {
        setCloseNotice(msg)
      })
      setSignerError(null)
      const st = await fiberClient.getStatus()
      setNodeStatus(st)
      if (cccSigner) {
        cccSigner.getBalance().then((bal) => setCkbBalance(ccc.fixedPointToString(bal))).catch(() => {})
      }
      setCloseNotice(
        `✅ Closed ${res.closedCount} channel(s)! Your CKB balance (+ 99 CKB reserve) is returning to your L1 wallet (~15s).`,
      )
    } catch (err) {
      setErrorBanner(
        `Close channel failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      setClosingChannels(false)
    }
  }

  const handlePayTicket = async () => {
    if (!ticketInvoice || !selectedRoomId) return
    const targetRoom = selectedRoomId
    if (!isFiberReady) {
      setShowSettings(true)
      setErrorBanner('Connect Fiber LSP and deposit CKB to pay via channel, or scan the QR code with an external Fiber wallet.')
      return
    }
    setErrorBanner(null)
    updateRoomState(targetRoom, (cur) => ({ ...cur, payingTicket: true }))
    try {
      const res = await fiberClient.payInvoice(
        ticketInvoice.invoiceAddress,
        ticketInvoice.ticketPriceCkb,
      )
      if (res.status === 'Failed') {
        setErrorBanner(res.failedError || 'Fiber payment failed (check if Host has inbound receive capacity)')
        updateRoomState(targetRoom, (cur) => ({ ...cur, payingTicket: false }))
      } else if (res.status !== 'Success') {
        setErrorBanner(`Payment still ${res.status}. Ensure both Host and Guest tabs are open for channel signing.`)
        updateRoomState(targetRoom, (cur) => ({ ...cur, payingTicket: false }))
      } else {
        fiberClient.getStatus().then(setNodeStatus)
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err))
      updateRoomState(targetRoom, (cur) => ({ ...cur, payingTicket: false }))
    }
  }

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault()
    const text = draft.trim()
    if (!text || !selectedRoomId) return
    const p2p = roomsRef.current.get(selectedRoomId)
    if (!p2p) return
    try {
      await p2p.sendMessage(text)
      setDraft('')
      setShowEmojiPicker(false)
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err))
    }
  }

  const handleInsertEmoji = (emoji: string) => {
    setDraft((prev) => prev + emoji)
    composerInputRef.current?.focus()
  }

  const handleTip = async (msg: DecryptedChatMessage) => {
    if (!selectedRoomId || msg.senderPeerId === 'me' || msg.senderPeerId === 'peer') return
    const p2p = roomsRef.current.get(selectedRoomId)
    if (!p2p) return
    setTippingMsgId(msg.id)
    setErrorBanner(null)
    try {
      await p2p.tipMessage(msg.id, msg.senderPeerId, 0.1)
      fiberClient.getStatus().then(setNodeStatus)
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err))
    } finally {
      setTippingMsgId(null)
    }
  }

  const handleDirectTransfer = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedRoomId) return
    const p2p = roomsRef.current.get(selectedRoomId)
    if (!p2p) return
    const recipient =
      receivableMembers.find((m) => m.peerId === transferTargetPeerId) ||
      receivableMembers[0]
    if (!recipient) {
      setErrorBanner('No online member with an active Fiber receive channel.')
      return
    }
    const amt = parseFloat(transferAmountCkb)
    if (!amt || amt <= 0) {
      setErrorBanner('Enter a valid CKB amount.')
      return
    }
    setSendingTransfer(true)
    setErrorBanner(null)
    try {
      await p2p.sendDirectTransfer(recipient.peerId, recipient.displayName, amt)
      setShowTransferPopover(false)
      fiberClient.getStatus().then(setNodeStatus)
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err))
    } finally {
      setSendingTransfer(false)
    }
  }

  const handleSendRedPacket = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedRoomId) return
    const p2p = roomsRef.current.get(selectedRoomId)
    if (!p2p) return
    const total = parseFloat(rpTotalCkb)
    const count = Math.max(1, Math.min(20, parseInt(rpCount, 10) || 1))
    if (!total || total < count * 0.1) {
      setErrorBanner(`Total CKB must be at least ${(count * 0.1).toFixed(1)} CKB for ${count} shares.`)
      return
    }
    setSendingRedPacket(true)
    setErrorBanner(null)
    try {
      await p2p.sendRedPacket(total, count, rpGreeting)
      setShowRedPacketPopover(false)
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err))
    } finally {
      setSendingRedPacket(false)
    }
  }

  const handleClaimRedPacket = async (packetId: string, senderPeerId: string) => {
    if (!selectedRoomId) return
    const p2p = roomsRef.current.get(selectedRoomId)
    if (!p2p) return
    if (!hasRecvCapacity) {
      setShowSettings(true)
      setErrorBanner('Activate 20 CKB Receive Capacity first so your channel can receive Red Packet payouts!')
      return
    }
    setClaimingPacketId(packetId)
    setErrorBanner(null)
    try {
      await p2p.claimRedPacket(packetId, senderPeerId)
      fiberClient.getStatus().then(setNodeStatus)
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err))
    } finally {
      setClaimingPacketId(null)
    }
  }

  const copyShareLink = () => {
    if (!activeRoomId) return
    const url = `${window.location.origin}${window.location.pathname}?room=${activeRoomId}`
    navigator.clipboard.writeText(url)
    setCopiedLink(true)
    setTimeout(() => setCopiedLink(false), 2000)
  }

  const connectedRooms = Object.values(roomStates).sort(
    (a, b) => b.lastActivityAt - a.lastActivityAt,
  )
  const offlineHostedRooms = hostedRooms.filter((r) => !roomStates[r.roomId])
  const hostedIdSet = new Set(hostedRooms.map((r) => r.roomId))
  const savedJoinedRooms = Object.entries(guestKeys)
    .filter(([rid]) => !hostedIdSet.has(rid))
    .map(([roomId, info]) => ({ roomId, ...info }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const offlineJoinedRooms = savedJoinedRooms.filter((r) => !roomStates[r.roomId])
  const totalUnread = connectedRooms.reduce((acc, r) => acc + r.unreadCount, 0)

  return (
    <div className="min-h-[100dvh] flex flex-col bg-zinc-950 text-zinc-100 overflow-x-hidden">
      {/* Top Navbar */}
      <header className="h-14 border-b border-zinc-800/80 px-3 sm:px-4 md:px-6 flex items-center justify-between gap-2 bg-zinc-950/90 backdrop-blur sticky top-0 z-30">
        <div className="flex items-center gap-2 min-w-0">
          {connectedRooms.length > 0 && (
            <button
              onClick={() => setShowMobileRooms((v) => !v)}
              className="md:hidden relative p-1.5 rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300 hover:text-white cursor-pointer shrink-0"
              title="Rooms"
            >
              <Menu className="w-4 h-4" />
              {totalUnread > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-emerald-500 text-zinc-950 font-bold text-[9px] flex items-center justify-center">
                  {totalUnread > 9 ? '9+' : totalUnread}
                </span>
              )}
            </button>
          )}
          <div className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center text-emerald-400 shrink-0">
            <Zap className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="font-semibold tracking-tight leading-none flex items-center gap-2 text-sm sm:text-base">
              <span className="truncate">fiberRoom</span>
              <span className="hidden sm:inline-flex text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 shrink-0">
                P2P + Fiber LSP
              </span>
            </div>
            <p className="hidden sm:block text-[11px] text-zinc-500 mt-0.5 truncate">
              Pay-to-Enter Ephemeral Chat · Zero Server Storage
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {installPrompt && (
            <button
              onClick={handleInstallPwa}
              title="Install fiberRoom App"
              className="flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-lg text-[11px] sm:text-xs border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 transition cursor-pointer whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">Install</span>
            </button>
          )}
          <button
            onClick={() => {
              setProfileDraftName(displayName)
              setProfileDraftAvatar(avatar)
              setShowProfileModal(true)
            }}
            title={`Edit profile (${displayName})`}
            className="flex items-center gap-1.5 px-2 sm:px-2.5 py-1 rounded-lg text-xs border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 transition cursor-pointer shrink-0"
          >
            <span
              className={`w-6 h-6 rounded-full bg-gradient-to-br border flex items-center justify-center text-sm leading-none shrink-0 ${getAvatarBg(avatar)}`}
            >
              {avatar}
            </span>
            <span className="hidden md:inline max-w-[96px] truncate text-zinc-200 font-medium">
              {displayName}
            </span>
          </button>
          <button
            onClick={() => setShowSettings(true)}
            className="flex items-center gap-1.5 sm:gap-2 px-2 sm:px-3 py-1.5 rounded-lg text-[11px] sm:text-xs border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 transition cursor-pointer whitespace-nowrap shrink-0"
          >
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                nodeStatus.online ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
            />
            <Wallet className="w-3.5 h-3.5 text-zinc-400 hidden sm:block shrink-0" />
            <span className="font-mono max-w-[132px] sm:max-w-none truncate">
              {nodeStatus.online
                ? `${formatCkb(nodeStatus.localBalanceShannons)} (${nodeStatus.channelCount} ch)`
                : 'Connect LSP'}
            </span>
            <Settings className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
          </button>

          {activeRoomId && (
            <button
              onClick={handleLeave}
              title="Leave current room"
              className="flex items-center gap-1.5 px-2 sm:px-3 py-1.5 rounded-lg text-xs border border-zinc-800 bg-zinc-900 hover:bg-red-950/50 hover:border-red-800/60 hover:text-red-300 transition cursor-pointer whitespace-nowrap shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Leave</span>
            </button>
          )}
        </div>
      </header>

      {errorBanner && (
        <div className="bg-red-950/60 border-b border-red-800/60 px-3.5 sm:px-6 py-2 text-xs text-red-200 flex items-center justify-between gap-3">
          <span className="min-w-0 break-words">{errorBanner}</span>
          <button
            onClick={() => setErrorBanner(null)}
            className="text-red-400 hover:text-red-200 shrink-0 cursor-pointer font-medium"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Content with WeChat-style Multi-Room Sidebar (Drawer on mobile) */}
      <div className="flex-1 flex min-h-0 relative">
        {connectedRooms.length > 0 && showMobileRooms && (
          <div
            onClick={() => setShowMobileRooms(false)}
            className="md:hidden fixed inset-0 top-14 bg-black/65 backdrop-blur-xs z-30"
          />
        )}
        {connectedRooms.length > 0 && (
          <aside
            className={`${
              showMobileRooms
                ? 'fixed inset-y-0 left-0 top-14 z-40 flex w-72 shadow-2xl'
                : 'hidden'
            } md:static md:z-auto md:flex md:w-64 shrink-0 border-r border-zinc-800/80 bg-zinc-950 flex-col h-[calc(100dvh-3.5rem)]`}
          >
            <div className="px-3 py-3 border-b border-zinc-800/80 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-zinc-300">
                Rooms ({connectedRooms.length})
              </span>
              <button
                onClick={() => selectRoom(null)}
                className={`flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium transition cursor-pointer ${
                  selectedRoomId === null
                    ? 'bg-emerald-500 text-zinc-950'
                    : 'bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-emerald-300'
                }`}
                title="Create or join another room without leaving current rooms"
              >
                <Plus className="w-3 h-3" />
                New / Join
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {connectedRooms.map((r) => {
                const isSelected = r.roomId === selectedRoomId
                return (
                  <div
                    key={r.roomId}
                    onClick={() => selectRoom(r.roomId)}
                    className={`group relative rounded-xl px-2.5 py-2.5 cursor-pointer transition border ${
                      isSelected
                        ? 'bg-emerald-500/15 border-emerald-500/35'
                        : 'bg-zinc-900/40 hover:bg-zinc-900 border-transparent hover:border-zinc-800'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            r.unlocked ? 'bg-emerald-400' : 'bg-amber-400'
                          }`}
                        />
                        <span className="text-xs font-medium text-zinc-100 truncate">
                          {r.meta?.title || `#${r.roomId}`}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {r.unreadCount > 0 && (
                          <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-emerald-500 text-zinc-950 font-bold text-[10px] flex items-center justify-center">
                            {r.unreadCount > 99 ? '99+' : r.unreadCount}
                          </span>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            leaveRoom(r.roomId)
                          }}
                          title="Leave this room"
                          className="opacity-80 md:opacity-0 md:group-hover:opacity-100 p-1 rounded hover:bg-red-500/20 text-zinc-500 hover:text-red-300 transition cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5 md:w-3 md:h-3" />
                        </button>
                      </div>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 text-[10px]">
                      <span className="text-zinc-500 truncate">
                        {r.lastMessagePreview}
                      </span>
                      <span className="shrink-0 font-mono text-zinc-500 flex items-center gap-1">
                        {r.isHost && (
                          <span className="text-emerald-400">HOST</span>
                        )}
                        {!r.unlocked && !r.isHost && (
                          <span className="text-amber-400">LOCKED</span>
                        )}
                        <span>· {r.peers.length + 1}</span>
                      </span>
                    </div>
                  </div>
                )
              })}

              {offlineHostedRooms.length > 0 && (
                <div className="pt-3 mt-2 border-t border-zinc-800/70 space-y-1">
                  <div className="px-2 text-[10px] font-mono uppercase text-zinc-500">
                    Offline Hosted
                  </div>
                  {offlineHostedRooms.map((r) => (
                    <div
                      key={r.roomId}
                      className="rounded-xl px-2.5 py-2 bg-zinc-900/30 border border-zinc-800/60 flex items-center justify-between gap-1.5"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] text-zinc-300 truncate">{r.title}</div>
                        <div className="text-[10px] font-mono text-zinc-500 truncate">
                          #{r.roomId}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          onClick={() => startRoom(true, r)}
                          className="px-2 py-1 rounded-md bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 text-[10px] font-medium cursor-pointer"
                        >
                          Resume
                        </button>
                        <button
                          onClick={() => destroyHostedRoomLocal(r.roomId)}
                          title="Burn local roomKey"
                          className="p-1 rounded-md hover:bg-red-500/20 text-zinc-500 hover:text-red-300 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {offlineJoinedRooms.length > 0 && (
                <div className="pt-3 mt-2 border-t border-zinc-800/70 space-y-1">
                  <div className="px-2 text-[10px] font-mono uppercase text-zinc-500">
                    Offline Joined
                  </div>
                  {offlineJoinedRooms.map((r) => (
                    <div
                      key={r.roomId}
                      className="rounded-xl px-2.5 py-2 bg-zinc-900/30 border border-zinc-800/60 flex items-center justify-between gap-1.5"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] text-zinc-300 truncate">
                          {r.title || `Room #${r.roomId}`}
                        </div>
                        <div className="text-[10px] font-mono text-zinc-500 truncate">
                          #{r.roomId}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          onClick={() => startRoom(false, undefined, r.roomId)}
                          className="px-2 py-1 rounded-md bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 text-[10px] font-medium cursor-pointer"
                        >
                          Rejoin
                        </button>
                        <button
                          onClick={() => destroyGuestKeyLocal(r.roomId)}
                          title="Burn local roomKey"
                          className="p-1 rounded-md hover:bg-red-500/20 text-zinc-500 hover:text-red-300 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        )}

      {!activeRoomId ? (
        <main className="flex-1 flex items-center justify-center p-3.5 sm:p-6 md:p-8 overflow-y-auto">
          <div className="w-full max-w-4xl grid md:grid-cols-5 gap-5 sm:gap-6 items-start">
            {/* Left Value Prop */}
            <div className="md:col-span-2 space-y-4 sm:space-y-5 pt-1 sm:pt-2">
              <div className="inline-flex items-center gap-1.5 text-xs text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2.5 py-1 rounded-full">
                <ShieldCheck className="w-3.5 h-3.5" />
                Cryptographically Enforced Paywall
              </div>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight leading-tight">
                Private rooms unlocked by{' '}
                <span className="text-emerald-400">Fiber Network</span>.
              </h1>
              <p className="text-sm text-zinc-400 leading-relaxed">
                Create an encrypted alpha group, paid Q&amp;A room, or private creator
                chat in seconds. Guests pay directly to your Fiber LSP wallet to
                receive the AES-256 room key.
              </p>

              <div className="space-y-3 pt-2 text-xs text-zinc-400">
                <div className="flex items-start gap-2.5">
                  <Lock className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-zinc-200">Zero server storage:</strong>{' '}
                    Messages are encrypted end-to-end with AES-256-GCM; relay sees only ciphertext.
                  </span>
                </div>
                <div className="flex items-start gap-2.5">
                  <KeyRound className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-zinc-200">Unbypassable ticket:</strong>{' '}
                    Room AES-256 key is ECDH-sealed only after Fiber invoice settlement.
                  </span>
                </div>
                <div className="flex items-start gap-2.5">
                  <Zap className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-zinc-200">0% platform fee:</strong> 100%
                    of ticket revenue settles instantly over CKB Fiber channels.
                  </span>
                </div>
              </div>
            </div>

            {/* Right Card: Create or Join */}
            <div className="md:col-span-3 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-6 shadow-2xl">
              <div className="grid grid-cols-2 p-1 rounded-xl bg-zinc-950 border border-zinc-800 mb-5">
                <button
                  onClick={() => setModeTab('create')}
                  className={`py-2 text-xs font-medium rounded-lg transition cursor-pointer ${
                    modeTab === 'create'
                      ? 'bg-zinc-800 text-white shadow'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Create Paid Room
                </button>
                <button
                  onClick={() => setModeTab('join')}
                  className={`py-2 text-xs font-medium rounded-lg transition cursor-pointer ${
                    modeTab === 'join'
                      ? 'bg-zinc-800 text-white shadow'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  Join Existing Room
                </button>
              </div>

              <div className="space-y-4">
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-xs text-zinc-400">
                      Your Identity (Avatar &amp; Display Name)
                    </label>
                    <button
                      type="button"
                      onClick={() => handleRandomizeProfile(false)}
                      className="inline-flex items-center gap-1 text-[11px] text-emerald-400 hover:text-emerald-300 cursor-pointer"
                      title="Generate random name & avatar"
                    >
                      <Shuffle className="w-3 h-3" />
                      Random
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowLobbyAvatarPicker((v) => !v)}
                      title="Click to change avatar"
                      className={`w-11 h-11 rounded-xl bg-gradient-to-br border flex items-center justify-center text-xl shrink-0 transition hover:scale-105 cursor-pointer ${getAvatarBg(avatar)}`}
                    >
                      {avatar}
                    </button>
                    <input
                      value={displayName}
                      onChange={(e) => {
                        setDisplayName(e.target.value)
                        saveProfile({ displayName: e.target.value, avatar })
                      }}
                      onBlur={() => applyProfile(displayName, avatar)}
                      placeholder="e.g. NeonFox42"
                      className="flex-1 min-w-0 px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm focus:outline-none focus:border-emerald-500/60"
                    />
                  </div>
                  {showLobbyAvatarPicker && (
                    <div className="mt-2 p-2.5 rounded-xl bg-zinc-950 border border-zinc-800 grid grid-cols-8 gap-1.5">
                      {AVATAR_PRESETS.map((preset) => (
                        <button
                          key={preset.emoji}
                          type="button"
                          onClick={() => {
                            applyProfile(displayName, preset.emoji)
                            setShowLobbyAvatarPicker(false)
                          }}
                          className={`h-9 rounded-lg bg-gradient-to-br border flex items-center justify-center text-lg transition cursor-pointer ${preset.bg} ${
                            avatar === preset.emoji
                              ? 'ring-2 ring-emerald-400 scale-105'
                              : 'opacity-80 hover:opacity-100'
                          }`}
                        >
                          {preset.emoji}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {modeTab === 'create' ? (
                  <>
                    <div>
                      <label className="block text-xs text-zinc-400 mb-1.5">
                        Room Title
                      </label>
                      <input
                        value={roomTitle}
                        onChange={(e) => setRoomTitle(e.target.value)}
                        className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm focus:outline-none focus:border-emerald-500/60"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-zinc-400 mb-1.5">
                        Public Pitch (visible before paying)
                      </label>
                      <textarea
                        rows={2}
                        value={roomDesc}
                        onChange={(e) => setRoomDesc(e.target.value)}
                        className="w-full px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm focus:outline-none focus:border-emerald-500/60 resize-none"
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-zinc-400 mb-1.5">
                        Entry Ticket Price (CKB over Fiber)
                      </label>
                      <div className="relative">
                        <input
                          type="number"
                          step="0.1"
                          min="0.01"
                          value={ticketPriceCkb}
                          onChange={(e) => setTicketPriceCkb(e.target.value)}
                          className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm font-mono focus:outline-none focus:border-emerald-500/60"
                        />
                        <span className="absolute right-3.5 top-2.5 text-xs font-mono text-emerald-400">
                          CKB
                        </span>
                      </div>
                    </div>
                    {!isFiberReady && (
                      <div className="rounded-xl bg-amber-500/10 border border-amber-500/25 p-3 text-xs text-amber-200 flex items-center justify-between gap-2">
                        <span>
                          Connect Fiber LSP &amp; open a channel to receive ticket payments.
                        </span>
                        <button
                          onClick={() => setShowSettings(true)}
                          className="shrink-0 px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 font-medium cursor-pointer"
                        >
                          Setup
                        </button>
                      </div>
                    )}
                    {isFiberReady && !hasRecvCapacity && (
                      <div className="rounded-xl bg-sky-500/10 border border-sky-500/30 p-3 text-xs text-sky-200 flex items-center justify-between gap-2">
                        <span>
                          Receive capacity is <strong>0 CKB</strong>. Activate 20 CKB inbound liquidity before hosting.
                        </span>
                        <button
                          onClick={handleActivateInbound}
                          disabled={activatingInbound}
                          className="shrink-0 px-2.5 py-1.5 rounded-lg bg-sky-500/25 hover:bg-sky-500/35 border border-sky-400/30 text-sky-100 font-medium cursor-pointer disabled:opacity-50"
                        >
                          {activatingInbound ? 'Activating…' : '⚡ Activate 20 CKB'}
                        </button>
                      </div>
                    )}
                    <button
                      onClick={() => startRoom(true)}
                      disabled={isFiberReady && !hasRecvCapacity}
                      className={`w-full py-3 rounded-xl font-semibold text-sm flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        isFiberReady && hasRecvCapacity
                          ? 'bg-emerald-500 hover:bg-emerald-400 text-zinc-950'
                          : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700'
                      }`}
                    >
                      {isFiberReady ? (
                        <>
                          <Plus className="w-4 h-4" />
                          Launch Encrypted Paid Room
                        </>
                      ) : (
                        <>
                          <Wallet className="w-4 h-4 text-emerald-400" />
                          Setup Fiber Channel to Create Room
                        </>
                      )}
                    </button>
                  </>
                ) : (
                  <>
                    <div>
                      <label className="block text-xs text-zinc-400 mb-1.5">
                        Room ID or Invite URL
                      </label>
                      <input
                        value={joinRoomId}
                        onChange={(e) => setJoinRoomId(e.target.value)}
                        placeholder="e.g. alpha-fiber-x9k2 or https://...?room=..."
                        className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm font-mono focus:outline-none focus:border-emerald-500/60"
                      />
                    </div>
                    <button
                      onClick={() => startRoom(false)}
                      className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm flex items-center justify-center gap-2 transition cursor-pointer"
                    >
                      <Radio className="w-4 h-4" />
                      Connect via P2P
                    </button>
                  </>
                )}
              </div>

              {hostedRooms.length > 0 && (
                <div className="mt-5 pt-4 border-t border-zinc-800/80 space-y-2.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-medium text-zinc-300 flex items-center gap-1.5">
                      <RotateCcw className="w-3.5 h-3.5 text-emerald-400" />
                      My Hosted Rooms (Local Device Only)
                    </span>
                    <span className="text-zinc-500 font-mono">Zero Server Storage</span>
                  </div>
                  <div className="space-y-2">
                    {hostedRooms.map((r) => (
                      <div
                        key={r.roomId}
                        className="rounded-xl bg-zinc-950/90 border border-zinc-800 px-3 py-2.5 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-zinc-100 truncate">
                            {r.title}
                          </div>
                          <div className="text-[10px] font-mono text-zinc-500 truncate">
                            #{r.roomId} · {r.ticketPriceCkb} CKB
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            onClick={() => startRoom(true, r)}
                            className="px-2.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/35 text-emerald-300 text-[11px] font-medium transition cursor-pointer"
                          >
                            Resume Hosting
                          </button>
                          <button
                            onClick={() => destroyHostedRoomLocal(r.roomId)}
                            title="Permanently burn local roomKey"
                            className="p-1.5 rounded-lg bg-zinc-900 hover:bg-red-500/20 border border-zinc-800 hover:border-red-500/35 text-zinc-400 hover:text-red-300 transition cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {savedJoinedRooms.length > 0 && (
                <div className="mt-5 pt-4 border-t border-zinc-800/80 space-y-2.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-medium text-zinc-300 flex items-center gap-1.5">
                      <Unlock className="w-3.5 h-3.5 text-sky-400" />
                      My Joined Rooms (Paid · Local Key)
                    </span>
                    <span className="text-zinc-500 font-mono">No Re-payment</span>
                  </div>
                  <div className="space-y-2">
                    {savedJoinedRooms.map((r) => (
                      <div
                        key={r.roomId}
                        className="rounded-xl bg-zinc-950/90 border border-zinc-800 px-3 py-2.5 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-zinc-100 truncate">
                            {r.title || `Room #${r.roomId}`}
                          </div>
                          <div className="text-[10px] font-mono text-zinc-500 truncate">
                            #{r.roomId} · Unlocked
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            onClick={() => startRoom(false, undefined, r.roomId)}
                            className="px-2.5 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/35 text-sky-300 text-[11px] font-medium transition cursor-pointer"
                          >
                            Rejoin
                          </button>
                          <button
                            onClick={() => destroyGuestKeyLocal(r.roomId)}
                            title="Permanently burn local roomKey"
                            className="p-1.5 rounded-lg bg-zinc-900 hover:bg-red-500/20 border border-zinc-800 hover:border-red-500/35 text-zinc-400 hover:text-red-300 transition cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </main>
      ) : (
        /* Active Room Layout */
        <main className="flex-1 flex min-w-0 min-h-0">
          {/* Chat Column */}
          <section className="flex-1 flex flex-col min-w-0 border-r border-zinc-800/80 h-[calc(100dvh-3.5rem)]">
            {/* Room Header */}
            <div className="px-3.5 py-2.5 sm:px-5 sm:py-3.5 border-b border-zinc-800/80 flex flex-wrap items-center justify-between gap-2 sm:gap-3 bg-zinc-900/30">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
                  {unlocked ? (
                    <Unlock className="w-4 h-4 text-emerald-400 shrink-0" />
                  ) : (
                    <Lock className="w-4 h-4 text-amber-400 shrink-0" />
                  )}
                  <h2 className="font-semibold text-sm truncate">
                    {roomMeta?.title || `Room #${activeRoomId}`}
                  </h2>
                  {isHost && (
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 shrink-0">
                      HOST
                    </span>
                  )}
                </div>
                <p className="text-[11px] sm:text-xs text-zinc-500 mt-0.5 line-clamp-1 sm:line-clamp-2">
                  {roomMeta?.description || 'Connecting via zero-knowledge encrypted relay…'}
                </p>
              </div>

              <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                <div className="flex items-center gap-1.5 px-2 sm:px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-[11px] sm:text-xs text-zinc-400 whitespace-nowrap">
                  <Users className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span>{peers.length + 1} online</span>
                </div>
                <button
                  onClick={copyShareLink}
                  className="flex items-center gap-1.5 px-2 sm:px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-[11px] sm:text-xs transition cursor-pointer whitespace-nowrap"
                >
                  {copiedLink ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      <span className="text-emerald-400">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      <span>Invite</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Locked Paywall Gate OR Unlocked Chat Stream */}
            {!unlocked ? (
              <div className="flex-1 overflow-y-auto flex flex-col items-center p-3.5 sm:p-6">
                <div className="my-auto max-w-md w-full rounded-2xl border border-zinc-800 bg-zinc-900/70 p-4 sm:p-6 text-center space-y-4 sm:space-y-5">
                  <div className="w-12 h-12 mx-auto rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
                    <Lock className="w-6 h-6" />
                  </div>
                  <div>
                    <h3 className="text-lg font-semibold">
                      {roomMeta ? roomMeta.title : 'Discovering P2P Host…'}
                    </h3>
                    <p className="text-xs text-zinc-400 mt-1.5">
                      {roomMeta
                        ? roomMeta.description
                        : 'Waiting for the room host to announce metadata over WebRTC. Make sure the host tab is open.'}
                    </p>
                  </div>

                  {roomMeta && (
                    <div className="rounded-xl bg-zinc-950 border border-zinc-800 p-4 space-y-2 text-left text-xs">
                      <div className="flex justify-between items-center">
                        <span className="text-zinc-500">Host</span>
                        <span className="font-medium text-zinc-200 inline-flex items-center gap-1.5">
                          <span
                            className={`w-5 h-5 rounded-full bg-gradient-to-br border inline-flex items-center justify-center text-xs ${getAvatarBg(roomMeta.hostAvatar)}`}
                          >
                            {roomMeta.hostAvatar || '⚡'}
                          </span>
                          {roomMeta.hostName}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-zinc-500">Entry Ticket</span>
                        <span className="font-mono font-semibold text-emerald-400">
                          {roomMeta.ticketPriceCkb} CKB
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-zinc-500">Encryption</span>
                        <span className="font-mono text-zinc-300">AES-256-GCM + ECDH</span>
                      </div>
                    </div>
                  )}

                  {roomMeta && !ticketInvoice && (
                    <button
                      onClick={handleRequestTicket}
                      disabled={requestingTicket}
                      className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-sm flex items-center justify-center gap-2 transition cursor-pointer"
                    >
                      <Zap className="w-4 h-4" />
                      {requestingTicket
                        ? 'Requesting Fiber Invoice from Host…'
                        : `Request Ticket Invoice (${roomMeta.ticketPriceCkb} CKB)`}
                    </button>
                  )}

                  {ticketInvoice && (
                    <div className="space-y-3 text-left">
                      <div className="p-3 rounded-xl bg-zinc-950 border border-emerald-500/30 space-y-2.5">
                        <div className="text-[11px] text-emerald-400 font-medium flex items-center gap-1.5">
                          <Sparkles className="w-3.5 h-3.5" />
                          Fiber Invoice Ready (Scan or Pay via LSP)
                        </div>
                        <div className="flex justify-center bg-white p-2.5 rounded-xl w-fit mx-auto">
                          <QRCodeSVG value={ticketInvoice.invoiceAddress} size={148} />
                        </div>
                        <div className="font-mono text-[10px] text-zinc-400 break-all max-h-16 overflow-y-auto">
                          {ticketInvoice.invoiceAddress}
                        </div>
                      </div>
                      <button
                        onClick={handlePayTicket}
                        disabled={payingTicket}
                        className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-sm flex items-center justify-center gap-2 transition cursor-pointer"
                      >
                        <Zap className="w-4 h-4" />
                        {payingTicket
                          ? 'Paying via Fiber & Waiting for roomKey…'
                          : isFiberReady
                            ? `Pay ${ticketInvoice.ticketPriceCkb} CKB to Unlock`
                            : 'Setup Fiber Channel to Pay'}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <>
                {/* Messages */}
                <div className="flex-1 overflow-y-auto px-3 py-3.5 sm:p-5 space-y-3">
                  {messages.length === 0 && (
                    <div className="h-full flex flex-col items-center justify-center text-center text-zinc-500 text-xs space-y-2 py-12">
                      <ShieldCheck className="w-8 h-8 text-emerald-500/50" />
                      <p>Room unlocked! All messages are encrypted end-to-end with AES-256-GCM.</p>
                      <p>Share the Invite Link above in a second tab to test the Fiber ticket paywall.</p>
                    </div>
                  )}
                  {messages.map((m) => {
                    const mine = m.senderPeerId === 'me'
                    const msgAvatar = mine ? avatar : m.senderAvatar || '⚡'
                    return (
                      <div
                        key={m.id}
                        className={`flex flex-col ${mine ? 'items-end' : 'items-start'}`}
                      >
                        <div className={`flex items-center gap-1.5 mb-1 px-1 ${mine ? 'flex-row-reverse' : ''}`}>
                          <span
                            className={`w-5 h-5 rounded-full bg-gradient-to-br border inline-flex items-center justify-center text-[11px] leading-none shrink-0 ${getAvatarBg(msgAvatar)}`}
                          >
                            {msgAvatar}
                          </span>
                          <span className="text-[11px] font-medium text-zinc-400">
                            {m.senderName}
                          </span>
                          <span className="text-[10px] text-zinc-600 font-mono">
                            {new Date(m.sentAt).toLocaleTimeString()}
                          </span>
                        </div>

                        {m.kind === 'transfer' && m.transfer ? (
                          <div className="max-w-[88%] w-full sm:w-72 rounded-2xl border border-emerald-500/40 bg-gradient-to-br from-emerald-500/20 via-emerald-950/60 to-zinc-900 p-3.5 shadow-lg space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
                                <Zap className="w-3.5 h-3.5 text-amber-300" />
                                Fiber Transfer
                              </span>
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-200">
                                SETTLED
                              </span>
                            </div>
                            <div className="text-sm text-zinc-100">
                              <span className="font-semibold text-emerald-300">
                                @{m.transfer.toName}
                              </span>{' '}
                              received{' '}
                              <span className="font-mono font-bold text-amber-300">
                                {m.transfer.amountCkb} CKB
                              </span>
                            </div>
                            <div className="text-[10px] font-mono text-zinc-400 truncate">
                              tx: {m.transfer.paymentHash.slice(0, 22)}…
                            </div>
                          </div>
                        ) : m.kind === 'redpacket' && m.redPacket ? (
                          (() => {
                            const rp = m.redPacket
                            const claimedCount = rp.claims.length
                            const isEmpty = claimedCount >= rp.count
                            const myClaim = rp.claims.find(
                              (c) => c.claimerName === (activeSession?.displayName || displayName),
                            )
                            const isMyPacket = rp.senderPeerId === 'me'
                            const senderOnline = isMyPacket || peers.includes(rp.senderPeerId)
                            const isExpiredOffline = !isMyPacket && !myClaim && !isEmpty && !senderOnline
                            return (
                              <div
                                className={`max-w-[88%] w-full sm:w-76 rounded-2xl border p-3.5 sm:p-4 shadow-xl space-y-3 text-white transition ${
                                  isExpiredOffline
                                    ? 'border-zinc-700/80 bg-gradient-to-br from-zinc-800/90 via-zinc-900 to-zinc-900 opacity-85'
                                    : 'border-amber-400/40 bg-gradient-to-br from-red-600/85 via-red-700/85 to-amber-700/75'
                                }`}
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div className="flex items-center gap-2.5 min-w-0">
                                    <div className="w-10 h-10 rounded-xl bg-amber-400/25 border border-amber-300/50 flex items-center justify-center text-xl shrink-0">
                                      🧧
                                    </div>
                                    <div className="min-w-0">
                                      <div className="text-sm font-semibold leading-snug truncate">
                                        {rp.greeting}
                                      </div>
                                      <div className="text-[11px] text-amber-200/90 font-mono">
                                        {rp.totalCkb} CKB · {claimedCount}/{rp.count} claimed
                                      </div>
                                    </div>
                                  </div>
                                </div>

                                {!isMyPacket && !myClaim && !isEmpty && senderOnline && (
                                  <button
                                    onClick={() => handleClaimRedPacket(rp.packetId, rp.senderPeerId)}
                                    disabled={claimingPacketId === rp.packetId}
                                    className="w-full py-2 rounded-xl bg-amber-400 hover:bg-amber-300 disabled:opacity-60 text-red-950 font-bold text-xs flex items-center justify-center gap-1.5 shadow transition cursor-pointer"
                                  >
                                    <Zap className="w-3.5 h-3.5" />
                                    {claimingPacketId === rp.packetId
                                      ? 'Grabbing via Fiber…'
                                      : 'Grab Red Packet ⚡'}
                                  </button>
                                )}

                                {isExpiredOffline && (
                                  <div className="text-[11px] text-zinc-300 text-center bg-black/35 border border-zinc-700/70 rounded-lg px-2.5 py-1.5">
                                    Sender offline · Red packet ended (non-custodial)
                                  </div>
                                )}

                                {myClaim && (
                                  <div className="rounded-lg bg-black/25 border border-amber-300/30 px-2.5 py-1.5 text-[11px] text-amber-200 font-medium text-center">
                                    🎉 You grabbed {myClaim.amountCkb} CKB via Fiber!
                                  </div>
                                )}

                                {isMyPacket && !isEmpty && (
                                  <div className="text-[11px] text-amber-100/80 text-center bg-black/20 rounded-lg py-1">
                                    Waiting for members to grab ({rp.count - claimedCount} left)
                                  </div>
                                )}

                                {isEmpty && !myClaim && (
                                  <div className="text-[11px] text-amber-100/80 text-center bg-black/25 rounded-lg py-1">
                                    All {rp.count} shares claimed
                                  </div>
                                )}

                                {rp.claims.length > 0 && (
                                  <div className="pt-2 border-t border-white/15 space-y-1">
                                    {rp.claims.map((c) => (
                                      <div
                                        key={c.paymentHash}
                                        className="flex items-center justify-between text-[11px] text-amber-100/90"
                                      >
                                        <span className="truncate">{c.claimerName}</span>
                                        <span className="font-mono font-semibold text-amber-200">
                                          +{c.amountCkb} CKB ⚡
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )
                          })()
                        ) : (
                          <div
                            className={`max-w-[88%] sm:max-w-[80%] rounded-2xl px-3.5 py-2 sm:px-4 sm:py-2.5 text-sm leading-relaxed ${
                              mine
                                ? 'bg-emerald-500/20 border border-emerald-500/30 text-zinc-100 rounded-tr-sm'
                                : 'bg-zinc-900 border border-zinc-800 text-zinc-100 rounded-tl-sm'
                            }`}
                          >
                            <div
                              className={
                                isEmojiOnly(m.text)
                                  ? 'text-2xl leading-snug tracking-wide'
                                  : 'whitespace-pre-wrap break-words'
                              }
                            >
                              {m.text}
                            </div>
                            <div className="mt-1.5 flex items-center justify-between gap-3">
                              {m.tipCount > 0 ? (
                                <span className="inline-flex items-center gap-1 text-[10px] font-mono text-amber-300 bg-amber-500/10 border border-amber-500/25 px-1.5 py-0.5 rounded-full">
                                  <Zap className="w-2.5 h-2.5" />
                                  {m.tipTotalCkb} CKB ({m.tipCount})
                                </span>
                              ) : (
                                <span />
                              )}
                              {!mine &&
                                m.senderPeerId !== 'peer' &&
                                canSendCkb &&
                                members.some((mem) => mem.peerId === m.senderPeerId && mem.canReceive) && (
                                <button
                                  onClick={() => handleTip(m)}
                                  disabled={tippingMsgId === m.id}
                                  className="inline-flex items-center gap-1 text-[10px] font-mono text-zinc-400 hover:text-amber-300 hover:bg-amber-500/10 px-1.5 py-0.5 rounded transition cursor-pointer disabled:opacity-40"
                                  title="Instant 0.1 CKB micro-tip over Fiber Network"
                                >
                                  <Zap className="w-2.5 h-2.5" />
                                  {tippingMsgId === m.id ? 'Tipping…' : 'Tip 0.1 CKB'}
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}
                  <div ref={messagesEndRef} />
                </div>

                {/* Composer with Emoji Picker */}
                <div className="relative border-t border-zinc-800/80 bg-zinc-950">
                  {showEmojiPicker && (
                    <div className="absolute bottom-full left-2 right-2 sm:left-4 sm:right-auto sm:w-72 mb-2 rounded-2xl border border-zinc-800 bg-zinc-900/95 backdrop-blur shadow-2xl p-3 space-y-2.5 z-30">
                      <div className="flex items-center justify-between text-[11px] text-zinc-400">
                        <span className="font-medium">Quick Emojis</span>
                        <button
                          type="button"
                          onClick={() => setShowEmojiPicker(false)}
                          className="text-zinc-500 hover:text-zinc-200 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      {EMOJI_GROUPS.map((group) => (
                        <div key={group.label} className="space-y-1">
                          <div className="text-[10px] font-mono uppercase text-zinc-500">
                            {group.label}
                          </div>
                          <div className="grid grid-cols-6 gap-1">
                            {group.emojis.map((emoji) => (
                              <button
                                key={emoji}
                                type="button"
                                onClick={() => handleInsertEmoji(emoji)}
                                className="h-8 rounded-lg hover:bg-zinc-800 flex items-center justify-center text-lg transition cursor-pointer"
                              >
                                {emoji}
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  {showTransferPopover && (
                    <form
                      onSubmit={handleDirectTransfer}
                      className="absolute bottom-full left-2 right-2 sm:left-4 sm:right-auto sm:w-72 mb-2 rounded-2xl border border-emerald-500/35 bg-zinc-900/95 backdrop-blur shadow-2xl p-3.5 space-y-3 z-30"
                    >
                      <div className="flex items-center justify-between text-xs font-semibold text-emerald-300">
                        <span className="flex items-center gap-1.5">
                          <ArrowRightLeft className="w-3.5 h-3.5" />
                          Send CKB to Member
                        </span>
                        <button
                          type="button"
                          onClick={() => setShowTransferPopover(false)}
                          className="text-zinc-500 hover:text-zinc-200 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      {!canSendCkb ? (
                        <div className="space-y-2.5">
                          <div className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-lg p-2.5">
                            Your Fiber channel balance is <strong>0 CKB</strong>. Open a Fiber channel first to send CKB.
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setShowTransferPopover(false)
                              setShowSettings(true)
                            }}
                            className="w-full py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs cursor-pointer"
                          >
                            Open Fiber Channel
                          </button>
                        </div>
                      ) : receivableMembers.length === 0 ? (
                        <div className="text-[11px] text-zinc-400">
                          No online members currently have an active Fiber channel with receive capacity.
                        </div>
                      ) : (
                        <>
                          <div>
                            <label className="block text-[10px] text-zinc-400 mb-1">
                              Recipient (@member)
                            </label>
                            <select
                              value={
                                receivableMembers.some((m) => m.peerId === transferTargetPeerId)
                                  ? transferTargetPeerId
                                  : receivableMembers[0]?.peerId || ''
                              }
                              onChange={(e) => setTransferTargetPeerId(e.target.value)}
                              className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
                            >
                              {receivableMembers.map((mem) => (
                                <option key={mem.peerId} value={mem.peerId}>
                                  {mem.avatar ? `${mem.avatar} ` : ''}@{mem.displayName} {mem.isHost ? '(Host)' : ''}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="block text-[10px] text-zinc-400 mb-1">
                              Amount (CKB)
                            </label>
                            <input
                              type="number"
                              step="0.1"
                              min="0.1"
                              value={transferAmountCkb}
                              onChange={(e) => setTransferAmountCkb(e.target.value)}
                              className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-xs font-mono text-zinc-100"
                            />
                          </div>
                          <button
                            type="submit"
                            disabled={sendingTransfer}
                            className="w-full py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Zap className="w-3.5 h-3.5" />
                            {sendingTransfer
                              ? 'Settling via Fiber…'
                              : `Send ${transferAmountCkb || 0} CKB`}
                          </button>
                        </>
                      )}
                    </form>
                  )}

                  {showRedPacketPopover && (
                    <form
                      onSubmit={handleSendRedPacket}
                      className="absolute bottom-full left-2 right-2 sm:left-4 sm:right-auto sm:w-76 mb-2 rounded-2xl border border-amber-500/40 bg-zinc-900/95 backdrop-blur shadow-2xl p-3.5 space-y-3 z-30"
                    >
                      <div className="flex items-center justify-between text-xs font-semibold text-amber-300">
                        <span className="flex items-center gap-1.5">
                          <Gift className="w-3.5 h-3.5 text-red-400" />
                          Drop Fiber Red Packet 🧧
                        </span>
                        <button
                          type="button"
                          onClick={() => setShowRedPacketPopover(false)}
                          className="text-zinc-500 hover:text-zinc-200 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      {!canSendCkb ? (
                        <div className="space-y-2.5">
                          <div className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/25 rounded-lg p-2.5">
                            Your Fiber channel balance is <strong>0 CKB</strong>. Open a Fiber channel first to drop a Red Packet.
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setShowRedPacketPopover(false)
                              setShowSettings(true)
                            }}
                            className="w-full py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs cursor-pointer"
                          >
                            Open Fiber Channel
                          </button>
                        </div>
                      ) : (
                        <>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-[10px] text-zinc-400 mb-1">
                            Total CKB
                          </label>
                          <input
                            type="number"
                            step="0.1"
                            min="0.1"
                            value={rpTotalCkb}
                            onChange={(e) => setRpTotalCkb(e.target.value)}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-xs font-mono text-zinc-100"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] text-zinc-400 mb-1">
                            Shares (份数)
                          </label>
                          <input
                            type="number"
                            min="1"
                            max="20"
                            value={rpCount}
                            onChange={(e) => setRpCount(e.target.value)}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-xs font-mono text-zinc-100"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-[10px] text-zinc-400 mb-1">
                          Greeting
                        </label>
                        <input
                          value={rpGreeting}
                          onChange={(e) => setRpGreeting(e.target.value)}
                          placeholder="CKB Fiber to the moon! 🚀"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-100"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={sendingRedPacket}
                        className="w-full py-2 rounded-xl bg-gradient-to-r from-red-500 to-amber-500 hover:from-red-400 hover:to-amber-400 disabled:opacity-50 text-white font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        🧧 {sendingRedPacket ? 'Dropping…' : `Drop ${rpTotalCkb || 0} CKB Red Packet`}
                      </button>
                        </>
                      )}
                    </form>
                  )}

                  <form
                    onSubmit={handleSend}
                    className="px-2.5 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] sm:p-4 flex items-center gap-1.5 sm:gap-2"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setShowEmojiPicker((v) => !v)
                        setShowTransferPopover(false)
                        setShowRedPacketPopover(false)
                      }}
                      title="Insert emoji"
                      className={`p-2 sm:p-2.5 shrink-0 rounded-xl border transition cursor-pointer ${
                        showEmojiPicker
                          ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                          : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      <Smile className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowTransferPopover((v) => !v)
                        setShowEmojiPicker(false)
                        setShowRedPacketPopover(false)
                      }}
                      title="Send CKB directly to a member (@mention)"
                      className={`p-2 sm:p-2.5 shrink-0 rounded-xl border transition cursor-pointer ${
                        showTransferPopover
                          ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                          : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-400 hover:text-emerald-300'
                      }`}
                    >
                      <ArrowRightLeft className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowRedPacketPopover((v) => !v)
                        setShowEmojiPicker(false)
                        setShowTransferPopover(false)
                      }}
                      title="Drop a Fiber Red Packet in this room"
                      className={`p-2 sm:p-2.5 shrink-0 rounded-xl border transition cursor-pointer ${
                        showRedPacketPopover
                          ? 'bg-red-500/20 border-amber-400/50 text-amber-300'
                          : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-400 hover:text-amber-300'
                      }`}
                    >
                      <Gift className="w-4 h-4" />
                    </button>
                    <input
                      ref={composerInputRef}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      placeholder="Encrypted message…"
                      className="flex-1 min-w-0 px-3 sm:px-4 py-2 sm:py-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-sm focus:outline-none focus:border-emerald-500/60"
                    />
                    <button
                      type="submit"
                      disabled={!draft.trim()}
                      className="px-3 sm:px-4 py-2 sm:py-2.5 shrink-0 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-zinc-950 font-semibold text-sm flex items-center gap-1.5 transition cursor-pointer"
                    >
                      <Send className="w-4 h-4" />
                      <span className="hidden sm:inline">Send</span>
                    </button>
                  </form>
                </div>
              </>
            )}
          </section>

          {/* Right Sidebar: Live Privacy & Fiber Payment Audit */}
          <aside className="hidden xl:flex xl:w-80 shrink-0 bg-zinc-900/20 flex-col h-[calc(100vh-3.5rem)]">
            <div className="px-4 py-3.5 border-b border-zinc-800/80 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                Live Privacy &amp; Fiber Audit
              </div>
              <span className="text-[10px] font-mono text-emerald-400">
                LIVE LSP
              </span>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
              {auditLogs.map((log) => (
                <div
                  key={log.id}
                  className="rounded-xl border border-zinc-800/80 bg-zinc-950/80 p-3 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between">
                    <span
                      className={`text-[10px] font-mono uppercase px-1.5 py-0.5 rounded ${
                        log.kind === 'fiber'
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : log.kind === 'crypto'
                            ? 'bg-violet-500/15 text-violet-300'
                            : 'bg-sky-500/15 text-sky-300'
                      }`}
                    >
                      {log.kind}
                    </span>
                    <span className="text-[10px] font-mono text-zinc-600">
                      {new Date(log.time).toLocaleTimeString()}
                    </span>
                  </div>
                  <div className="text-zinc-200">{log.summary}</div>
                  {log.detail && (
                    <div className="font-mono text-[10px] text-zinc-500 break-all">
                      {log.detail}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </aside>
        </main>
      )}
      </div>

      {/* Edit Profile Modal */}
      {showProfileModal && (
        <div
          onClick={() => setShowProfileModal(false)}
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-zinc-800 bg-zinc-900 p-4 sm:p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-sm flex items-center gap-2">
                <span
                  className={`w-6 h-6 rounded-full bg-gradient-to-br border inline-flex items-center justify-center text-sm ${getAvatarBg(profileDraftAvatar)}`}
                >
                  {profileDraftAvatar}
                </span>
                Edit Profile
              </h3>
              <button
                type="button"
                onClick={() => setShowProfileModal(false)}
                className="text-xs text-zinc-400 hover:text-white cursor-pointer"
              >
                Close
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs text-zinc-400">Display Name</label>
                  <button
                    type="button"
                    onClick={() => handleRandomizeProfile(true)}
                    className="inline-flex items-center gap-1 text-[11px] text-emerald-400 hover:text-emerald-300 cursor-pointer"
                  >
                    <Shuffle className="w-3 h-3" />
                    Randomize
                  </button>
                </div>
                <input
                  value={profileDraftName}
                  onChange={(e) => setProfileDraftName(e.target.value)}
                  maxLength={24}
                  placeholder="Enter display name…"
                  className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm focus:outline-none focus:border-emerald-500/60"
                />
              </div>

              <div>
                <label className="block text-xs text-zinc-400 mb-1.5">Choose Avatar</label>
                <div className="grid grid-cols-8 gap-1.5">
                  {AVATAR_PRESETS.map((preset) => (
                    <button
                      key={preset.emoji}
                      type="button"
                      onClick={() => setProfileDraftAvatar(preset.emoji)}
                      className={`h-9 rounded-lg bg-gradient-to-br border flex items-center justify-center text-lg transition cursor-pointer ${preset.bg} ${
                        profileDraftAvatar === preset.emoji
                          ? 'ring-2 ring-emerald-400 scale-105'
                          : 'opacity-80 hover:opacity-100'
                      }`}
                    >
                      {preset.emoji}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                applyProfile(profileDraftName, profileDraftAvatar)
                setShowProfileModal(false)
              }}
              className="w-full py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs cursor-pointer transition"
            >
              Save Profile
            </button>
          </div>
        </div>
      )}

      {/* Fiber LSP Settings Modal */}
      {showSettings && (
        <div
          onClick={() => setShowSettings(false)}
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-2xl border border-zinc-800 bg-zinc-900 p-4 sm:p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-sm flex items-center gap-2">
                <Wallet className="w-4 h-4 text-emerald-400" />
                Fiber Hosted LSP Settings
              </h3>
              <button
                onClick={() => setShowSettings(false)}
                className="text-xs text-zinc-400 hover:text-white cursor-pointer"
              >
                Close
              </button>
            </div>

            <div className="space-y-3">
              {lspPublicStatus?.online && (
                <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/25 p-3 text-xs space-y-1.5">
                  <div className="flex items-center justify-between text-emerald-300 font-medium">
                    <span>{lspPublicStatus.node_name || 'Fiber LSP'} ({lspPublicStatus.version})</span>
                    <span className="font-mono text-[10px]">
                      {lspPublicStatus.peers_count} peers · {lspPublicStatus.registered_tenants} tenants
                    </span>
                  </div>
                  <div className="font-mono text-[10px] text-zinc-400 truncate">
                    Node: {lspPublicStatus.public_node_id}
                  </div>
                  <div className="pt-1.5 border-t border-emerald-500/20 flex flex-wrap items-center justify-between gap-1.5 font-mono text-[11px]">
                    <span className="text-zinc-300">
                      Channels: <strong className="text-emerald-300">{nodeStatus.channelCount}</strong>
                    </span>
                    <span className="text-emerald-400">
                      Send: {formatCkb(nodeStatus.localBalanceShannons)}
                    </span>
                    <span className="text-sky-400">
                      Recv: {formatCkb(nodeStatus.remoteBalanceShannons)}
                    </span>
                  </div>
                  {signerError && nodeStatus.channelCount > 0 && (
                    <div className="mt-1.5 rounded-lg bg-amber-500/15 border border-amber-500/30 px-2.5 py-1.5 text-[10px] font-mono text-amber-300 break-all">
                      Signer: {signerError}
                    </div>
                  )}
                  {closeNotice && (
                    <div className="mt-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/35 px-2.5 py-1.5 text-[11px] text-emerald-200">
                      {closeNotice}
                    </div>
                  )}
                  {nodeStatus.channelCount > 0 && nodeStatus.remoteBalanceShannons === 0n && (
                    <button
                      onClick={handleActivateInbound}
                      disabled={activatingInbound}
                      className="w-full mt-1.5 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 text-[11px] font-medium transition cursor-pointer disabled:opacity-50"
                    >
                      {activatingInbound
                        ? 'Activating 20 CKB Receive Capacity (Signing)…'
                        : '⚡ Activate 20 CKB Receive Capacity (Required for Hosts)'}
                    </button>
                  )}
                  {nodeStatus.channelCount > 0 && (
                    <button
                      onClick={handleCloseChannels}
                      disabled={closingChannels}
                      className="w-full mt-1.5 py-1.5 rounded-lg bg-zinc-900/90 hover:bg-red-950/60 border border-zinc-700 hover:border-red-500/40 text-zinc-300 hover:text-red-200 text-[11px] font-medium transition cursor-pointer disabled:opacity-50"
                    >
                      {closingChannels
                        ? 'Signing Cooperative Close & Withdrawing…'
                        : 'Close Channel & Withdraw CKB to L1 Wallet'}
                    </button>
                  )}
                </div>
              )}

              <div>
                <label className="block text-xs text-zinc-400 mb-1">
                  Fiber LSP RPC URL
                </label>
                <input
                  value={fiberConfig.rpcUrl}
                  onChange={(e) =>
                    setFiberConfig((c) => ({ ...c, rpcUrl: e.target.value }))
                  }
                  placeholder="https://fiber-lsp.nervos.eu.cc"
                  className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs font-mono"
                />
              </div>

              <button
                onClick={handleRegisterTenant}
                disabled={registeringTenant}
                className="w-full py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-emerald-500/30 text-emerald-300 text-xs font-medium flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-50"
              >
                <KeyRound className="w-3.5 h-3.5" />
                {registeringTenant
                  ? 'Signing RootSigner Proof & Registering…'
                  : tenantId
                    ? `Refresh Tenant Token (${tenantId.slice(0, 10)}…)`
                    : '1. Register Non-Custodial Tenant'}
              </button>

              {/* Step 2: Deposit CKB via JoyID / MetaMask (CCC) to open private Fiber channel */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-zinc-200 flex items-center gap-1.5">
                    <ArrowDownToLine className="w-3.5 h-3.5 text-emerald-400" />
                    2. Deposit CKB to Fiber Channel
                  </span>
                  <a
                    href="https://faucet.nervos.org/"
                    target="_blank"
                    rel="noreferrer"
                    className="text-[10px] text-emerald-400 hover:underline flex items-center gap-0.5"
                  >
                    Faucet <ExternalLink className="w-2.5 h-2.5" />
                  </a>
                </div>

                {cccSigner ? (
                  <div className="text-[11px] bg-zinc-900 rounded-lg p-2 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-zinc-400 font-mono truncate max-w-[190px]">
                        {ckbAddress || 'Connected'}
                      </span>
                      <button
                        onClick={() => disconnectWallet()}
                        className="text-zinc-500 hover:text-red-400 cursor-pointer"
                      >
                        Disconnect
                      </button>
                    </div>
                    <div className="text-emerald-400 font-mono">
                      L1 Balance: {ckbBalance ? `${Number(ckbBalance).toFixed(2)} CKB` : '…'}
                    </div>
                  </div>
                ) : (
                  <button
                    onClick={() => openWalletModal()}
                    className="w-full py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-zinc-200 cursor-pointer"
                  >
                    Connect CKB Wallet (JoyID / MetaMask)
                  </button>
                )}

                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min="100"
                    step="50"
                    value={depositAmountCkb}
                    onChange={(e) => setDepositAmountCkb(e.target.value)}
                    className="w-24 sm:w-28 px-2.5 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-xs font-mono"
                  />
                  <button
                    onClick={handleDepositAndOpenChannel}
                    disabled={depositing || confirmingChannel}
                    className="flex-1 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-xs transition cursor-pointer"
                  >
                    {depositing
                      ? 'Opening Channel…'
                      : confirmingChannel
                        ? 'Confirming on CKB…'
                        : cccSigner
                          ? `Deposit ${depositAmountCkb} CKB`
                          : 'Connect & Deposit'}
                  </button>
                </div>

                {depositProgress && (
                  <div className="text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 rounded-lg p-2 space-y-0.5">
                    <div>{depositProgress.message}</div>
                    {depositProgress.txHash && (
                      <div className="font-mono text-[10px] text-zinc-400 break-all">
                        Tx: {depositProgress.txHash}
                      </div>
                    )}
                  </div>
                )}

                {errorBanner && (
                  <div className="text-[11px] text-red-300 bg-red-950/60 border border-red-800/60 rounded-lg p-2 break-all">
                    {errorBanner}
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs text-zinc-400 mb-1">
                  Tenant Biscuit Token (30-day)
                </label>
                <input
                  value={fiberConfig.biscuitToken || ''}
                  onChange={(e) =>
                    setFiberConfig((c) => ({ ...c, biscuitToken: e.target.value }))
                  }
                  placeholder="Click button above or paste Biscuit token"
                  className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs font-mono"
                />
              </div>
              {nodeStatus.error && (
                <p className="text-xs text-amber-400 break-all">{nodeStatus.error}</p>
              )}
            </div>

            <button
              onClick={() => {
                fiberClient.getStatus().then(setNodeStatus)
                setShowSettings(false)
              }}
              className="w-full py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs cursor-pointer"
            >
              Save &amp; Test Connection
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
