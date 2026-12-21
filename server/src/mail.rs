//! Offline messages ("mailbox"). Each person chooses whether to accept them, for how many
//! days they're kept (1-15) and how many a day they accept (1-100). Messages are sealed on
//! the sender's device to the recipient's mailbox key; the server can't read them and
//! deletes them once fetched, or when they expire.

use crate::{err, json_resp, now_secs};
use serde::Deserialize;
use serde_json::{json, Value};
use worker::*;

pub const MAX_DAYS: i64 = 15;
pub const MAX_DAILY: i64 = 100;
/// Most messages one sender can have waiting for one person.
const MAX_PENDING_FROM_ONE: i64 = 20;
const MAX_BLOB: usize = 6000;

fn b64ish(s: &str) -> bool {
    s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/' || c == b'=')
}

#[derive(Deserialize)]
pub struct MailSettings {
    on: bool,
    #[serde(default)]
    days: i64,
    #[serde(default)]
    daily: i64,
    #[serde(default, rename = "pub")]
    public: String,
}

pub async fn settings(mut req: Request, env: &Env, me: &str) -> Result<Response> {
    let Ok(b) = req.json::<MailSettings>().await else { return err("Bad request", 400) };
    let days = b.days.clamp(1, MAX_DAYS);
    let daily = b.daily.clamp(1, MAX_DAILY);
    if b.on && (b.public.len() != 44 || !b64ish(&b.public)) {
        return err("Bad key", 400);
    }
    let db = env.d1("DB")?;
    db.prepare("UPDATE users SET mailbox_on = ?1, mailbox_days = ?2, mailbox_daily = ?3, mailbox_pub = ?4 WHERE username = ?5")
        .bind(&[(if b.on { 1.0 } else { 0.0 }).into(), (days as f64).into(), (daily as f64).into(), b.public.into(), me.into()])?
        .run()
        .await?;
    if !b.on {
        // Turning it off deletes everything waiting.
        db.prepare("DELETE FROM mail WHERE to_user = ?1").bind(&[me.into()])?.run().await?;
    }
    json_resp(json!({ "ok": true, "on": b.on, "days": days, "daily": daily }), 200)
}

/// Settings for /api/me.
pub async fn my_settings(env: &Env, me: &str) -> Result<Value> {
    let row: Option<Value> = env
        .d1("DB")?
        .prepare("SELECT mailbox_on, mailbox_days, mailbox_daily FROM users WHERE username = ?1")
        .bind(&[me.into()])?
        .first(None)
        .await?;
    let g = |k: &str, d: f64| row.as_ref().and_then(|r| r.get(k)).and_then(|v| v.as_f64()).unwrap_or(d) as i64;
    Ok(json!({ "on": g("mailbox_on", 0.0) > 0, "days": g("mailbox_days", 7.0), "daily": g("mailbox_daily", 50.0) }))
}

/// Resolves a username or Chat ID to someone who accepts offline messages from `me`.
/// One answer for "no such person", "not accepting" and "blocked", so nothing leaks.
async fn recipient(env: &Env, me: &str, to: &str) -> Result<Option<(String, String, i64, i64)>> {
    let to = to.trim();
    let db = env.d1("DB")?;
    let row: Option<Value> = if crate::valid_chat_id(&to.to_ascii_uppercase()) {
        db.prepare("SELECT username, mailbox_on, mailbox_pub, mailbox_days, mailbox_daily, banned, allow_id_requests FROM users WHERE chat_id = ?1")
            .bind(&[to.to_ascii_uppercase().into()])?
            .first(None)
            .await?
    } else {
        let Ok(u) = blind_core::normalize_username(to) else { return Ok(None) };
        db.prepare("SELECT username, mailbox_on, mailbox_pub, mailbox_days, mailbox_daily, banned, allow_id_requests FROM users WHERE username = ?1")
            .bind(&[u.into()])?
            .first(None)
            .await?
    };
    let Some(r) = row else { return Ok(None) };
    let num = |k: &str| r.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0) as i64;
    let user = r.get("username").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let public = r.get("mailbox_pub").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let by_id = crate::valid_chat_id(&to.to_ascii_uppercase());
    if user.is_empty() || user == me || num("mailbox_on") == 0 || num("banned") != 0 || public.len() != 44 || (by_id && num("allow_id_requests") == 0) {
        return Ok(None);
    }
    let blocked: Option<Value> = db
        .prepare("SELECT 1 AS x FROM blocks WHERE (blocker=?1 AND blocked=?2) OR (blocker=?2 AND blocked=?1) LIMIT 1")
        .bind(&[me.into(), user.clone().into()])?
        .first(None)
        .await?;
    if blocked.is_some() {
        return Ok(None);
    }
    Ok(Some((user, public, num("mailbox_days").clamp(1, MAX_DAYS), num("mailbox_daily").clamp(1, MAX_DAILY))))
}

