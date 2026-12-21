//! blind-core — the cryptography and message rules for Blind Chat.
//!
//! * **Login keys**: the password is stretched with Argon2id on the device and turned
//!   into an Ed25519 signing key. The server only ever sees the public key and
//!   signatures over one-time challenges, never the password.
//! * **Chat encryption**: every chat gets fresh X25519 keys. Both sides derive one key
//!   per direction with HKDF-SHA256 and encrypt with ChaCha20-Poly1305. Keys live only
//!   in memory and are wiped when the chat ends (forward secrecy).
//! * **Safety code**: a short number both people can compare to make sure nobody
//!   (including the server) swapped keys in the middle.
//! * **Text only**: messages are plain text, at most [`MAX_MESSAGE_CHARS`] characters.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    ChaCha20Poly1305, Key, Nonce,
};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use rand_core::OsRng;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroize;

#[cfg(feature = "wasm")]
pub mod wasm;

/// Longest chat message, in characters.
pub const MAX_MESSAGE_CHARS: usize = 1000;
/// Largest frame: one 32 KiB file piece, base64-encoded, with room for its JSON wrapper.
pub const MAX_BULK_FRAME: usize = 48 * 1024;
/// Encrypted frames are padded to a multiple of this many bytes.
const PAD_BLOCK: usize = 256;
/// Protocol label mixed into every key derivation.
const LABEL: &[u8] = b"blindchat/v1";

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    BadUsername,
    WeakPassword,
    BadKey,
    BadSignature,
    NotReady,
    TooLong,
    Empty,
    Decrypt,
    Replay,
    NotText,
}

impl core::fmt::Display for Error {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        let s = match self {
            Error::BadUsername => "Username must be 3-20 characters: letters, numbers or _",
            Error::WeakPassword => "Please enter a password",
            Error::BadKey => "Invalid key",
            Error::BadSignature => "Invalid signature",
            Error::NotReady => "Secure channel not ready",
            Error::TooLong => "Message is too long",
            Error::Empty => "Message is empty",
            Error::Decrypt => "Message could not be decrypted",
            Error::Replay => "Message was replayed or out of order",
            Error::NotText => "Only text messages are allowed",
        };
        f.write_str(s)
    }
}

// ---------------------------------------------------------------------------
// Usernames and login keys
// ---------------------------------------------------------------------------

/// Lower-cases and checks a username: 3-20 chars of `a-z`, `0-9`, `_`.
pub fn normalize_username(name: &str) -> Result<String, Error> {
    let n = name.trim().to_ascii_lowercase();
    let ok = (3..=20).contains(&n.len())
        && n.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if ok {
        Ok(n)
    } else {
        Err(Error::BadUsername)
    }
}

/// Argon2id settings. 32 MiB, 3 passes: about 1 second on a phone.
fn argon2() -> argon2::Argon2<'static> {
    let params = argon2::Params::new(32 * 1024, 3, 1, Some(32)).expect("valid params");
    argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
}

/// Argon2id stretch of username + password: the root secret of the account.
fn stretch(username: &str, password: &str) -> Result<[u8; 32], Error> {
    let user = normalize_username(username)?;
    // Any length is allowed (owner's choice); only an empty password is refused.
    if password.is_empty() {
        return Err(Error::WeakPassword);
    }
    let mut salt_hash = Sha256::new();
    salt_hash.update(LABEL);
    salt_hash.update(b"/salt/");
    salt_hash.update(user.as_bytes());
    let salt = salt_hash.finalize();
    let mut seed = [0u8; 32];
    argon2()
        .hash_password_into(password.as_bytes(), &salt[..16], &mut seed)
        .map_err(|_| Error::BadKey)?;
    Ok(seed)
}

/// Both account keys from one Argon2id run: the login signing key, and the
/// vault key that encrypts the contact list stored on the server.
pub fn derive_account_keys(username: &str, password: &str) -> Result<(SigningKey, [u8; 32]), Error> {
    let (login, vault, mut id) = derive_all_keys(username, password)?;
    id.zeroize();
    Ok((login, vault))
}

