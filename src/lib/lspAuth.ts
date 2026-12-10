/**
 * Pure-browser non-custodial Fiber Hosted LSP tenant registration.
 *
 * Implements the exact canonical payload & ECDSA signing specification from
 * nervosnetwork/fiber `crates/fiber-types/src/hosted_lsp.rs`:
 *   canonical_bytes =
 *     "fiber-hosted-lsp-tenant-registry/v2"
 *     || lsp_node_id (33 bytes)
 *     || root_signer_pubkey (33 bytes)
 *     || request_id (32 bytes)
 *     || signed_at (u64 big-endian, 8 bytes)
 *   digest = CKB blake2b-256(canonical_bytes, personalization = "ckb-default-hash")
 *   signature = secp256k1 compact ECDSA over digest
 */

import { secp256k1 } from '@noble/curves/secp256k1.js'
import { blake2b } from '@noble/hashes/blake2.js'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'

const PROTOCOL_DOMAIN = 'fiber-hosted-lsp-tenant-registry/v2'
const CKB_PERSONALIZATION = utf8ToBytes('ckb-default-hash')
const STORAGE_KEY_PRIV = 'fiberroom_root_signer_privkey'

export interface LspPublicStatus {
  online: boolean
  node_name?: string
  version?: string
  public_node_id?: string
  addresses?: string[]
  peers_count?: number
  synced_to_graph?: boolean
  registered_tenants?: number
  active_tenants?: number
  error?: string
}

export interface RegisteredTenantResult {
  tenant_id: string
  token: string
  expires_at: string
  root_signer_pubkey: string
}

function getOrCreateRootPrivateKey(): Uint8Array {
  const existing = localStorage.getItem(STORAGE_KEY_PRIV)
  if (existing && /^[0-9a-fA-F]{64}$/.test(existing)) {
    return hexToBytes(existing)
  }
  const priv = secp256k1.utils.randomSecretKey()
  localStorage.setItem(STORAGE_KEY_PRIV, bytesToHex(priv))
  return priv
}

export function getLocalRootPubkeyHex(): string {
  const priv = getOrCreateRootPrivateKey()
  return bytesToHex(secp256k1.getPublicKey(priv, true))
}

export async function fetchLspPublicStatus(lspBaseUrl: string): Promise<LspPublicStatus> {
  const base = lspBaseUrl.replace(/\/+$/, '')
  const res = await fetch(`${base}/lsp/status`)
  if (!res.ok) {
    throw new Error(`LSP status HTTP ${res.status}`)
  }
  return res.json()
}

export async function registerHostedTenantWithPrivKey(
  lspBaseUrl: string,
  privKeyHex: string,
  lspNodeIdHex?: string,
): Promise<RegisteredTenantResult> {
  const base = lspBaseUrl.replace(/\/+$/, '')
  let publicNodeId = lspNodeIdHex
  if (!publicNodeId) {
    const status = await fetchLspPublicStatus(base)
    if (!status.online || !status.public_node_id) {
      throw new Error(status.error || 'LSP node is offline or missing public_node_id')
    }
    publicNodeId = status.public_node_id
  }

  const privKey = hexToBytes(privKeyHex.replace(/^0x/, ''))
  const rootPubBytes = secp256k1.getPublicKey(privKey, true)
  const lspNodeBytes = hexToBytes(publicNodeId.replace(/^0x/, ''))
  const requestIdBytes = crypto.getRandomValues(new Uint8Array(32))
  const signedAtMs = BigInt(Date.now())

  const signedAtBytes = new Uint8Array(8)
  new DataView(signedAtBytes.buffer).setBigUint64(0, signedAtMs, false)

  const domainBytes = utf8ToBytes(PROTOCOL_DOMAIN)
  const canonical = new Uint8Array(
    domainBytes.length + lspNodeBytes.length + rootPubBytes.length + requestIdBytes.length + 8,
  )
  let offset = 0
  canonical.set(domainBytes, offset); offset += domainBytes.length
  canonical.set(lspNodeBytes, offset); offset += lspNodeBytes.length
  canonical.set(rootPubBytes, offset); offset += rootPubBytes.length
  canonical.set(requestIdBytes, offset); offset += requestIdBytes.length
  canonical.set(signedAtBytes, offset)

  const digest = blake2b(canonical, { dkLen: 32, personalization: CKB_PERSONALIZATION })
  const sigBytes = secp256k1.sign(digest, privKey, { prehash: false, lowS: true })
  const sigHex = '0x' + bytesToHex(sigBytes)

  const res = await fetch(`${base}/lsp/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      root_signer_pubkey: bytesToHex(rootPubBytes),
      request_id: '0x' + bytesToHex(requestIdBytes),
      signed_at: '0x' + signedAtMs.toString(16),
      signature: sigHex,
    }),
  })

  const data = await res.json()
  if (!res.ok || data.error) {
    throw new Error(
      typeof data.error === 'string'
        ? data.error
        : data.error?.message || `Registration failed (HTTP ${res.status})`,
    )
  }

  return {
    tenant_id: data.tenant?.tenant_id || data.tenant_id,
    token: data.access_token || data.token,
    expires_at: data.expires_at_ms || data.expires_at || '',
    root_signer_pubkey: bytesToHex(rootPubBytes),
  }
}

export async function registerHostedTenant(
  lspBaseUrl: string,
  lspNodeIdHex?: string,
): Promise<RegisteredTenantResult> {
  const privKey = getOrCreateRootPrivateKey()
  return registerHostedTenantWithPrivKey(lspBaseUrl, bytesToHex(privKey), lspNodeIdHex)
}
