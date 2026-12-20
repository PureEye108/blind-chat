//! Blind Chat server — a Cloudflare Worker written in Rust.
//!
//! Routes:
//!   POST /api/register   {username, publicKey, birthYear, agree}
//!   POST /api/challenge  {username}                       -> {challenge}
//!   POST /api/login      {username, challenge, signature} -> {token}
//!   GET  /api/me                                          (Bearer token)
//!   POST /api/report     {ticket, reason, note}           (Bearer token)
//!   POST /api/block      {ticket}                         (Bearer token)
//!   POST /api/delete     {challenge, signature}           (Bearer token) deletes the account
//!   GET  /api/ice                                         (Bearer token) STUN/TURN servers
//!   POST /api/chat-id/rotate                              (Bearer token) new shareable Chat ID
//!   POST /api/settings   {allowIdRequests}                (Bearer token)
//!   GET  /api/vault, POST /api/vault {blob}               (Bearer token) encrypted contacts
//!   GET  /ws/talk, /ws/date, /ws/direct   WebSocket to the Lobby (token in Sec-WebSocket-Protocol)
//! Everything else is the web app, served from static assets.

mod auth;
mod lobby;

use auth::Keys;
use serde::Deserialize;
use serde_json::{json, Value};
use worker::*;

pub use lobby::Lobby;

pub fn now_secs() -> u64 {
    Date::now().as_millis() / 1000
}

const ALLOWED_ORIGINS: [&str; 3] = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];
const REPORT_REASONS: [&str; 7] = ["harassment", "sexual", "underage", "child_safety", "scam", "hate", "other"];
const AUTO_BAN_REPORTERS: i64 = 3;

/// Shareable Chat ID like "K7Q2-9DXM": 8 characters from an alphabet without look-alikes
/// (no 0/O, 1/I/L). About 40 bits, and every lookup is rate-limited and needs the other
/// person to accept, so guessing IDs gets nowhere.
pub const CHAT_ID_ALPHABET: &[u8] = b"23456789ABCDEFGHJKMNPQRSTUVWXYZ";
pub fn gen_chat_id() -> String {
    let mut out = String::with_capacity(9);
    let mut i = 0;
    while i < 8 {
        let mut b = [0u8; 1];
        getrandom::getrandom(&mut b).expect("random");
        // rejection sampling: 31 * 8 = 248, so values 248..=255 are skipped (no bias)
        if b[0] >= 248 {
            continue;
        }
        if i == 4 {
            out.push('-');
        }
        out.push(CHAT_ID_ALPHABET[(b[0] % 31) as usize] as char);
        i += 1;
    }
    out
}

pub fn valid_chat_id(id: &str) -> bool {
    id.len() == 9
        && id.bytes().enumerate().all(|(i, b)| if i == 4 { b == b'-' } else { CHAT_ID_ALPHABET.contains(&b) })
}

/// Gives the user a fresh, unused Chat ID and returns it.
async fn assign_chat_id(env: &Env, user: &str) -> Result<String> {
    let db = env.d1("DB")?;
    for _ in 0..5 {
        let id = gen_chat_id();
        let res = db
            .prepare("UPDATE users SET chat_id = ?1 WHERE username = ?2")
            .bind(&[id.clone().into(), user.into()])?
            .run()
            .await;
        if res.is_ok() {
            return Ok(id);
        }
    }
    Err(Error::RustError("could not assign chat id".into()))
}

struct Profile {
    banned: bool,
    chat_id: String,
    allow_id_requests: bool,
}

/// Loads the account (None if it no longer exists). Gives it a Chat ID if it has none.
async fn load_profile(env: &Env, user: &str) -> Result<Option<Profile>> {
    let row: Option<Value> = env
        .d1("DB")?
        .prepare("SELECT banned, chat_id, allow_id_requests FROM users WHERE username = ?1")
        .bind(&[user.into()])?
        .first(None)
        .await?;
    let Some(row) = row else { return Ok(None) };
    let banned = row.get("banned").and_then(|v| v.as_f64()).unwrap_or(0.0) > 0.0;
    let allow_id_requests = row.get("allow_id_requests").and_then(|v| v.as_f64()).unwrap_or(1.0) > 0.0;
    let chat_id = match row.get("chat_id").and_then(|v| v.as_str()) {
        Some(c) if !c.is_empty() => c.to_string(),
        _ => assign_chat_id(env, user).await?,
    };
    Ok(Some(Profile { banned, chat_id, allow_id_requests }))
}

