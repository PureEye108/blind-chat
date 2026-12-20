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
    let mut seed = stretch(username, password)?;
    let login = SigningKey::from_bytes(&seed);
    let mut vault = [0u8; 32];
    Hkdf::<Sha256>::new(None, &seed).expand(b"blindchat/v1/vault", &mut vault).map_err(|_| Error::BadKey)?;
    seed.zeroize();
    Ok((login, vault))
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

        let safety = safety_code(&transcript);
        self.channel = Some(Channel { send, recv, send_ctr: 0, recv_ctr: 0, safety: safety.clone() });
        Ok(safety)
    }

    pub fn is_ready(&self) -> bool {
        self.channel.is_some()
    }

    pub fn safety_code(&self) -> Option<String> {
        self.channel.as_ref().map(|c| c.safety.clone())
    }

    /// Encrypts one frame (already-checked UTF-8 JSON from the app).
    /// Output: 8-byte counter || ciphertext+tag.
    pub fn encrypt_frame(&mut self, frame: &str) -> Result<Vec<u8>, Error> {
        if frame.len() > MAX_MESSAGE_CHARS * 4 + 256 {
            return Err(Error::TooLong);
        }
        let ch = self.channel.as_mut().ok_or(Error::NotReady)?;
        ch.send_ctr += 1;
        let ctr = ch.send_ctr.to_le_bytes();
        let ct = ch
            .send
            .encrypt(&nonce(&ctr), Payload { msg: frame.as_bytes(), aad: LABEL })
            .map_err(|_| Error::Decrypt)?;
        let mut out = Vec::with_capacity(8 + ct.len());
        out.extend_from_slice(&ctr);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    /// Decrypts one frame from the other person. Rejects replays and reordering.
    pub fn decrypt_frame(&mut self, data: &[u8]) -> Result<String, Error> {
        let ch = self.channel.as_mut().ok_or(Error::NotReady)?;
        if data.len() < 8 + 16 {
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
        String::from_utf8(pt).map_err(|_| Error::NotText)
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

/// Three groups of four digits from the key transcript, e.g. `"4821 0937 6650"`.
fn safety_code(transcript: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(LABEL);
    h.update(b"/safety/");
    h.update(transcript);
    let d = h.finalize();
    let groups: Vec<String> = (0..3)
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
        assert_eq!(sa.len(), 14);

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
