/**
 * Browser-native Web Crypto utilities for fiberRoom:
 * 1. AES-GCM-256 symmetric encryption for all room chat messages.
 * 2. ECDH (P-256) key agreement so the room host can encrypt `roomKey`
 *    specifically for a guest who has paid the Fiber ticket invoice.
 */

export interface EncryptedPayload {
  iv: string // base64
  ciphertext: string // base64
}

export interface EphemeralKeyPair {
  publicKeyJwk: JsonWebKey
  privateKey: CryptoKey
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export function randomHex(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength))
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export async function sha256Hex(hexInput: string): Promise<string> {
  const clean = hexInput.startsWith('0x') ? hexInput.slice(2) : hexInput
  const bytes = new Uint8Array(clean.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return (
    '0x' +
    Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  )
}

/** Generate a fresh 256-bit AES-GCM room key (kept in memory only). */
export async function generateRoomKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  )
}

export async function exportRoomKeyBase64(key: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', key)
  return bytesToBase64(new Uint8Array(raw))
}

export async function importRoomKeyBase64(base64: string): Promise<CryptoKey> {
  const raw = base64ToBytes(base64)
  return crypto.subtle.importKey(
    'raw',
    raw.buffer as ArrayBuffer,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  )
}

export async function encryptWithRoomKey(
  roomKey: CryptoKey,
  plaintext: string,
): Promise<EncryptedPayload> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encoded = new TextEncoder().encode(plaintext)
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    roomKey,
    encoded,
  )
  return {
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuffer)),
  }
}

export async function decryptWithRoomKey(
  roomKey: CryptoKey,
  payload: EncryptedPayload,
): Promise<string> {
  const iv = base64ToBytes(payload.iv)
  const ciphertext = base64ToBytes(payload.ciphertext)
  const plainBuffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    roomKey,
    ciphertext.buffer as ArrayBuffer,
  )
  return new TextDecoder().decode(plainBuffer)
}

/** Generate an ephemeral ECDH P-256 keypair for encrypted roomKey delivery. */
export async function generateEphemeralKeyPair(): Promise<EphemeralKeyPair> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey'],
  )
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  return { publicKeyJwk, privateKey: pair.privateKey }
}

async function deriveSharedAesKey(
  myPrivateKey: CryptoKey,
  peerPublicKeyJwk: JsonWebKey,
): Promise<CryptoKey> {
  const peerPub = await crypto.subtle.importKey(
    'jwk',
    peerPublicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  )
  return crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerPub },
    myPrivateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** Host seals `roomKey` so ONLY the paying guest can decrypt it. */
export async function sealRoomKeyForPeer(
  roomKey: CryptoKey,
  hostPrivateKey: CryptoKey,
  guestPublicKeyJwk: JsonWebKey,
): Promise<EncryptedPayload> {
  const sharedKey = await deriveSharedAesKey(hostPrivateKey, guestPublicKeyJwk)
  const roomKeyBase64 = await exportRoomKeyBase64(roomKey)
  return encryptWithRoomKey(sharedKey, roomKeyBase64)
}

/** Paying guest unseals `roomKey` received from the host. */
export async function unsealRoomKeyFromPeer(
  sealed: EncryptedPayload,
  guestPrivateKey: CryptoKey,
  hostPublicKeyJwk: JsonWebKey,
): Promise<CryptoKey> {
  const sharedKey = await deriveSharedAesKey(guestPrivateKey, hostPublicKeyJwk)
  const roomKeyBase64 = await decryptWithRoomKey(sharedKey, sealed)
  return importRoomKeyBase64(roomKeyBase64)
}