fn keys(env: &Env) -> Result<Keys> {
    Ok(Keys::from_secret(&env.secret("SERVER_SECRET")?.to_string()))
}

fn json_resp(v: Value, status: u16) -> Result<Response> {
    Ok(Response::from_json(&v)?.with_status(status))
}

fn err(msg: &str, status: u16) -> Result<Response> {
    json_resp(json!({ "error": msg }), status)
}

fn with_security(mut resp: Response, origin: Option<&str>) -> Result<Response> {
    let h = resp.headers_mut();
    h.set("Cache-Control", "no-store")?;
    h.set("X-Content-Type-Options", "nosniff")?;
    h.set("Referrer-Policy", "no-referrer")?;
    if let Some(o) = origin.filter(|o| ALLOWED_ORIGINS.contains(o)) {
        h.set("Access-Control-Allow-Origin", o)?;
        h.set("Vary", "Origin")?;
        h.set("Access-Control-Allow-Headers", "Content-Type, Authorization")?;
        h.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")?;
    }
    Ok(resp)
}

fn bearer(req: &Request, env: &Env) -> Result<Option<String>> {
    let Some(h) = req.headers().get("Authorization")? else { return Ok(None) };
    let token = h.strip_prefix("Bearer ").unwrap_or("");
    Ok(keys(env)?.check_session(token, now_secs()))
}

/// Days since 1970-01-01 → (year, month, day). (Howard Hinnant's civil_from_days.)
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Age from the birth year alone (the age reached this calendar year), or None if invalid.
/// Someone who turns 18 later this year counts as 18; they also confirm "I'm 18 or older"
/// at sign-up.
pub fn age_from_year(year: i64, today: (i64, u32, u32)) -> Option<i64> {
    (1900..=today.0).contains(&year).then(|| today.0 - year)
}

/// Age in whole years for a "YYYY-MM-DD" birth date, or None if invalid.
#[allow(dead_code)]
pub fn age_on(birth: &str, today: (i64, u32, u32)) -> Option<i64> {
    let mut parts = birth.split('-');
    let y: i64 = parts.next()?.parse().ok()?;
    let m: u32 = parts.next()?.parse().ok()?;
    let d: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1900..=today.0).contains(&y) || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let mut age = today.0 - y;
    if (today.1, today.2) < (m, d) {
        age -= 1;
    }
    Some(age)
}

#[derive(Deserialize)]
struct RegisterBody {
    username: String,
    #[serde(rename = "publicKey")]
    public_key: String,
    #[serde(rename = "birthYear")]
    birth_year: i64,
    agree: bool,
}

#[derive(Deserialize)]
struct LoginBody {
    username: String,
    #[serde(default)]
    challenge: String,
    #[serde(default)]
    signature: String,
}

#[derive(Deserialize)]
struct TicketBody {
    ticket: String,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    note: String,
}