/// All three account keys from one Argon2id run: login key, vault key, and the seed of
/// the chat identity key (see [`identity_sign`]). The identity key is separate from the
/// login key, so a device that keeps it for chats can never log in or delete the account
/// with it.
pub fn derive_all_keys(username: &str, password: &str) -> Result<(SigningKey, [u8; 32], [u8; 32]), Error> {
    let mut seed = stretch(username, password)?;
    let login = SigningKey::from_bytes(&seed);
    let hk = Hkdf::<Sha256>::new(None, &seed);
    let mut vault = [0u8; 32];
    hk.expand(b"blindchat/v1/vault", &mut vault).map_err(|_| Error::BadKey)?;
    let mut identity = [0u8; 32];
    hk.expand(b"blindchat/v1/identity", &mut identity).map_err(|_| Error::BadKey)?;
    seed.zeroize();
    Ok((login, vault, identity))
}

// ---------------------------------------------------------------------------
// Chat identity: proves "this is the same person as last time"
// ---------------------------------------------------------------------------

fn b64_32(s: &str) -> Result<[u8; 32], Error> {
    B64.decode(s).ok().and_then(|v| v.try_into().ok()).ok_or(Error::BadKey)
}

fn identity_message(binding: &[u8; 32], signer_is_initiator: bool) -> Vec<u8> {
    let mut m = Vec::with_capacity(64);
    m.extend_from_slice(LABEL);
    m.extend_from_slice(if signer_is_initiator { b"/identity/i/" } else { b"/identity/r/" });
    m.extend_from_slice(binding);
    m
}

/// Public half of a chat identity key (base64), from its secret seed (base64).
pub fn identity_public(secret_b64: &str) -> Result<String, Error> {
    let mut seed = b64_32(secret_b64)?;
    let key = SigningKey::from_bytes(&seed);
    seed.zeroize();
    Ok(B64.encode(key.verifying_key().to_bytes()))
}

/// Signs this chat's channel binding with the identity key. The binding comes from the
/// chat's own shared secret, so the signature is worthless in any other chat: someone
/// in the middle can't pass it along.
pub fn identity_sign(secret_b64: &str, binding_b64: &str, signer_is_initiator: bool) -> Result<String, Error> {
    let mut seed = b64_32(secret_b64)?;
    let key = SigningKey::from_bytes(&seed);
    seed.zeroize();
    let binding = b64_32(binding_b64)?;
    Ok(B64.encode(key.sign(&identity_message(&binding, signer_is_initiator)).to_bytes()))
}

/// Checks the other person's identity signature for this chat.
pub fn identity_verify(public_b64: &str, binding_b64: &str, signer_is_initiator: bool, signature_b64: &str) -> bool {
    let (Ok(pk), Ok(binding)) = (b64_32(public_b64), b64_32(binding_b64)) else { return false };
    let Ok(pk) = VerifyingKey::from_bytes(&pk) else { return false };
    let Some(sig) = B64.decode(signature_b64).ok().and_then(|v| <[u8; 64]>::try_from(v).ok()) else { return false };
    pk.verify_strict(&identity_message(&binding, signer_is_initiator), &Signature::from_bytes(&sig)).is_ok()
}

/// Short fingerprint of an identity key for people to read, e.g. `"3FA2 90C1 77BE 04D5"`.
pub fn identity_fingerprint(public_b64: &str) -> String {
    let mut h = Sha256::new();
    h.update(LABEL);
    h.update(b"/fingerprint/");
    h.update(public_b64.as_bytes());
    let d = h.finalize();
    d[..8].chunks(2).map(|c| format!("{:02X}{:02X}", c[0], c[1])).collect::<Vec<_>>().join(" ")
}


// ---------------------------------------------------------------------------
// Offline messages ("mailbox"): sealed to the recipient's long-term mailbox key,
// signed by the sender's identity key. The server stores only the sealed bytes.
// ---------------------------------------------------------------------------

/// The mailbox secret comes from the vault key (itself from the password), so every
/// device the person logs in on can open their offline messages.
fn mailbox_secret(vault: &[u8; 32]) -> StaticSecret {
    let hk = Hkdf::<Sha256>::new(None, vault);
    let mut s = [0u8; 32];
    hk.expand(b"blindchat/v1/mailbox", &mut s).expect("hkdf");
    let sec = StaticSecret::from(s);
    s.zeroize();
    sec
}

/// Public mailbox key (base64) that others seal offline messages to.
pub fn mailbox_public(vault: &[u8; 32]) -> String {
    B64.encode(PublicKey::from(&mailbox_secret(vault)).as_bytes())
}

fn mail_key(shared: &[u8; 32], eph: &[u8; 32], to: &[u8; 32]) -> [u8; 32] {
    let mut info = Vec::with_capacity(96);
    info.extend_from_slice(b"blindchat/v1/mail/");
    info.extend_from_slice(eph);
    info.extend_from_slice(to);
    let mut k = [0u8; 32];
    Hkdf::<Sha256>::new(None, shared).expand(&info, &mut k).expect("hkdf");
    k
}

