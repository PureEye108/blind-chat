//! Guest mode: chat without an account. A guest picks a name (or gets a random one)
//! and confirms they are 18 or over. Nothing is kept: the guest row is deleted when
//! they leave, and in any case when the 12-hour session runs out.
//! Inside the server a guest's name starts with "~", so it can never be mistaken
//! for an account.

use crate::{err, json_resp, keys, now_secs, within_limit};
use serde::Deserialize;
use serde_json::{json, Value};
use worker::*;

pub const PREFIX: char = '~';

pub fn is_guest(user: &str) -> bool {
    user.starts_with(PREFIX)
}

/// Things that need an account: they keep something about you between visits.
pub fn blocked_path(path: &str) -> bool {
    matches!(
        path,
        "/api/vault" | "/api/mailbox" | "/api/mail" | "/api/mail/key" | "/api/inbox" | "/api/mail/ack"
            | "/api/chat-id/rotate" | "/api/settings" | "/api/delete" | "/api/logout-all"
    )
}

pub const NEED_ACCOUNT: &str = "Guests can't use this. Make a free account to keep contacts, get a Chat ID and receive offline messages.";

const ADJ: [&str; 24] = [
    "quiet", "gentle", "brave", "calm", "lucky", "sunny", "misty", "silver", "golden", "kind", "swift", "shy",
    "bright", "cosy", "wild", "happy", "sleepy", "clever", "humble", "jolly", "lone", "soft", "bold", "warm",
];
const ANIMAL: [&str; 24] = [
    "fox", "owl", "otter", "panda", "tiger", "koala", "heron", "lynx", "robin", "whale", "deer", "crane",
    "wolf", "seal", "finch", "hare", "moth", "swan", "yak", "bee", "crow", "lark", "mole", "newt",
];

