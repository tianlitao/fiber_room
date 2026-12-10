use std::{
    cell::RefCell,
    collections::BTreeMap,
    fmt,
    rc::Rc,
    str::FromStr,
};

use async_trait::async_trait;
use ckb_types::{
    core::ScriptHashType,
    packed::{OutPoint, Script},
    prelude::*,
    H256,
};
use fiber_json_types::{
    ChannelSigningStatus, OpenChannelWithExternalFundingParams,
    OpenChannelWithExternalFundingResult,
};
use fiber_lsp_sdk::{
    CloseAuthorization, FundingVerifier, HostedSession, HostedSessionState, OpeningNetwork,
    OpeningPersistence, PaymentAuthorization, ProcessOutcome, RootKey, RootSigner, SessionError,
    SignerStore, SubmitParams, TenantOpeningRpc,
};
use fiber_types::{Hash256, HashAlgorithm};
use wasm_bindgen::prelude::*;

#[derive(Debug)]
struct StoreErr(String);

impl fmt::Display for StoreErr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for StoreErr {}

#[derive(Clone, Default)]
struct BrowserStore {
    inner: Rc<RefCell<BTreeMap<Vec<u8>, Vec<u8>>>>,
}

impl BrowserStore {
    fn from_json(json: &str) -> Result<Self, String> {
        let map: BTreeMap<String, String> =
            serde_json::from_str(json).map_err(|e| format!("parse store json: {e}"))?;
        let mut decoded = BTreeMap::new();
        for (k, v) in map {
            let kb = hex::decode(k).map_err(|e| format!("decode key hex: {e}"))?;
            let vb = hex::decode(v).map_err(|e| format!("decode val hex: {e}"))?;
            decoded.insert(kb, vb);
        }
        Ok(Self {
            inner: Rc::new(RefCell::new(decoded)),
        })
    }

    fn to_json(&self) -> Result<String, String> {
        let guard = self.inner.borrow();
        let encoded: BTreeMap<String, String> = guard
            .iter()
            .map(|(k, v)| (hex::encode(k), hex::encode(v)))
            .collect();
        serde_json::to_string(&encoded).map_err(|e| format!("serialize store json: {e}"))
    }
}

#[async_trait(?Send)]
impl SignerStore for BrowserStore {
    type Error = StoreErr;

    async fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>, Self::Error> {
        Ok(self.inner.borrow().get(key).cloned())
    }

    async fn insert_if_absent(&self, key: &[u8], value: &[u8]) -> Result<bool, Self::Error> {
        let mut map = self.inner.borrow_mut();
        if map.contains_key(key) {
            return Ok(false);
        }
        map.insert(key.to_vec(), value.to_vec());
        Ok(true)
    }

    async fn compare_and_swap(
        &self,
        key: &[u8],
        expected: Option<&[u8]>,
        replacement: &[u8],
    ) -> Result<bool, Self::Error> {
        let mut map = self.inner.borrow_mut();
        let matches = match (map.get(key).map(Vec::as_slice), expected) {
            (None, None) => true,
            (Some(cur), Some(exp)) => cur == exp,
            _ => false,
        };
        if matches {
            map.insert(key.to_vec(), replacement.to_vec());
            Ok(true)
        } else {
            Ok(false)
        }
    }

    async fn put(&self, key: &[u8], value: &[u8]) -> Result<(), Self::Error> {
        self.inner.borrow_mut().insert(key.to_vec(), value.to_vec());
        Ok(())
    }

    async fn delete(&self, key: &[u8]) -> Result<(), Self::Error> {
        self.inner.borrow_mut().remove(key);
        Ok(())
    }
}

struct PreFetchedRpc {
    result: OpenChannelWithExternalFundingResult,
}

#[async_trait(?Send)]
impl TenantOpeningRpc for PreFetchedRpc {
    async fn open_channel_with_external_funding(
        &self,
        _token: &str,
        _request: OpenChannelWithExternalFundingParams,
    ) -> Result<OpenChannelWithExternalFundingResult, SessionError> {
        Ok(self.result.clone())
    }
}

struct ApprovedInputsVerifier {
    inputs: Vec<OutPoint>,
}

#[async_trait(?Send)]
impl FundingVerifier for ApprovedInputsVerifier {
    async fn verify_funding(
        &self,
        _request: &OpenChannelWithExternalFundingParams,
        _result: &OpenChannelWithExternalFundingResult,
    ) -> Result<Vec<OutPoint>, SessionError> {
        Ok(self.inputs.clone())
    }
}