const NOT_ACCEPTING: &str = "They don't accept offline messages (or the name is wrong).";

pub async fn key(req: Request, env: &Env, me: &str) -> Result<Response> {
    let url = req.url()?;
    let to = url.query_pairs().find(|(k, _)| k == "to").map(|(_, v)| v.to_string()).unwrap_or_default();
    match recipient(env, me, &to).await? {
        Some((user, public, _, _)) => json_resp(json!({ "to": user, "pub": public }), 200),
        None => err(NOT_ACCEPTING, 404),
    }
}

#[derive(Deserialize)]
pub struct SendBody {
    to: String,
    blob: String,
}

pub async fn send(mut req: Request, env: &Env, me: &str) -> Result<Response> {
    let Ok(b) = req.json::<SendBody>().await else { return err("Bad request", 400) };
    if b.blob.len() > MAX_BLOB || b.blob.len() < 80 || !b64ish(&b.blob) {
        return err("Message too large", 400);
    }
    let Some((user, _, days, daily)) = recipient(env, me, &b.to).await? else { return err(NOT_ACCEPTING, 404) };
    let db = env.d1("DB")?;
    let now = now_secs() as f64;
    let today: Option<Value> = db
        .prepare("SELECT COUNT(*) AS n, SUM(from_user = ?2) AS mine FROM mail WHERE to_user = ?1 AND created_at > ?3")
        .bind(&[user.clone().into(), me.into(), (now - 86_400.0).into()])?
        .first(None)
        .await?;
    let n = today.as_ref().and_then(|r| r.get("n")).and_then(|v| v.as_f64()).unwrap_or(0.0) as i64;
    if n >= daily {
        return err("Their inbox is full for today. Try again tomorrow.", 429);
    }
    let pending: Option<Value> = db
        .prepare("SELECT COUNT(*) AS n FROM mail WHERE to_user = ?1 AND from_user = ?2")
        .bind(&[user.clone().into(), me.into()])?
        .first(None)
        .await?;
    if pending.and_then(|r| r.get("n").and_then(|v| v.as_f64())).unwrap_or(0.0) as i64 >= MAX_PENDING_FROM_ONE {
        return err("They haven't read your earlier messages yet. Wait until they do.", 429);
    }
    db.prepare("INSERT INTO mail (to_user, from_user, blob, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)")
        .bind(&[user.clone().into(), me.into(), b.blob.into(), now.into(), (now + (days * 86_400) as f64).into()])?
        .run()
        .await?;
    json_resp(json!({ "ok": true, "to": user, "days": days }), 200)
}

pub async fn inbox(env: &Env, me: &str) -> Result<Response> {
    let rows = env
        .d1("DB")?
        .prepare("SELECT id, from_user, blob, created_at FROM mail WHERE to_user = ?1 AND expires_at > ?2 ORDER BY id LIMIT 200")
        .bind(&[me.into(), (now_secs() as f64).into()])?
        .all()
        .await?
        .results::<Value>()?;
    let list: Vec<Value> = rows
        .iter()
        .map(|r| json!({ "id": r.get("id"), "from": r.get("from_user"), "blob": r.get("blob"), "at": r.get("created_at") }))
        .collect();
    json_resp(json!({ "messages": list }), 200)
}

#[derive(Deserialize)]
pub struct AckBody {
    ids: Vec<i64>,
}

/// Deletes fetched messages for good.
pub async fn ack(mut req: Request, env: &Env, me: &str) -> Result<Response> {
    let Ok(b) = req.json::<AckBody>().await else { return err("Bad request", 400) };
    let ids: Vec<String> = b.ids.iter().take(200).map(|i| i.to_string()).collect();
    if ids.is_empty() {
        return json_resp(json!({ "ok": true }), 200);
    }
    // ids are integers, so joining them is safe.
    let q = format!("DELETE FROM mail WHERE to_user = ?1 AND id IN ({})", ids.join(","));
    env.d1("DB")?.prepare(&q).bind(&[me.into()])?.run().await?;
    json_resp(json!({ "ok": true }), 200)
}

/// Daily clean-up (cron): expired messages.
pub async fn sweep(env: &Env) -> Result<()> {
    env.d1("DB")?
        .prepare("DELETE FROM mail WHERE expires_at <= ?1")
        .bind(&[(now_secs() as f64).into()])?
        .run()
        .await?;
    Ok(())
}