async fn register(mut req: Request, env: &Env) -> Result<Response> {
    let Ok(b) = req.json::<RegisterBody>().await else { return err("Bad request", 400) };
    let Ok(user) = blind_core::normalize_username(&b.username) else {
        return err("Username must be 3-20 characters: letters, numbers or _", 400);
    };
    if !b.agree {
        return err("Please accept the rules to continue", 400);
    }
    let today = civil_from_days((now_secs() / 86_400) as i64);
    match age_from_year(b.birth_year, today) {
        None => return err("Please enter a valid year of birth", 400),
        Some(a) if a < 18 => return err("Blind Chat is only for people aged 18 and over", 403),
        Some(a) if a > 120 => return err("Please enter a valid year of birth", 400),
        _ => {} // the birth year itself is not stored
    }
    if !blind_core::is_valid_public_key(&b.public_key) {
        return err("Bad key", 400);
    }
    let db = env.d1("DB")?;

    // Sign-up rate limit: 5 per hour per IP (keyed hash only).
    let ip = req.headers().get("CF-Connecting-IP")?.unwrap_or_default();
    let hour = now_secs() / 3600;
    let bucket = keys(env)?.ip_bucket(&ip, hour);
    db.prepare("DELETE FROM signup_limits WHERE hour < ?1").bind(&[((hour - 2) as f64).into()])?.run().await?;
    let count: Option<f64> = db
        .prepare("SELECT count FROM signup_limits WHERE bucket = ?1")
        .bind(&[bucket.clone().into()])?
        .first(Some("count"))
        .await?;
    if count.unwrap_or(0.0) >= 5.0 {
        return err("Too many sign-ups from your network. Try again later.", 429);
    }

    let exists: Option<Value> = db
        .prepare("SELECT 1 AS x FROM users WHERE username = ?1")
        .bind(&[user.clone().into()])?
        .first(None)
        .await?;
    if exists.is_some() {
        return err("That username is taken", 409);
    }
    db.prepare("INSERT INTO users (username, public_key, created_at) VALUES (?1, ?2, ?3)")
        .bind(&[user.clone().into(), b.public_key.into(), (now_secs() as f64).into()])?
        .run()
        .await?;
    db.prepare("INSERT INTO signup_limits (bucket, count, hour) VALUES (?1, 1, ?2) ON CONFLICT(bucket) DO UPDATE SET count = count + 1")
        .bind(&[bucket.into(), (hour as f64).into()])?
        .run()
        .await?;
    let chat_id = assign_chat_id(env, &user).await?;
    let token = keys(env)?.make_session(&user, now_secs());
    json_resp(json!({ "token": token, "username": user, "chatId": chat_id }), 201)
}

async fn challenge(mut req: Request, env: &Env) -> Result<Response> {
    let Ok(b) = req.json::<LoginBody>().await else { return err("Bad request", 400) };
    let Ok(user) = blind_core::normalize_username(&b.username) else { return err("Wrong username or password", 401) };
    // Same answer whether or not the user exists: no username probing.
    json_resp(json!({ "challenge": keys(env)?.make_challenge(&user, now_secs()) }), 200)
}

/// Checks a signed challenge for `user`. Returns Ok(true) if valid and not banned.
async fn check_signed(env: &Env, user: &str, challenge: &str, signature: &str) -> Result<std::result::Result<(), (&'static str, u16)>> {
    if !keys(env)?.check_challenge(user, challenge, now_secs()) {
        return Ok(Err(("Login expired, please try again", 401)));
    }
    let row: Option<Value> = env
        .d1("DB")?
        .prepare("SELECT public_key, banned FROM users WHERE username = ?1")
        .bind(&[user.into()])?
        .first(None)
        .await?;
    let Some(row) = row else { return Ok(Err(("Wrong username or password", 401))) };
    let pk = row.get("public_key").and_then(|v| v.as_str()).unwrap_or("");
    if blind_core::verify_login(pk, user, challenge, signature).is_err() {
        return Ok(Err(("Wrong username or password", 401)));
    }
    if row.get("banned").and_then(|v| v.as_f64()).unwrap_or(0.0) > 0.0 {
        return Ok(Err(("This account has been banned for breaking the rules", 403)));
    }
    Ok(Ok(()))
}

async fn login(mut req: Request, env: &Env) -> Result<Response> {
    let Ok(b) = req.json::<LoginBody>().await else { return err("Bad request", 400) };
    let Ok(user) = blind_core::normalize_username(&b.username) else { return err("Wrong username or password", 401) };
    match check_signed(env, &user, &b.challenge, &b.signature).await? {
        Err((m, s)) => err(m, s),
        Ok(()) => json_resp(json!({ "token": keys(env)?.make_session(&user, now_secs()), "username": user }), 200),
    }
}

#[derive(Deserialize)]
struct VaultBody {
    blob: String,
}

