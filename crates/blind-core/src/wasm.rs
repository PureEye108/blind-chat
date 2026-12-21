//! Browser bindings (built with `wasm-pack build --target web -- --features wasm`).
//! Secrets stay inside WASM memory; JavaScript only gets public keys, signatures,
//! ciphertext and decrypted text.

use wasm_bindgen::prelude::*;

fn js_err(e: crate::Error) -> JsValue {
    JsValue::from_str(&e.to_string())
}

/// The logged-in account. Holds the signing key derived from the password.
#[wasm_bindgen]
pub struct Account {
    username: String,
    key: ed25519_dalek::SigningKey,
    vault: [u8; 32],
    identity: [u8; 32],
}

#[wasm_bindgen]
impl Account {
    /// Slow on purpose (Argon2id, about 1 second).
    #[wasm_bindgen(constructor)]
    pub fn new(username: &str, password: &str) -> Result<Account, JsValue> {
        let username = crate::normalize_username(username).map_err(js_err)?;
        let (key, vault, identity) = crate::derive_all_keys(&username, password).map_err(js_err)?;
        Ok(Account { username, key, vault, identity })
    }

    #[wasm_bindgen(getter)]
    pub fn username(&self) -> String {
        self.username.clone()
    }

    #[wasm_bindgen(js_name = publicKey)]
    pub fn public_key(&self) -> String {
        crate::public_key_b64(&self.key)
    }

    /// Key for the encrypted contact list (kept on this device like the session).
    #[wasm_bindgen(js_name = vaultKey)]
    pub fn vault_key(&self) -> String {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.encode(self.vault)
    }

    /// Secret seed of the chat identity key (kept on this device like the session).
    /// It can sign "this is me" inside a chat; it cannot log in.
    #[wasm_bindgen(js_name = identityKey)]
    pub fn identity_key(&self) -> String {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.encode(self.identity)
    }

    #[wasm_bindgen(js_name = signLogin)]
    pub fn sign_login(&self, challenge: &str) -> String {
        crate::sign_login(&self.key, &self.username, challenge)
    }
}

/// One encrypted chat.
#[wasm_bindgen]
pub struct Chat {
    inner: crate::ChatSession,
}

#[wasm_bindgen]
impl Chat {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Chat {
        Chat { inner: crate::ChatSession::new() }
    }

    #[wasm_bindgen(js_name = myPublic)]
    pub fn my_public(&self) -> String {
        self.inner.my_public_b64()
    }

    /// Returns the safety code.
    pub fn complete(&mut self, peer_public: &str, initiator: bool) -> Result<String, JsValue> {
        self.inner.complete(peer_public, initiator).map_err(js_err)
    }

    #[wasm_bindgen(js_name = isReady)]
    pub fn is_ready(&self) -> bool {
        self.inner.is_ready()
    }

    /// Encrypts a JSON frame from the app.
    pub fn encrypt(&mut self, frame: &str) -> Result<Vec<u8>, JsValue> {
        self.inner.encrypt_frame(frame).map_err(js_err)
    }

    /// Encrypts one piece of an accepted file (larger size limit than messages).
    #[wasm_bindgen(js_name = encryptBulk)]
    pub fn encrypt_bulk(&mut self, frame: &str) -> Result<Vec<u8>, JsValue> {
        self.inner.encrypt_bulk_frame(frame).map_err(js_err)
    }

    pub fn decrypt(&mut self, data: &[u8]) -> Result<String, JsValue> {
        self.inner.decrypt_frame(data).map_err(js_err)
    }

    pub fn close(&mut self) {
        self.inner.close();
    }

    /// Channel binding of this chat (base64), for identity signatures.
    pub fn binding(&self) -> String {
        self.inner.binding_b64().map(|(b, _)| b).unwrap_or_default()
    }
}

#[wasm_bindgen(js_name = identityPublic)]
pub fn identity_public(secret: &str) -> Result<String, JsValue> {
    crate::identity_public(secret).map_err(js_err)
}

#[wasm_bindgen(js_name = identitySign)]
pub fn identity_sign(secret: &str, binding: &str, signer_is_initiator: bool) -> Result<String, JsValue> {
    crate::identity_sign(secret, binding, signer_is_initiator).map_err(js_err)
}

#[wasm_bindgen(js_name = identityVerify)]
pub fn identity_verify(public: &str, binding: &str, signer_is_initiator: bool, signature: &str) -> bool {
    crate::identity_verify(public, binding, signer_is_initiator, signature)
}

#[wasm_bindgen(js_name = identityFingerprint)]
pub fn identity_fingerprint(public: &str) -> String {
    crate::identity_fingerprint(public)
}

impl Default for Chat {
    fn default() -> Self {
        Self::new()
    }
}

/// Returns an error message, or empty string if the text is allowed.
#[wasm_bindgen(js_name = checkText)]
pub fn check_text(text: &str) -> String {
    match crate::check_text(text) {
        Ok(()) => String::new(),
        Err(e) => e.to_string(),
    }
}

#[wasm_bindgen(js_name = normalizeUsername)]
pub fn normalize_username(name: &str) -> Result<String, JsValue> {
    crate::normalize_username(name).map_err(js_err)
}

#[wasm_bindgen(js_name = coarseArea)]
pub fn coarse_area(lat: f64, lon: f64) -> String {
    crate::coarse_area(lat, lon)
}

#[wasm_bindgen(js_name = maxMessageChars)]
pub fn max_message_chars() -> usize {
    crate::MAX_MESSAGE_CHARS
}

fn vault_key_from(b64: &str) -> Result<[u8; 32], JsValue> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(b64)
        .ok()
        .and_then(|v| v.try_into().ok())
        .ok_or_else(|| JsValue::from_str("bad vault key"))
}

#[wasm_bindgen(js_name = sealVault)]
pub fn seal_vault(key_b64: &str, plaintext: &str) -> Result<String, JsValue> {
    Ok(crate::seal_vault(&vault_key_from(key_b64)?, plaintext))
}

#[wasm_bindgen(js_name = openVault)]
pub fn open_vault(key_b64: &str, sealed: &str) -> Result<String, JsValue> {
    crate::open_vault(&vault_key_from(key_b64)?, sealed).map_err(js_err)
}

#[wasm_bindgen(js_name = mailboxPublic)]
pub fn mailbox_public(vault_b64: &str) -> Result<String, JsValue> {
    Ok(crate::mailbox_public(&vault_key_from(vault_b64)?))
}

#[wasm_bindgen(js_name = mailSeal)]
pub fn mail_seal(to_public: &str, plaintext: &str) -> Result<String, JsValue> {
    crate::mail_seal(to_public, plaintext).map_err(js_err)
}

#[wasm_bindgen(js_name = mailOpen)]
pub fn mail_open(vault_b64: &str, sealed: &str) -> Result<String, JsValue> {
    crate::mail_open(&vault_key_from(vault_b64)?, sealed).map_err(js_err)
}

#[wasm_bindgen(js_name = identitySignNote)]
pub fn identity_sign_note(secret: &str, text: &str) -> Result<String, JsValue> {
    crate::identity_sign_note(secret, text).map_err(js_err)
}

#[wasm_bindgen(js_name = identityVerifyNote)]
pub fn identity_verify_note(public: &str, text: &str, signature: &str) -> bool {
    crate::identity_verify_note(public, text, signature)
}
