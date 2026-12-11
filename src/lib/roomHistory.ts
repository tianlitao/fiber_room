import type { DecryptedChatMessage } from './p2pRoom'

const HISTORY_PREFIX = 'fiberroom_msgs_v1_'
const MAX_SAVED_MESSAGES = 200

export function loadRoomMessages(roomId: string): DecryptedChatMessage[] {
  try {
    const raw = localStorage.getItem(`${HISTORY_PREFIX}${roomId}`)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as DecryptedChatMessage[]) : []
  } catch {
    return []
  }
}

export function saveRoomMessages(roomId: string, messages: DecryptedChatMessage[]): void {
  try {
    const trimmed =
      messages.length > MAX_SAVED_MESSAGES
        ? messages.slice(messages.length - MAX_SAVED_MESSAGES)
        : messages
    localStorage.setItem(`${HISTORY_PREFIX}${roomId}`, JSON.stringify(trimmed))
  } catch {
    // Ignore storage quota errors
  }
}

export function clearRoomMessages(roomId: string): void {
  try {
    localStorage.removeItem(`${HISTORY_PREFIX}${roomId}`)
  } catch {
    // ignore
  }
}