struct NoopPersistence;

#[async_trait(?Send)]
impl OpeningPersistence for NoopPersistence {
    async fn save_session(&self, _state: &HostedSessionState) -> Result<(), SessionError> {
        Ok(())
    }
}

#[wasm_bindgen]
pub struct WasmLspSigner {
    store: BrowserStore,
    session: HostedSession<BrowserStore>,
    root_key_hex: String,
}

fn js_err(msg: impl fmt::Display) -> JsValue {
    JsValue::from_str(&msg.to_string())
}

fn parse_hash256(hex_str: &str) -> Result<Hash256, JsValue> {
    let bytes = hex::decode(hex_str.trim().trim_start_matches("0x")).map_err(js_err)?;
    let arr: [u8; 32] = bytes
        .try_into()
        .map_err(|_| js_err("expected 32-byte hex hash"))?;
    Ok(Hash256::from(arr))
}

#[wasm_bindgen]
impl WasmLspSigner {
    /// Create a fresh non-custodial RootSigner + HostedSession, or reopen from persisted state.
    pub async fn create_or_open(
        root_key_hex: Option<String>,
        store_json: Option<String>,
        session_json: Option<String>,
    ) -> Result<WasmLspSigner, JsValue> {
        let store = match store_json {
            Some(ref s) if !s.trim().is_empty() => BrowserStore::from_json(s).map_err(js_err)?,
            _ => BrowserStore::default(),
        };

        let (root_signer, root_hex) = match root_key_hex {
            Some(ref hex_str) if !hex_str.trim().is_empty() => {
                let bytes = hex::decode(hex_str.trim().trim_start_matches("0x")).map_err(js_err)?;
                let arr: [u8; 32] = bytes
                    .try_into()
                    .map_err(|_| js_err("root_key_hex must be 32 bytes"))?;
                let root = RootSigner::open(RootKey::import(arr).map_err(js_err)?, store.clone())
                    .await
                    .map_err(js_err)?;
                (root, hex::encode(arr))
            }
            _ => {
                let created = RootSigner::create_random(store.clone())
                    .await
                    .map_err(js_err)?;
                let backup = created.root_key_backup.expose_secret();
                (created.root_signer, hex::encode(backup))
            }
        };

        let mut session = HostedSession::new(root_signer);
        if let Some(ref sj) = session_json {
            if !sj.trim().is_empty() {
                let state: HostedSessionState = serde_json::from_str(sj).map_err(js_err)?;
                session = session.with_state(state);
            }
        }

        Ok(Self {
            store,
            session,
            root_key_hex: root_hex,
        })
    }

    pub fn root_key_hex(&self) -> String {
        self.root_key_hex.clone()
    }

    pub fn tenant_id(&self) -> String {
        self.session.tenant_id().as_str().to_string()
    }

    pub fn identity_pubkey_hex(&self) -> String {
        hex::encode(self.session.identity_public_key().serialize())
    }

    pub fn export_store_json(&self) -> Result<String, JsValue> {
        self.store.to_json().map_err(js_err)
    }

    pub fn export_session_json(&self) -> Result<String, JsValue> {
        serde_json::to_string(self.session.state()).map_err(js_err)
    }

    pub fn set_token(&mut self, token: String, expires_at_ms: f64) -> Result<(), JsValue> {
        self.session
            .replace_token(token, expires_at_ms as u64)
            .map_err(js_err)
    }

    /// Allocate pending channel V2 signing material for `open_channel_with_external_funding`.
    pub async fn allocate_pending_channel(&mut self) -> Result<String, JsValue> {
        let material = self
            .session
            .allocate_pending_channel()
            .await
            .map_err(js_err)?;
        let rpc_material = fiber_lsp_sdk::json::open_material_to_rpc(&material);
        serde_json::to_string(&rpc_material).map_err(js_err)
    }

    pub async fn abandon_pending_channel(&mut self) -> Result<(), JsValue> {
        let _ = self
            .session
            .abandon_pending_channel_opening()
            .await
            .map_err(js_err)?;
        Ok(())
    }