/// Largest encrypted contact list we keep (about 150 contacts).
const MAX_VAULT: usize = 32 * 1024;

async fn vault_get(env: &Env, me: &str) -> Result<Response> {
    let blob: Option<String> = env
        .d1("DB")?
        .prepare("SELECT blob FROM vaults WHERE username = ?1")
        .bind(&[me.into()])?
        .first(Some("blob"))
        .await?;
    json_resp(json!({ "blob": blob }), 200)
}

async fn vault_put(mut req: Request, env: &Env, me: &str) -> Result<Response> {
    let Ok(b) = req.json::<VaultBody>().await else { return err("Bad request", 400) };
    if b.blob.len() > MAX_VAULT || !b.blob.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/' || c == b'=') {
        return err("Contact list too large", 400);
    }
    env.d1("DB")?
        .prepare("INSERT INTO vaults (username, blob, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(username) DO UPDATE SET blob = ?2, updated_at = ?3")
        .bind(&[me.into(), b.blob.into(), (now_secs() as f64).into()])?
        .run()
        .await?;
    json_resp(json!({ "ok": true }), 200)
}

#[derive(Deserialize)]
struct SettingsBody {
    #[serde(rename = "allowIdRequests")]
    allow_id_requests: bool,
}

async fn settings(mut req: Request, env: &Env, me: &str) -> Result<Response> {
    let Ok(b) = req.json::<SettingsBody>().await else { return err("Bad request", 400) };
    env.d1("DB")?
        .prepare("UPDATE users SET allow_id_requests = ?1 WHERE username = ?2")
        .bind(&[(if b.allow_id_requests { 1.0 } else { 0.0 }).into(), me.into()])?
        .run()
        .await?;
    json_resp(json!({ "ok": true, "allowIdRequests": b.allow_id_requests }), 200)
}