fn random_name() -> String {
    let mut r = [0u8; 3];
    getrandom::getrandom(&mut r).expect("random");
    format!("{}_{}_{}", ADJ[r[0] as usize % ADJ.len()], ANIMAL[r[1] as usize % ANIMAL.len()], 10 + r[2] as usize % 90)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartBody {
    #[serde(default)]
    name: String,
    birth_year: i64,
    agree: bool,
}

pub async fn start(mut req: Request, env: &Env) -> Result<Response> {
    let Ok(b) = req.json::<StartBody>().await else { return err("Bad request", 400) };
    if !b.agree {
        return err("Please accept the rules to continue", 400);
    }
    let today = crate::civil_from_days((now_secs() / 86_400) as i64);
    match crate::age_from_year(b.birth_year, today) {
        None => return err("Please enter a valid year of birth", 400),
        Some(a) if a < 18 => return err("Blind Chat is only for people aged 18 and over", 403),
        Some(a) if a > 120 => return err("Please enter a valid year of birth", 400),
        _ => {} // the birth year is not stored
    }
    let ip = crate::client_ip(&req);
    let ip_key = keys(env)?.limit_key("guest-ip", &ip, 0);
    let db = env.d1("DB")?;
    let now = now_secs();
    let banned: Option<f64> = db
        .prepare("SELECT until FROM guest_bans WHERE ip_key = ?1 AND until > ?2")
        .bind(&[ip_key.clone().into(), (now as f64).into()])?
        .first(Some("until"))
        .await?;
    if banned.is_some() {
        return err("Guest chat is paused for your network after a report. You can still make an account.", 403);
    }
    if !within_limit(env, "guest-start", &ip, 15, 3600).await? {
        return err("Too many guest sessions from your network. Try again later.", 429);
    }
    let picked = b.name.trim();
    let mut tries = if picked.is_empty() { 6 } else { 1 };
    let mut name = String::new();
    while tries > 0 {
        tries -= 1;
        let candidate = if picked.is_empty() {
            random_name()
        } else {
            match blind_core::normalize_username(picked) {
                Ok(n) => n,
                Err(_) => return err("Name must be 3-20 characters: letters, numbers or _", 400),
            }
        };
        // Not someone's account name, and not a guest who is here right now.
        let taken: Option<Value> = db
            .prepare("SELECT 1 AS x FROM users WHERE username = ?1 UNION ALL SELECT 1 AS x FROM guests WHERE name = ?2 AND created_at > ?3")
            .bind(&[candidate.clone().into(), format!("{PREFIX}{candidate}").into(), ((now - crate::auth::SESSION_SECS) as f64).into()])?
            .first(None)
            .await?;
        if taken.is_none() {
            name = candidate;
            break;
        }
    }
    if name.is_empty() {
        return err("That name is taken right now. Try another one, or a random name.", 409);
    }
    let internal = format!("{PREFIX}{name}");
    db.prepare("INSERT OR REPLACE INTO guests (name, ip_key, created_at) VALUES (?1, ?2, ?3)")
        .bind(&[internal.clone().into(), ip_key.into(), (now as f64).into()])?
        .run()
        .await?;
    let token = keys(env)?.make_session(&internal, 0, now);
    json_resp(json!({ "token": token, "username": internal, "name": name, "guest": true }), 201)
}

#[derive(Deserialize)]
struct EndBody {
    #[serde(default)]
    token: String,
}

/// Ends a guest session: the name is freed and nothing about it is kept.
/// Takes the token in the body too, so it works from navigator.sendBeacon when the tab closes.
pub async fn end(mut req: Request, env: &Env) -> Result<Response> {
    let header = req.headers().get("Authorization")?.unwrap_or_default();
    let mut token = header.strip_prefix("Bearer ").unwrap_or("").to_string();
    if token.is_empty() {
        let text = req.text().await.unwrap_or_default();
        token = serde_json::from_str::<EndBody>(&text).map(|b| b.token).unwrap_or(text);
    }
    if let Some((user, _)) = keys(env)?.check_session(token.trim(), now_secs()) {
        if is_guest(&user) {
            remove(env, &user).await?;
        }
    }
    json_resp(json!({ "ok": true }), 200)
}

pub async fn remove(env: &Env, user: &str) -> Result<()> {
    let db = env.d1("DB")?;
    db.prepare("DELETE FROM guests WHERE name = ?1").bind(&[user.into()])?.run().await?;
    db.prepare("DELETE FROM blocks WHERE blocker = ?1").bind(&[user.into()])?.run().await?;
    Ok(())
}

/// Is this guest session still open?
pub async fn alive(env: &Env, user: &str) -> Result<bool> {
    let row: Option<Value> = env
        .d1("DB")?
        .prepare("SELECT 1 AS x FROM guests WHERE name = ?1 AND created_at > ?2")
        .bind(&[user.into(), ((now_secs() - crate::auth::SESSION_SECS) as f64).into()])?
        .first(None)
        .await?;
    Ok(row.is_some())
}

/// A report about a guest ends their session at once, and their network can't start
/// a new guest session for a day.
pub async fn reported(env: &Env, user: &str) -> Result<()> {
    let db = env.d1("DB")?;
    let key: Option<String> = db
        .prepare("SELECT ip_key FROM guests WHERE name = ?1")
        .bind(&[user.into()])?
        .first(Some("ip_key"))
        .await?;
    if let Some(k) = key {
        db.prepare("INSERT OR REPLACE INTO guest_bans (ip_key, until) VALUES (?1, ?2)")
            .bind(&[k.into(), ((now_secs() + 86_400) as f64).into()])?
            .run()
            .await?;
    }
    remove(env, user).await
}

/// Daily clean-up: guests whose session ran out, and bans that ended.
pub async fn sweep(env: &Env) -> Result<()> {
    let db = env.d1("DB")?;
    let cutoff = (now_secs() - crate::auth::SESSION_SECS) as f64;
    db.prepare("DELETE FROM blocks WHERE blocker IN (SELECT name FROM guests WHERE created_at < ?1)").bind(&[cutoff.into()])?.run().await?;
    db.prepare("DELETE FROM guests WHERE created_at < ?1").bind(&[cutoff.into()])?.run().await?;
    db.prepare("DELETE FROM blocks WHERE blocker LIKE '~%' AND blocker NOT IN (SELECT name FROM guests)").run().await?;
    db.prepare("DELETE FROM guest_bans WHERE until < ?1").bind(&[(now_secs() as f64).into()])?.run().await?;
    Ok(())
}