    /// Verify and bind an `open_channel_with_external_funding` response into `HostedSessionState`.
    pub async fn bind_opened_channel(
        &mut self,
        request_json: String,
        result_json: String,
        funding_lock_code_hash_hex: String,
        commitment_lock_code_hash_hex: String,
    ) -> Result<String, JsValue> {
        let request: OpenChannelWithExternalFundingParams =
            serde_json::from_str(&request_json).map_err(js_err)?;
        let result: OpenChannelWithExternalFundingResult =
            serde_json::from_str(&result_json).map_err(js_err)?;

        let funding_code =
            H256::from_str(funding_lock_code_hash_hex.trim_start_matches("0x")).map_err(js_err)?;
        let commitment_code =
            H256::from_str(commitment_lock_code_hash_hex.trim_start_matches("0x"))
                .map_err(js_err)?;

        let funding_lock = Script::new_builder()
            .code_hash(funding_code.pack())
            .hash_type(ScriptHashType::Type)
            .build();
        let commitment_lock = Script::new_builder()
            .code_hash(commitment_code.pack())
            .hash_type(ScriptHashType::Type)
            .build();

        let network = OpeningNetwork {
            funding_lock,
            commitment_lock,
            commitment_cell_deps: 2,
            epoch_duration_ms: 14_400_000,
            minimum_shutdown_fee: 100_000_000,
        };

        let inputs: Vec<OutPoint> = result
            .unsigned_funding_tx
            .inputs
            .iter()
            .map(|inp| inp.previous_output.clone().into())
            .collect();

        let rpc = PreFetchedRpc { result };
        let verifier = ApprovedInputsVerifier { inputs };
        let persistence = NoopPersistence;

        let verified = self
            .session
            .open_tenant_channel(request, &network, &rpc, &verifier, &persistence)
            .await
            .map_err(js_err)?;

        serde_json::to_string(&verified).map_err(js_err)
    }

    /// Authorize an outbound payment on a bound channel before calling `send_payment`.
    pub async fn authorize_outbound(
        &mut self,
        channel_id_hex: String,
        payment_hash_hex: String,
        amount_shannons: String,
        now_ms: f64,
    ) -> Result<(), JsValue> {
        let channel_id = parse_hash256(&channel_id_hex)?;
        let payment_hash = parse_hash256(&payment_hash_hex)?;
        let amount: u128 = amount_shannons.parse().map_err(js_err)?;
        let now = now_ms as u64;

        let signer = self.session.channel_signer(channel_id).await.map_err(js_err)?;
        signer
            .authorize_payment(PaymentAuthorization {
                payment_hash,
                hash_algorithm: HashAlgorithm::Sha256,
                inbound: false,
                amount,
                expires_at_ms: now.saturating_add(30 * 86_400_000),
                min_tlc_expiry_delta_ms: 1,
                max_tlc_expiry_ms: u64::MAX,
            })
            .await
            .map_err(js_err)?;
        Ok(())
    }

    /// Authorize an inbound invoice on a bound channel (keeps resolution Pending until RemoveTlc).
    pub async fn authorize_inbound(
        &mut self,
        channel_id_hex: String,
        payment_hash_hex: String,
        preimage_hex: String,
        amount_shannons: String,
        now_ms: f64,
    ) -> Result<(), JsValue> {
        let channel_id = parse_hash256(&channel_id_hex)?;
        let payment_hash = parse_hash256(&payment_hash_hex)?;
        let preimage = parse_hash256(&preimage_hex)?;
        let amount: u128 = amount_shannons.parse().map_err(js_err)?;
        let now = now_ms as u64;

        let signer = self.session.channel_signer(channel_id).await.map_err(js_err)?;
        signer
            .authorize_invoice(
                PaymentAuthorization {
                    payment_hash,
                    hash_algorithm: HashAlgorithm::Sha256,
                    inbound: true,
                    amount,
                    expires_at_ms: now.saturating_add(30 * 86_400_000),
                    min_tlc_expiry_delta_ms: 1,
                    max_tlc_expiry_ms: u64::MAX,
                },
                preimage,
            )
            .await
            .map_err(js_err)?;
        Ok(())
    }

    /// Authorize TLC removal as Fulfill once a matching preimage is known.
    pub async fn authorize_fulfillment(
        &mut self,
        channel_id_hex: String,
        payment_hash_hex: String,
        preimage_hex: String,
    ) -> Result<(), JsValue> {
        let channel_id = parse_hash256(&channel_id_hex)?;
        let payment_hash = parse_hash256(&payment_hash_hex)?;
        let preimage = parse_hash256(&preimage_hex)?;

        let signer = self.session.channel_signer(channel_id).await.map_err(js_err)?;
        signer
            .authorize_fulfillment(payment_hash, preimage)
            .await
            .map_err(js_err)?;
        Ok(())
    }