/// Seals text to a mailbox public key. Output: base64(eph_pub || nonce || ciphertext+tag).
/// The text is padded to a multiple of 256 bytes so lengths say little.
pub fn mail_seal(to_public_b64: &str, plaintext: &str) -> Result<String, Error> {
    if plaintext.len() > 8 * 1024 {
        return Err(Error::TooLong);
    }
    let to = b64_32(to_public_b64)?;
    let eph = StaticSecret::random_from_rng(OsRng);
    let eph_pub = PublicKey::from(&eph);
    let shared = eph.diffie_hellman(&PublicKey::from(to));
    if !shared.was_contributory() {
        return Err(Error::BadKey);
    }
    let mut key = mail_key(shared.as_bytes(), eph_pub.as_bytes(), &to);
    let mut body = plaintext.as_bytes().to_vec();
    body.push(0x80);
    while body.len() % PAD_BLOCK != 0 {
        body.push(0);
    }
    let mut n = [0u8; 12];
    rand_core::RngCore::fill_bytes(&mut OsRng, &mut n);
    let ct = ChaCha20Poly1305::new(Key::from_slice(&key))
        .encrypt(Nonce::from_slice(&n), Payload { msg: &body, aad: b"blindchat/v1/mail" })
        .map_err(|_| Error::BadKey)?;
    key.zeroize();
    let mut out = eph_pub.as_bytes().to_vec();
    out.extend_from_slice(&n);
    out.extend_from_slice(&ct);
    Ok(B64.encode(out))
}

/// Opens a sealed offline message with the vault key.
pub fn mail_open(vault: &[u8; 32], sealed_b64: &str) -> Result<String, Error> {
    let raw = B64.decode(sealed_b64).map_err(|_| Error::Decrypt)?;
    if raw.len() < 32 + 12 + 16 {
        return Err(Error::Decrypt);
    }
    let sec = mailbox_secret(vault);
    let me = PublicKey::from(&sec);
    let eph: [u8; 32] = raw[..32].try_into().unwrap();
    let shared = sec.diffie_hellman(&PublicKey::from(eph));
    let mut key = mail_key(shared.as_bytes(), &eph, me.as_bytes());
    let pt = ChaCha20Poly1305::new(Key::from_slice(&key))
        .decrypt(Nonce::from_slice(&raw[32..44]), Payload { msg: &raw[44..], aad: b"blindchat/v1/mail" })
        .map_err(|_| Error::Decrypt);
    key.zeroize();
    let mut pt = pt?;
    while pt.last() == Some(&0) {
        pt.pop();
    }
    if pt.pop() != Some(0x80) {
        return Err(Error::Decrypt);
    }
    String::from_utf8(pt).map_err(|_| Error::Decrypt)
}

fn note_message(text: &str) -> Vec<u8> {
    let mut m = LABEL.to_vec();
    m.extend_from_slice(b"/note/");
    m.extend_from_slice(text.as_bytes());
    m
}

/// Signs a short note (for offline messages) with the identity key.
pub fn identity_sign_note(secret_b64: &str, text: &str) -> Result<String, Error> {
    let mut seed = b64_32(secret_b64)?;
    let key = SigningKey::from_bytes(&seed);
    seed.zeroize();
    Ok(B64.encode(key.sign(&note_message(text)).to_bytes()))
}

pub fn identity_verify_note(public_b64: &str, text: &str, signature_b64: &str) -> bool {
    let Ok(pk) = b64_32(public_b64) else { return false };
    let Ok(pk) = VerifyingKey::from_bytes(&pk) else { return false };
    let Some(sig) = B64.decode(signature_b64).ok().and_then(|v| <[u8; 64]>::try_from(v).ok()) else { return false };
    pk.verify_strict(&note_message(text), &Signature::from_bytes(&sig)).is_ok()
}

/// Encrypts the contact list (or any small private note) with the vault key.
/// Output: base64(nonce || ciphertext+tag). The server only ever sees this.
pub fn seal_vault(key: &[u8; 32], plaintext: &str) -> String {
    let mut n = [0u8; 12];
    rand_core::RngCore::fill_bytes(&mut OsRng, &mut n);
    let ct = ChaCha20Poly1305::new(Key::from_slice(key))
        .encrypt(Nonce::from_slice(&n), Payload { msg: plaintext.as_bytes(), aad: b"blindchat/v1/vault" })
        .expect("encrypt");
    let mut out = n.to_vec();
    out.extend_from_slice(&ct);
    B64.encode(out)
}

