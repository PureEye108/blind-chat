//! Server-side secrets: session tokens, login challenges and sealed match tickets.
//! All keyed by the `SERVER_SECRET` Worker secret. Nothing here is stored in a database.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64U, Engine};
use chacha20poly1305::{aead::Aead, ChaCha20Poly1305, Key, KeyInit, Nonce};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_SECS: u64 = 12 * 3600;
pub const CHALLENGE_SECS: u64 = 120;
pub const TICKET_SECS: u64 = 7 * 24 * 3600;

pub struct Keys {
    mac_key: [u8; 32],
    seal_key: [u8; 32],
}

impl Keys {
    pub fn from_secret(secret: &str) -> Keys {
        let derive = |label: &[u8]| -> [u8; 32] {
            let mut h = Sha256::new();
            h.update(b"blindchat/server/");
            h.update(label);
            h.update(secret.as_bytes());
            h.finalize().into()
        };
        Keys { mac_key: derive(b"mac"), seal_key: derive(b"seal") }
    }

    fn mac(&self, kind: &str, body: &str) -> String {
        let mut m = <HmacSha256 as Mac>::new_from_slice(&self.mac_key).expect("hmac key");
        m.update(kind.as_bytes());
        m.update(b"|");
        m.update(body.as_bytes());
        B64U.encode(m.finalize().into_bytes())
    }

    fn check_mac(&self, kind: &str, body: &str, tag: &str) -> bool {
        let Ok(tag) = B64U.decode(tag) else { return false };
        let mut m = <HmacSha256 as Mac>::new_from_slice(&self.mac_key).expect("hmac key");
        m.update(kind.as_bytes());
        m.update(b"|");
        m.update(body.as_bytes());
        m.verify_slice(&tag).is_ok()
    }

    /// `base64url(username|expiry|epoch).tag`. The epoch is the account's session
    /// counter: "log out everywhere" raises it, which cancels every older token.
    pub fn make_session(&self, username: &str, epoch: u64, now: u64) -> String {
        let body = B64U.encode(format!("{username}|{}|{epoch}", now + SESSION_SECS));
        let tag = self.mac("session", &body);
        format!("{body}.{tag}")
    }

    /// Returns (username, epoch) if the token is genuine and not expired.
    /// The caller must still check the epoch against the account.
    pub fn check_session(&self, token: &str, now: u64) -> Option<(String, u64)> {
        if token.len() > 512 {
            return None;
        }
        let (body, tag) = token.split_once('.')?;
        if !self.check_mac("session", body, tag) {
            return None;
        }
        let raw = String::from_utf8(B64U.decode(body).ok()?).ok()?;
        let mut parts = raw.split('|');
        let user = parts.next()?;
        let exp = parts.next()?.parse::<u64>().ok()?;
        let epoch = match parts.next() {
            Some(e) => e.parse::<u64>().ok()?,
            None => 0, // tokens made before epochs existed
        };
        (exp > now && parts.next().is_none()).then(|| (user.to_string(), epoch))
    }

    /// Opaque key for a rate-limit counter or a used login challenge. Keyed, so the
    /// database never holds a raw IP address, username or challenge.
    pub fn limit_key(&self, kind: &str, id: &str, window: u64) -> String {
        self.mac("limit", &format!("{kind}|{id}|{window}"))
    }

    /// A one-time challenge bound to the username, valid for two minutes.
    pub fn make_challenge(&self, username: &str, now: u64) -> String {
        let mut r = [0u8; 16];
        getrandom::getrandom(&mut r).expect("random");
        let body = format!("{}.{}", now + CHALLENGE_SECS, B64U.encode(r));
        let tag = self.mac(&format!("challenge|{username}"), &body);
        format!("{body}.{tag}")
    }

    pub fn check_challenge(&self, username: &str, challenge: &str, now: u64) -> bool {
        let Some((body, tag)) = challenge.rsplit_once('.') else { return false };
        if !self.check_mac(&format!("challenge|{username}"), body, tag) {
            return false;
        }
        body.split_once('.')
            .and_then(|(exp, _)| exp.parse::<u64>().ok())
            .map(|exp| exp > now)
            .unwrap_or(false)
    }

    /// Seals who-talked-to-whom into an opaque ticket that only the server can open.
    /// Each person gets a ticket naming their partner, used to report or block,
    /// so the server never has to keep a log of matches.
    pub fn seal_ticket(&self, t: &Ticket) -> String {
        let cipher = ChaCha20Poly1305::new(Key::from_slice(&self.seal_key));
        let mut n = [0u8; 12];
        getrandom::getrandom(&mut n).expect("random");
        let pt = serde_json::to_vec(t).expect("json");
        let ct = cipher.encrypt(Nonce::from_slice(&n), pt.as_slice()).expect("seal");
        let mut out = n.to_vec();
        out.extend_from_slice(&ct);
        B64U.encode(out)
    }

    pub fn open_ticket(&self, ticket: &str, now: u64) -> Option<Ticket> {
        let raw = B64U.decode(ticket).ok()?;
        if raw.len() < 12 + 16 {
            return None;
        }
        let cipher = ChaCha20Poly1305::new(Key::from_slice(&self.seal_key));
        let pt = cipher.decrypt(Nonce::from_slice(&raw[..12]), &raw[12..]).ok()?;
        let t: Ticket = serde_json::from_slice(&pt).ok()?;
        (t.exp > now).then_some(t)
    }

    /// Keyed hash of the client IP for the sign-up rate limit (the raw IP is never stored).
    pub fn ip_bucket(&self, ip: &str, hour: u64) -> String {
        self.mac("ip", &format!("{ip}|{hour}"))
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Ticket {
    pub me: String,
    pub partner: String,
    pub mode: String,
    pub exp: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sessions() {
        let k = Keys::from_secret("s3cret");
        let t = k.make_session("alice", 3, 1000);
        assert_eq!(k.check_session(&t, 1001), Some(("alice".to_string(), 3)));
        assert_ne!(k.limit_key("login", "alice", 1), k.limit_key("login", "alice", 2));
        assert!(k.check_session(&t, 1000 + SESSION_SECS + 1).is_none());
        let other = Keys::from_secret("other");
        assert!(other.check_session(&t, 1001).is_none());
        let forged = t.replacen('.', "x.", 1);
        assert!(k.check_session(&forged, 1001).is_none());
    }

    #[test]
    fn challenges() {
        let k = Keys::from_secret("s3cret");
        let c = k.make_challenge("alice", 1000);
        assert!(k.check_challenge("alice", &c, 1050));
        assert!(!k.check_challenge("bob", &c, 1050));
        assert!(!k.check_challenge("alice", &c, 1000 + CHALLENGE_SECS + 1));
    }

    #[test]
    fn tickets() {
        let k = Keys::from_secret("s3cret");
        let t = Ticket { me: "a".into(), partner: "b".into(), mode: "talk".into(), exp: 2000 };
        let s = k.seal_ticket(&t);
        assert_eq!(k.open_ticket(&s, 1000).unwrap().partner, "b");
        assert!(k.open_ticket(&s, 3000).is_none());
        assert!(Keys::from_secret("x").open_ticket(&s, 1000).is_none());
    }
}