    /// Authorize TLC removal as Cancel when a payment fails or is cancelled.
    pub async fn authorize_cancellation(
        &mut self,
        channel_id_hex: String,
        payment_hash_hex: String,
    ) -> Result<(), JsValue> {
        let channel_id = parse_hash256(&channel_id_hex)?;
        let payment_hash = parse_hash256(&payment_hash_hex)?;

        let signer = self.session.channel_signer(channel_id).await.map_err(js_err)?;
        signer
            .authorize_cancellation(payment_hash)
            .await
            .map_err(js_err)?;
        Ok(())
    }

    /// Authorize cooperative channel close using the exact serialized size of the closing tx.
    /// Safety cap: rejects any closing fee above 0.1 CKB (10_000_000 shannons).
    pub async fn authorize_close_from_status(
        &mut self,
        channel_id_hex: String,
        status_json: String,
        fee_rate_shannons_per_kb: f64,
    ) -> Result<String, JsValue> {
        let channel_id = parse_hash256(&channel_id_hex)?;
        let status: ChannelSigningStatus = serde_json::from_str(&status_json).map_err(js_err)?;
        let ChannelSigningStatus::SignatureRequired { content, .. } = status else {
            return Err(js_err("expected SignatureRequired for cooperative close"));
        };
        let tx_json = match content.content {
            fiber_json_types::Musig2SignableContent::CooperativeCloseTransaction { transaction } => {
                transaction
            }
            _ => return Err(js_err("expected CooperativeCloseTransaction")),
        };
        let tx_packed: ckb_types::packed::Transaction = tx_json.into();
        let tx_with_witness = tx_packed
            .into_view()
            .as_advanced_builder()
            .set_witnesses(vec![[0u8; 112].pack()])
            .build();
        let tx_size = tx_with_witness.data().serialized_size_in_block() as u64;
        let fee_rate = fee_rate_shannons_per_kb as u64;
        // CKB FeeRate::fee rounds up: (tx_size * fee_rate + 999) / 1000
        let fee = (tx_size as u128 * fee_rate as u128)
            .div_ceil(1000) as u64;
        if fee == 0 || fee > 10_000_000 {
            return Err(js_err(format!("unexpected close fee: {fee} shannons")));
        }

        let signer = self.session.channel_signer(channel_id).await.map_err(js_err)?;
        signer
            .authorize_close(CloseAuthorization {
                fee,
                local_fee_share: fee,
                remote_fee_share: 0,
            })
            .await
            .map_err(js_err)?;
        Ok(fee.to_string())
    }

    /// Process a `get_channel_signing_status` or `channel_signing` WS notification and return
    /// either `{"action":"idle"}` or `{"action":"submit","params":...}`.
    pub async fn handle_channel_status(
        &mut self,
        channel_id_hex: String,
        status_json: String,
        now_ms: f64,
    ) -> Result<String, JsValue> {
        let ch_bytes = hex::decode(channel_id_hex.trim_start_matches("0x")).map_err(js_err)?;
        let ch_arr: [u8; 32] = ch_bytes
            .try_into()
            .map_err(|_| js_err("channel_id must be 32 bytes"))?;
        let channel_id = Hash256::from(ch_arr);
        let status: ChannelSigningStatus = serde_json::from_str(&status_json).map_err(js_err)?;
        let now = now_ms as u64;

        let outcome = self
            .session
            .handle_channel_status(channel_id, status, now)
            .await
            .map_err(js_err)?;

        let submit_opt = match outcome {
            ProcessOutcome::Idle | ProcessOutcome::Denied => None,
            ProcessOutcome::ReadyToSubmit(params) => Some(params),
            ProcessOutcome::NeedConfirmation(pending) => {
                let params = self.session.confirm(pending, now).await.map_err(js_err)?;
                Some(params)
            }
        };

        match submit_opt {
            None => Ok(r#"{"action":"idle"}"#.to_string()),
            Some(SubmitParams::Channel(params)) => serde_json::to_string(&serde_json::json!({
                "action": "submit",
                "params": params,
            }))
            .map_err(js_err),
            Some(SubmitParams::Watchtower(params)) => serde_json::to_string(&serde_json::json!({
                "action": "submit_watchtower",
                "params": params,
            }))
            .map_err(js_err),
        }
    }
}
