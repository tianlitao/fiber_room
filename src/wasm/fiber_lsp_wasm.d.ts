/* tslint:disable */
/* eslint-disable */
export class WasmLspSigner {
  private constructor();
  free(): void;
  /**
   * Create a fresh non-custodial RootSigner + HostedSession, or reopen from persisted state.
   */
  static create_or_open(root_key_hex?: string | null, store_json?: string | null, session_json?: string | null): Promise<WasmLspSigner>;
  /**
   * Authorize an inbound invoice on a bound channel (keeps resolution Pending until RemoveTlc).
   */
  authorize_inbound(channel_id_hex: string, payment_hash_hex: string, preimage_hex: string, amount_shannons: string, now_ms: number): Promise<void>;
  /**
   * Authorize an outbound payment on a bound channel before calling `send_payment`.
   */
  authorize_outbound(channel_id_hex: string, payment_hash_hex: string, amount_shannons: string, now_ms: number): Promise<void>;
  /**
   * Verify and bind an `open_channel_with_external_funding` response into `HostedSessionState`.
   */
  bind_opened_channel(request_json: string, result_json: string, funding_lock_code_hash_hex: string, commitment_lock_code_hash_hex: string): Promise<string>;
  /**
   * Authorize TLC removal as Fulfill once a matching preimage is known.
   */
  authorize_fulfillment(channel_id_hex: string, payment_hash_hex: string, preimage_hex: string): Promise<void>;
  /**
   * Process a `get_channel_signing_status` or `channel_signing` WS notification and return
   * either `{"action":"idle"}` or `{"action":"submit","params":...}`.
   */
  handle_channel_status(channel_id_hex: string, status_json: string, now_ms: number): Promise<string>;
  /**
   * Authorize TLC removal as Cancel when a payment fails or is cancelled.
   */
  authorize_cancellation(channel_id_hex: string, payment_hash_hex: string): Promise<void>;
  abandon_pending_channel(): Promise<void>;
  /**
   * Allocate pending channel V2 signing material for `open_channel_with_external_funding`.
   */
  allocate_pending_channel(): Promise<string>;
  /**
   * Authorize cooperative channel close using the exact serialized size of the closing tx.
   * Safety cap: rejects any closing fee above 0.1 CKB (10_000_000 shannons).
   */
  authorize_close_from_status(channel_id_hex: string, status_json: string, fee_rate_shannons_per_kb: number): Promise<string>;
  root_key_hex(): string;
  export_store_json(): string;
  export_session_json(): string;
  identity_pubkey_hex(): string;
  set_token(token: string, expires_at_ms: number): void;
  tenant_id(): string;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_wasmlspsigner_free: (a: number, b: number) => void;
  readonly wasmlspsigner_abandon_pending_channel: (a: number) => any;
  readonly wasmlspsigner_allocate_pending_channel: (a: number) => any;
  readonly wasmlspsigner_authorize_cancellation: (a: number, b: number, c: number, d: number, e: number) => any;
  readonly wasmlspsigner_authorize_close_from_status: (a: number, b: number, c: number, d: number, e: number, f: number) => any;
  readonly wasmlspsigner_authorize_fulfillment: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => any;
  readonly wasmlspsigner_authorize_inbound: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => any;
  readonly wasmlspsigner_authorize_outbound: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => any;
  readonly wasmlspsigner_bind_opened_channel: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => any;
  readonly wasmlspsigner_create_or_open: (a: number, b: number, c: number, d: number, e: number, f: number) => any;
  readonly wasmlspsigner_export_session_json: (a: number) => [number, number, number, number];
  readonly wasmlspsigner_export_store_json: (a: number) => [number, number, number, number];
  readonly wasmlspsigner_handle_channel_status: (a: number, b: number, c: number, d: number, e: number, f: number) => any;
  readonly wasmlspsigner_identity_pubkey_hex: (a: number) => [number, number];
  readonly wasmlspsigner_root_key_hex: (a: number) => [number, number];
  readonly wasmlspsigner_set_token: (a: number, b: number, c: number, d: number) => [number, number];
  readonly wasmlspsigner_tenant_id: (a: number) => [number, number];
  readonly rustsecp256k1_v0_10_0_default_error_callback_fn: (a: number, b: number) => void;
  readonly rustsecp256k1_v0_10_0_default_illegal_callback_fn: (a: number, b: number) => void;
  readonly rustsecp256k1_v0_10_0_context_destroy: (a: number) => void;
  readonly rustsecp256k1_v0_10_0_context_create: (a: number) => number;
  readonly __wbindgen_exn_store: (a: number) => void;
  readonly __externref_table_alloc: () => number;
  readonly __wbindgen_export_2: WebAssembly.Table;
  readonly __wbindgen_export_3: WebAssembly.Table;
  readonly __wbindgen_malloc: (a: number, b: number) => number;
  readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
  readonly __wbindgen_free: (a: number, b: number, c: number) => void;
  readonly __externref_table_dealloc: (a: number) => void;
  readonly closure189_externref_shim: (a: number, b: number, c: any) => void;
  readonly closure324_externref_shim: (a: number, b: number, c: any, d: any) => void;
  readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;
/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
*
* @returns {InitOutput}
*/
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