async fn report(mut req: Request, env: &Env, me: &str) -> Result<Response> {
    let Ok(b) = req.json::<TicketBody>().await else { return err("Bad request", 400) };
    let Some(t) = keys(env)?.open_ticket(&b.ticket, now_secs()) else { return err("This chat can no longer be reported", 400) };
    if t.me != me {
        return err("Not your chat", 403);
    }
    let reason = if REPORT_REASONS.contains(&b.reason.as_str()) { b.reason } else { "other".into() };
    let note: String = b.note.chars().take(500).collect();
    let db = env.d1("DB")?;
    db.prepare("INSERT INTO reports (reporter, reported, mode, reason, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
        .bind(&[me.into(), t.partner.clone().into(), t.mode.into(), reason.clone().into(), note.into(), (now_secs() as f64).into()])?
        .run()
        .await?;
    // Reporting also blocks.
    db.prepare("INSERT OR IGNORE INTO blocks (blocker, blocked, created_at) VALUES (?1, ?2, ?3)")
        .bind(&[me.into(), t.partner.clone().into(), (now_secs() as f64).into()])?
        .run()
        .await?;
    // Automatic ban: an "underage" or "child_safety" report, or 3 different people reporting within 7 days.
    let week_ago = (now_secs() - 7 * 86_400) as f64;
    let n: Option<f64> = db
        .prepare("SELECT COUNT(DISTINCT reporter) AS n FROM reports WHERE reported = ?1 AND created_at > ?2")
        .bind(&[t.partner.clone().into(), week_ago.into()])?
        .first(Some("n"))
        .await?;
    if reason == "underage" || reason == "child_safety" || n.unwrap_or(0.0) as i64 >= AUTO_BAN_REPORTERS {
        db.prepare("UPDATE users SET banned = 1 WHERE username = ?1").bind(&[t.partner.into()])?.run().await?;
    }
    json_resp(json!({ "ok": true }), 200)
}

async fn block(mut req: Request, env: &Env, me: &str) -> Result<Response> {
    let Ok(b) = req.json::<TicketBody>().await else { return err("Bad request", 400) };
    let Some(t) = keys(env)?.open_ticket(&b.ticket, now_secs()) else { return err("This chat can no longer be blocked", 400) };
    if t.me != me {
        return err("Not your chat", 403);
    }
    env.d1("DB")?
        .prepare("INSERT OR IGNORE INTO blocks (blocker, blocked, created_at) VALUES (?1, ?2, ?3)")
        .bind(&[me.into(), t.partner.into(), (now_secs() as f64).into()])?
        .run()
        .await?;
    json_resp(json!({ "ok": true }), 200)
}

async fn delete_account(mut req: Request, env: &Env, me: &str) -> Result<Response> {
    let Ok(b) = req.json::<LoginBody>().await else { return err("Bad request", 400) };
    if let Err((m, s)) = check_signed(env, me, &b.challenge, &b.signature).await? {
        return err(m, s);
    }
    let db = env.d1("DB")?;
    db.prepare("DELETE FROM users WHERE username = ?1").bind(&[me.into()])?.run().await?;
    db.prepare("DELETE FROM blocks WHERE blocker = ?1").bind(&[me.into()])?.run().await?;
    db.prepare("DELETE FROM vaults WHERE username = ?1").bind(&[me.into()])?.run().await?;
    json_resp(json!({ "ok": true }), 200)
}

/// ICE servers for WebRTC. Free Cloudflare STUN always; Cloudflare TURN (hides IPs,
/// first 1,000 GB/month free) only if TURN_KEY_ID and TURN_KEY_TOKEN are configured.
async fn ice(env: &Env) -> Result<Response> {
    let stun = json!({ "urls": ["stun:stun.cloudflare.com:3478"] });
    let (Ok(id), Ok(tok)) = (env.var("TURN_KEY_ID"), env.secret("TURN_KEY_TOKEN")) else {
        return json_resp(json!({ "iceServers": [stun], "turn": false }), 200);
    };
    let id = id.to_string();
    if id.is_empty() {
        return json_resp(json!({ "iceServers": [stun], "turn": false }), 200);
    }
    let mut init = RequestInit::new();
    init.with_method(Method::Post);
    let h = Headers::new();
    h.set("Authorization", &format!("Bearer {}", tok.to_string()))?;
    h.set("Content-Type", "application/json")?;
    init.with_headers(h);
    init.with_body(Some(r#"{"ttl":3600}"#.into()));
    let url = format!("https://rtc.live.cloudflare.com/v1/turn/keys/{id}/credentials/generate-ice-servers");
    match Fetch::Request(Request::new_with_init(&url, &init)?).send().await {
        Ok(mut r) if r.status_code() < 300 => {
            let v: Value = r.json().await?;
            json_resp(json!({ "iceServers": v.get("iceServers").cloned().unwrap_or(json!([stun])), "turn": true }), 200)
        }
        _ => json_resp(json!({ "iceServers": [stun], "turn": false }), 200),
    }
}

async fn websocket(req: Request, env: &Env, mode: &str) -> Result<Response> {
    if req.headers().get("Upgrade")?.as_deref() != Some("websocket") {
        return err("Expected WebSocket", 426);
    }
    // Browsers can't set headers on WebSockets, so the token rides in the subprotocol list:
    // new WebSocket(url, ["blindchat", token])
    let protos = req.headers().get("Sec-WebSocket-Protocol")?.unwrap_or_default();
    let token = protos.split(',').map(str::trim).find(|p| *p != "blindchat").unwrap_or("");
    let Some(user) = keys(env)?.check_session(token, now_secs()) else { return err("Please log in again", 401) };
    let profile = match load_profile(env, &user).await? {
        None => return err("Please log in again", 401),
        Some(p) if p.banned => return err("This account has been banned", 403),
        Some(p) => p,
    };
    let mut fwd = Request::new_with_init(
        req.url()?.as_str(),
        RequestInit::new().with_method(Method::Get).with_headers(req.headers().clone()),
    )?;
    fwd.headers_mut()?.set("X-Blind-User", &user)?;
    fwd.headers_mut()?.set("X-Blind-Mode", mode)?;
    fwd.headers_mut()?.set("X-Blind-ChatId", &profile.chat_id)?;
    fwd.headers_mut()?.set("X-Blind-Allow", if profile.allow_id_requests { "1" } else { "0" })?;
    let stub = env.durable_object("LOBBY")?.id_from_name(mode)?.get_stub()?;
    stub.fetch_with_request(fwd).await
}

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let origin = req.headers().get("Origin")?;
    let path = req.path();
    let method = req.method();

    if path == "/ws/talk" || path == "/ws/date" || path == "/ws/direct" {
        return websocket(req, &env, &path[4..]).await; // WebSocket responses pass through untouched
    }
    if method == Method::Options && path.starts_with("/api/") {
        return with_security(Response::empty()?.with_status(204), origin.as_deref());
    }
    let resp = match (method, path.as_str()) {
        (Method::Post, "/api/register") => register(req, &env).await,
        (Method::Post, "/api/challenge") => challenge(req, &env).await,
        (Method::Post, "/api/login") => login(req, &env).await,
        (m, p) if p.starts_with("/api/") => match bearer(&req, &env)? {
            None => err("Please log in again", 401),
            Some(me) => match (m, p) {
                (Method::Get, "/api/me") => match load_profile(&env, &me).await? {
                    None => err("Please log in again", 401),
                    Some(p) if p.banned => err("This account has been banned", 403),
                    Some(p) => json_resp(json!({ "username": me, "chatId": p.chat_id, "allowIdRequests": p.allow_id_requests }), 200),
                },
                (Method::Post, "/api/chat-id/rotate") => {
                    let id = assign_chat_id(&env, &me).await?;
                    json_resp(json!({ "chatId": id }), 200)
                }
                (Method::Post, "/api/settings") => settings(req, &env, &me).await,
                (Method::Get, "/api/vault") => vault_get(&env, &me).await,
                (Method::Post, "/api/vault") => vault_put(req, &env, &me).await,
                (Method::Post, "/api/report") => report(req, &env, &me).await,
                (Method::Post, "/api/block") => block(req, &env, &me).await,
                (Method::Post, "/api/delete") => delete_account(req, &env, &me).await,
                (Method::Get, "/api/ice") => ice(&env).await,
                (Method::Get, "/api/around") => {
                    let url = req.url()?;
                    let mode = url.query_pairs().find(|(k, _)| k == "mode").map(|(_, v)| v.to_string()).unwrap_or_default();
                    if mode != "talk" {
                        return with_security(err("Not available for this mode", 400)?, origin.as_deref());
                    }
                    let stub = env.durable_object("LOBBY")?.id_from_name(&mode)?.get_stub()?;
                    let mut r = stub.fetch_with_str("https://lobby/around").await?;
                    let v: Value = r.json().await?;
                    json_resp(v, 200)
                }
                _ => err("Not found", 404),
            },
        },
        _ => err("Not found", 404),
    };
    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            console_error!("error: {e}");
            json_resp(json!({ "error": "Server error, please try again" }), 500)?
        }
    };
    with_security(resp, origin.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ages() {
        let today = (2026, 12, 19);
        assert_eq!(age_on("2008-12-19", today), Some(18));
        assert_eq!(age_on("2008-12-20", today), Some(17));
        assert_eq!(age_on("1990-01-01", today), Some(36));
        assert_eq!(age_on("2008-13-01", today), None);
        assert_eq!(age_on("abc", today), None);
    }

    #[test]
    fn years() {
        let today = (2026, 12, 20);
        assert_eq!(age_from_year(2008, today), Some(18));
        assert_eq!(age_from_year(2009, today), Some(17));
        assert_eq!(age_from_year(2030, today), None);
        assert_eq!(age_from_year(1850, today), None);
    }

    #[test]
    fn chat_ids() {
        for _ in 0..200 {
            let id = gen_chat_id();
            assert!(valid_chat_id(&id), "{id}");
        }
        assert!(!valid_chat_id("K7Q2-9DX0"));
        assert!(!valid_chat_id("k7q2-9dxm"));
        assert!(!valid_chat_id("K7Q29DXM"));
    }

    #[test]
    fn civil() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_806), (2026, 12, 19));
    }
}