pub fn open_vault(key: &[u8; 32], sealed: &str) -> Result<String, Error> {
    let raw = B64.decode(sealed).map_err(|_| Error::Decrypt)?;
    if raw.len() < 12 + 16 {
        return Err(Error::Decrypt);
    }
    let pt = ChaCha20Poly1305::new(Key::from_slice(key))
        .decrypt(Nonce::from_slice(&raw[..12]), Payload { msg: &raw[12..], aad: b"blindchat/v1/vault" })
        .map_err(|_| Error::Decrypt)?;
    String::from_utf8(pt).map_err(|_| Error::Decrypt)
}

/// Turns username + password into the account's Ed25519 signing key.
/// The salt is derived from the username, so the same pair always gives the same key
/// on any device, and the server never has to hand out salts (no username probing).
pub fn derive_login_key(username: &str, password: &str) -> Result<SigningKey, Error> {
    Ok(derive_account_keys(username, password)?.0)
}

/// The exact bytes signed to log in: binds the username and the server's challenge.
pub fn login_message(username: &str, challenge: &str) -> Vec<u8> {
    let mut m = Vec::with_capacity(64 + username.len() + challenge.len());
    m.extend_from_slice(LABEL);
    m.extend_from_slice(b"/login/");
    m.extend_from_slice(username.as_bytes());
    m.push(b'/');
    m.extend_from_slice(challenge.as_bytes());
    m
}

/// Signs a login challenge. Returns the base64 signature.
pub fn sign_login(key: &SigningKey, username: &str, challenge: &str) -> String {
    B64.encode(key.sign(&login_message(username, challenge)).to_bytes())
}

/// Base64 of the public login key that the server stores at sign-up.
pub fn public_key_b64(key: &SigningKey) -> String {
    B64.encode(key.verifying_key().to_bytes())
}

/// Server side: checks a login signature against the stored public key.
pub fn verify_login(
    public_key_b64: &str,
    username: &str,
    challenge: &str,
    signature_b64: &str,
) -> Result<(), Error> {
    let pk: [u8; 32] = B64
        .decode(public_key_b64)
        .ok()
        .and_then(|v| v.try_into().ok())
        .ok_or(Error::BadKey)?;
    let pk = VerifyingKey::from_bytes(&pk).map_err(|_| Error::BadKey)?;
    let sig: [u8; 64] = B64
        .decode(signature_b64)
        .ok()
        .and_then(|v| v.try_into().ok())
        .ok_or(Error::BadSignature)?;
    pk.verify(&login_message(username, challenge), &Signature::from_bytes(&sig))
        .map_err(|_| Error::BadSignature)
}

/// Checks that a base64 string is a valid Ed25519 public key (used at sign-up).
pub fn is_valid_public_key(public_key_b64: &str) -> bool {
    B64.decode(public_key_b64)
        .ok()
        .and_then(|v| <[u8; 32]>::try_from(v).ok())
        .map(|b| VerifyingKey::from_bytes(&b).is_ok())
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Chat encryption
// ---------------------------------------------------------------------------

/// Checks a message is acceptable text: not empty, not too long, no control chars
/// other than new lines and tabs.
pub fn check_text(text: &str) -> Result<(), Error> {
    if text.trim().is_empty() {
        return Err(Error::Empty);
    }
    if text.chars().count() > MAX_MESSAGE_CHARS {
        return Err(Error::TooLong);
    }
    if text.chars().any(|c| c.is_control() && c != '\n' && c != '\t') {
        return Err(Error::NotText);
    }
    Ok(())
}

struct Channel {
    send: ChaCha20Poly1305,
    recv: ChaCha20Poly1305,
    send_ctr: u64,
    recv_ctr: u64,
    safety: String,
    binding: [u8; 32],
    initiator: bool,
}

/// One end-to-end encrypted chat with one person.
pub struct ChatSession {
    secret: Option<StaticSecret>,
    public: PublicKey,
    channel: Option<Channel>,
}

impl Default for ChatSession {
    fn default() -> Self {
        Self::new()
    }
}

impl ChatSession {
    /// Fresh one-time keys for a new chat.
    pub fn new() -> Self {
        let secret = StaticSecret::random_from_rng(OsRng);
        let public = PublicKey::from(&secret);
        Self { secret: Some(secret), public, channel: None }
    }

    /// Our one-time public key, base64, to send to the other person.
    pub fn my_public_b64(&self) -> String {
        B64.encode(self.public.as_bytes())
    }

    /// Finishes the key exchange with the other person's public key.
    /// `initiator` must be true on exactly one side (the server decides who).
    /// Returns the safety code to show on screen.
    pub fn complete(&mut self, peer_public_b64: &str, initiator: bool) -> Result<String, Error> {
        let peer: [u8; 32] = B64
            .decode(peer_public_b64)
            .ok()
            .and_then(|v| v.try_into().ok())
            .ok_or(Error::BadKey)?;
        if peer == *self.public.as_bytes() {
            return Err(Error::BadKey);
        }
        let peer = PublicKey::from(peer);
        let secret = self.secret.take().ok_or(Error::NotReady)?;
        let shared = secret.diffie_hellman(&peer);
        drop(secret); // StaticSecret zeroizes on drop
        if !shared.was_contributory() {
            return Err(Error::BadKey);
        }
        let (a, b) = if initiator {
            (*self.public.as_bytes(), *peer.as_bytes())
        } else {
            (*peer.as_bytes(), *self.public.as_bytes())
        };
        let mut transcript = Vec::with_capacity(64);
        transcript.extend_from_slice(&a);
        transcript.extend_from_slice(&b);

        let hk = Hkdf::<Sha256>::new(Some(&transcript), shared.as_bytes());
        let mut okm = [0u8; 64];
        hk.expand(LABEL, &mut okm).map_err(|_| Error::BadKey)?;
        let (k_ab, k_ba) = okm.split_at(32);
        let (send_k, recv_k) = if initiator { (k_ab, k_ba) } else { (k_ba, k_ab) };
        let send = ChaCha20Poly1305::new(Key::from_slice(send_k));
        let recv = ChaCha20Poly1305::new(Key::from_slice(recv_k));
        okm.zeroize();
        // A value only the two ends of this chat can compute, used to tie identity
        // signatures to this chat.
        let mut binding = [0u8; 32];
        hk.expand(b"blindchat/v1/binding", &mut binding).map_err(|_| Error::BadKey)?;

        let safety = safety_code(&transcript);
        self.channel = Some(Channel { send, recv, send_ctr: 0, recv_ctr: 0, safety: safety.clone(), binding, initiator });
        Ok(safety)
    }

    pub fn is_ready(&self) -> bool {
        self.channel.is_some()
    }

    pub fn safety_code(&self) -> Option<String> {
        self.channel.as_ref().map(|c| c.safety.clone())
    }

    /// This chat's channel binding (base64) and whether we are the initiator.
    pub fn binding_b64(&self) -> Option<(String, bool)> {
        self.channel.as_ref().map(|c| (B64.encode(c.binding), c.initiator))
    }

    /// Encrypts one frame (already-checked UTF-8 JSON from the app).
    /// Output: 8-byte counter || ciphertext+tag.
    pub fn encrypt_frame(&mut self, frame: &str) -> Result<Vec<u8>, Error> {
        if frame.len() > MAX_MESSAGE_CHARS * 4 + 256 {
            return Err(Error::TooLong);
        }
        self.seal(frame)
    }

    /// Encrypts a larger frame: one piece of a file the receiver has accepted.
    /// Same keys, counters and padding as messages; only the size limit differs.
    pub fn encrypt_bulk_frame(&mut self, frame: &str) -> Result<Vec<u8>, Error> {
        if frame.len() > MAX_BULK_FRAME {
            return Err(Error::TooLong);
        }
        self.seal(frame)
    }

    fn seal(&mut self, frame: &str) -> Result<Vec<u8>, Error> {
        let ch = self.channel.as_mut().ok_or(Error::NotReady)?;
        ch.send_ctr = ch.send_ctr.checked_add(1).ok_or(Error::NotReady)?;
        let ctr = ch.send_ctr.to_le_bytes();
        // Hide the length: every frame is padded with spaces to a multiple of PAD_BLOCK
        // bytes, so "ok", a typing signal and a short sentence all look the same on the
        // wire. (Frames are JSON, which ignores trailing spaces.)
        let mut padded = Vec::with_capacity(frame.len() + PAD_BLOCK);
        padded.extend_from_slice(frame.as_bytes());
        padded.resize(frame.len().div_ceil(PAD_BLOCK).max(1) * PAD_BLOCK, b' ');
        let ct = ch
            .send
            .encrypt(&nonce(&ctr), Payload { msg: padded.as_slice(), aad: LABEL })
            .map_err(|_| Error::Decrypt)?;
        padded.zeroize();
        let mut out = Vec::with_capacity(8 + ct.len());
        out.extend_from_slice(&ctr);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    /// Decrypts one frame from the other person. Rejects replays and reordering.
    pub fn decrypt_frame(&mut self, data: &[u8]) -> Result<String, Error> {
        let ch = self.channel.as_mut().ok_or(Error::NotReady)?;
        if data.len() < 8 + 16 || data.len() > 8 + MAX_BULK_FRAME + PAD_BLOCK + 16 {
            return Err(Error::Decrypt);
        }
        let ctr_bytes: [u8; 8] = data[..8].try_into().unwrap();
        let ctr = u64::from_le_bytes(ctr_bytes);
        if ctr <= ch.recv_ctr {
            return Err(Error::Replay);
        }
        let pt = ch
            .recv
            .decrypt(&nonce(&ctr_bytes), Payload { msg: &data[8..], aad: LABEL })
            .map_err(|_| Error::Decrypt)?;
        ch.recv_ctr = ctr;
        let mut text = String::from_utf8(pt).map_err(|_| Error::NotText)?;
        text.truncate(text.trim_end_matches(' ').len());
        Ok(text)
    }

    /// Wipes the keys. The chat can't be decrypted afterwards.
    pub fn close(&mut self) {
        self.secret = None;
        self.channel = None;
    }
}

fn nonce(ctr: &[u8; 8]) -> Nonce {
    let mut n = [0u8; 12];
    n[4..].copy_from_slice(ctr);
    *Nonce::from_slice(&n)
}

/// Six groups of four digits from the key transcript, e.g. `"4821 0937 6650 1184 0029 7731"`.
/// 24 digits: long enough that nobody sitting in the middle can search, while the chat
/// is being set up, for keys that make both sides show the same code.
fn safety_code(transcript: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(LABEL);
    h.update(b"/safety/");
    h.update(transcript);
    let d = h.finalize();
    let groups: Vec<String> = (0..6)
        .map(|i| {
            let v = u32::from_le_bytes(d[i * 4..i * 4 + 4].try_into().unwrap()) % 10_000;
            format!("{v:04}")
        })
        .collect();
    groups.join(" ")
}

// ---------------------------------------------------------------------------
// Location: coarse area only
// ---------------------------------------------------------------------------

/// Turns a GPS position into a coarse geohash cell (3 characters ≈ 156 km × 156 km).
/// Only this cell ever leaves the device.
pub fn coarse_area(lat: f64, lon: f64) -> String {
    const BASE32: &[u8] = b"0123456789bcdefghjkmnpqrstuvwxyz";
    let (mut lat_r, mut lon_r) = ((-90.0f64, 90.0f64), (-180.0f64, 180.0f64));
    let mut out = String::new();
    let (mut bit, mut ch, mut even) = (0, 0usize, true);
    while out.len() < 3 {
        let (r, v) = if even { (&mut lon_r, lon) } else { (&mut lat_r, lat) };
        let mid = (r.0 + r.1) / 2.0;
        if v >= mid {
            ch = (ch << 1) | 1;
            r.0 = mid;
        } else {
            ch <<= 1;
            r.1 = mid;
        }
        even = !even;
        bit += 1;
        if bit == 5 {
            out.push(BASE32[ch] as char);
            bit = 0;
            ch = 0;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mailbox_roundtrip() {
        let vault = [7u8; 32];
        let pubk = mailbox_public(&vault);
        let sealed = mail_seal(&pubk, "hello offline").unwrap();
        assert_eq!(mail_open(&vault, &sealed).unwrap(), "hello offline");
        assert!(mail_open(&[8u8; 32], &sealed).is_err());
        let mut raw = B64.decode(&sealed).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 1;
        assert!(mail_open(&vault, &B64.encode(raw)).is_err());
        let sk = B64.encode([3u8; 32]);
        let pk = identity_public(&sk).unwrap();
        let sig = identity_sign_note(&sk, "abc").unwrap();
        assert!(identity_verify_note(&pk, "abc", &sig));
        assert!(!identity_verify_note(&pk, "abd", &sig));
    }

    #[test]
    fn usernames() {
        assert_eq!(normalize_username(" Alice_01 ").unwrap(), "alice_01");
        assert!(normalize_username("ab").is_err());
        assert!(normalize_username("bad name").is_err());
        assert!(normalize_username("émile").is_err());
    }

    #[test]
    fn login_roundtrip() {
        let k = derive_login_key("alice", "correct horse battery").unwrap();
        let k2 = derive_login_key("ALICE", "correct horse battery").unwrap();
        assert_eq!(k.to_bytes(), k2.to_bytes(), "same user+password gives same key");
        let other = derive_login_key("bob", "correct horse battery").unwrap();
        assert_ne!(k.to_bytes(), other.to_bytes(), "salt depends on username");
        let pk = public_key_b64(&k);
        assert!(is_valid_public_key(&pk));
        let sig = sign_login(&k, "alice", "chal-123");
        assert!(verify_login(&pk, "alice", "chal-123", &sig).is_ok());
        assert!(verify_login(&pk, "alice", "chal-124", &sig).is_err());
        assert!(verify_login(&pk, "bob", "chal-123", &sig).is_err());
        assert!(derive_login_key("alice", "abc").is_ok(), "short passwords are allowed");
        assert_eq!(derive_login_key("alice", "").unwrap_err(), Error::WeakPassword);
    }

    #[test]
    fn vault_roundtrip() {
        let (_, k) = derive_account_keys("alice", "pw").unwrap();
        let (_, k2) = derive_account_keys("ALICE", "pw").unwrap();
        assert_eq!(k, k2);
        let sealed = seal_vault(&k, "[{\"chatId\":\"K7Q2-9DXM\"}]");
        assert_eq!(open_vault(&k, &sealed).unwrap(), "[{\"chatId\":\"K7Q2-9DXM\"}]");
        let (_, other) = derive_account_keys("alice", "pw2").unwrap();
        assert!(open_vault(&other, &sealed).is_err());
        // login key unchanged by the refactor: same as raw Argon2 seed
        let (login, _) = derive_account_keys("alice", "pw").unwrap();
        assert_eq!(login.to_bytes(), derive_login_key("alice", "pw").unwrap().to_bytes());
    }

    #[test]
    fn chat_roundtrip() {
        let mut a = ChatSession::new();
        let mut b = ChatSession::new();
        let (pa, pb) = (a.my_public_b64(), b.my_public_b64());
        let sa = a.complete(&pb, true).unwrap();
        let sb = b.complete(&pa, false).unwrap();
        assert_eq!(sa, sb, "both sides see the same safety code");
        assert_eq!(sa.len(), 29);

        let c1 = a.encrypt_frame("hello").unwrap();
        let c2 = a.encrypt_frame("second").unwrap();
        assert_eq!(b.decrypt_frame(&c1).unwrap(), "hello");
        assert_eq!(b.decrypt_frame(&c2).unwrap(), "second");
        assert_eq!(b.decrypt_frame(&c1).unwrap_err(), Error::Replay);

        let r = b.encrypt_frame("hi back").unwrap();
        assert_eq!(a.decrypt_frame(&r).unwrap(), "hi back");

        // tampering is detected
        let mut bad = a.encrypt_frame("x").unwrap();
        let last = bad.len() - 1;
        bad[last] ^= 1;
        assert_eq!(b.decrypt_frame(&bad).unwrap_err(), Error::Decrypt);

        // a reflected own message can't be read back by the sender
        let own = a.encrypt_frame("mine").unwrap();
        assert!(a.decrypt_frame(&own).is_err());

        a.close();
        assert_eq!(a.encrypt_frame("x").unwrap_err(), Error::NotReady);
    }

    #[test]
    fn mitm_changes_safety_code() {
        let mut a = ChatSession::new();
        let mut b = ChatSession::new();
        let mut m1 = ChatSession::new();
        let mut m2 = ChatSession::new();
        let sa = a.complete(&m1.my_public_b64(), true).unwrap();
        let _ = m1.complete(&a.my_public_b64(), false).unwrap();
        let sb = b.complete(&m2.my_public_b64(), false).unwrap();
        let _ = m2.complete(&b.my_public_b64(), true).unwrap();
        assert_ne!(sa, sb);
    }

    #[test]
    fn text_rules() {
        assert!(check_text("hi").is_ok());
        assert_eq!(check_text("   ").unwrap_err(), Error::Empty);
        assert_eq!(check_text(&"a".repeat(1001)).unwrap_err(), Error::TooLong);
        assert_eq!(check_text("a\u{0007}b").unwrap_err(), Error::NotText);
        assert!(check_text("line\nbreak").is_ok());
    }

    #[test]
    fn geohash() {
        // London ≈ gcp, Hanoi ≈ w7e, Bangkok ≈ w4r
        assert_eq!(coarse_area(51.5074, -0.1278), "gcp");
        assert_eq!(coarse_area(21.0278, 105.8342), "w7e");
        assert_eq!(coarse_area(13.7563, 100.5018), "w4r");
    }
}

#[cfg(test)]
mod security_tests {
    use super::*;

    fn pair() -> (ChatSession, ChatSession) {
        let (mut a, mut b) = (ChatSession::new(), ChatSession::new());
        let (pa, pb) = (a.my_public_b64(), b.my_public_b64());
        let ca = a.complete(&pb, true).unwrap();
        let cb = b.complete(&pa, false).unwrap();
        assert_eq!(ca, cb);
        assert_eq!(ca.len(), 29, "24 digits in 6 groups: {ca}");
        (a, b)
    }

    #[test]
    fn frames_hide_their_length() {
        let (mut a, mut b) = pair();
        let short = a.encrypt_frame(r#"{"t":"typing"}"#).unwrap();
        let medium = a.encrypt_frame(&format!(r#"{{"t":"msg","body":"{}"}}"#, "x".repeat(150))).unwrap();
        assert_eq!(short.len(), medium.len());
        assert_eq!(short.len(), 8 + 256 + 16);
        assert_eq!(b.decrypt_frame(&short).unwrap(), r#"{"t":"typing"}"#);
        let long = a.encrypt_frame(&format!(r#"{{"t":"msg","body":"{}"}}"#, "y".repeat(300))).unwrap();
        assert_eq!(long.len(), 8 + 512 + 16);
    }

    #[test]
    fn identity_is_bound_to_the_chat() {
        let (_, _, id) = derive_all_keys("alice", "pw").unwrap();
        let (login, _, _) = derive_all_keys("alice", "pw").unwrap();
        let secret = B64.encode(id);
        let public = identity_public(&secret).unwrap();
        assert_ne!(public, public_key_b64(&login), "identity key is not the login key");

        let (a, b) = pair();
        let (bind_a, init_a) = a.binding_b64().unwrap();
        let (bind_b, init_b) = b.binding_b64().unwrap();
        assert_eq!(bind_a, bind_b);
        assert!(init_a && !init_b);
        let sig = identity_sign(&secret, &bind_a, true).unwrap();
        assert!(identity_verify(&public, &bind_b, true, &sig));
        assert!(!identity_verify(&public, &bind_b, false, &sig), "can't be reflected back");

        // Someone in the middle runs two different chats: the signature from one
        // does not verify in the other.
        let (c, _) = pair();
        let (other_binding, _) = c.binding_b64().unwrap();
        assert!(!identity_verify(&public, &other_binding, true, &sig));
        assert_eq!(identity_fingerprint(&public).len(), 19);
    }

    #[test]
    fn tampering_and_replay_are_refused() {
        let (mut a, mut b) = pair();
        let f = a.encrypt_frame("{}").unwrap();
        let mut bad = f.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert_eq!(b.decrypt_frame(&bad), Err(Error::Decrypt));
        assert!(b.decrypt_frame(&f).is_ok());
        assert_eq!(b.decrypt_frame(&f), Err(Error::Replay));
    }
}

#[cfg(test)]
mod bulk_tests {
    use super::*;
    #[test]
    fn file_pieces_fit_and_round_trip() {
        let (mut a, mut b) = (ChatSession::new(), ChatSession::new());
        let (pa, pb) = (a.my_public_b64(), b.my_public_b64());
        a.complete(&pb, true).unwrap();
        b.complete(&pa, false).unwrap();
        let piece = B64.encode(vec![7u8; 32 * 1024]);
        let frame = format!(r#"{{"t":"f-chunk","id":"0123456789abcdef","i":123456,"d":"{piece}"}}"#);
        assert!(a.encrypt_frame(&frame).is_err(), "messages keep their small limit");
        let ct = a.encrypt_bulk_frame(&frame).unwrap();
        assert!(ct.len() < 64 * 1024, "fits one data-channel message: {}", ct.len());
        assert_eq!(b.decrypt_frame(&ct).unwrap(), frame);
        assert!(a.encrypt_bulk_frame(&"x".repeat(MAX_BULK_FRAME + 1)).is_err());
    }
}
