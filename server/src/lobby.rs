//! The Lobby Durable Object: one per mode ("talk", "date").
//!
//! It pairs people who are waiting, passes WebRTC signals and one-time public keys
//! between the pair, and (only in "hide my IP" mode, or when P2P fails) forwards
//! end-to-end encrypted bytes it cannot read.
//!
//! All state lives in each WebSocket's *attachment* so the object can hibernate
//! (no cost while idle) and wake up without losing anything. Nothing is written to disk.

use crate::auth::{Keys, Ticket, TICKET_SECS};
use crate::now_secs;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use worker::*;

/// Largest WebSocket frame we accept from a client (encrypted message + overhead).
const MAX_FRAME: usize = 8 * 1024;
const GENDERS: [&str; 3] = ["woman", "man", "nonbinary"];

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
pub struct Conn {
    /// Random id for this connection (also its hibernation tag).
    pub id: String,
    pub user: String,
    #[serde(default)]
    pub mode: String,
    /// idle | waiting | paired
    pub state: String,
    #[serde(default)]
    pub cell: Option<String>,
    #[serde(default)]
    pub widened: bool,
    #[serde(default)]
    pub gender: Option<String>,
    #[serde(default)]
    pub seek: Vec<String>,
    #[serde(default)]
    pub pubkey: String,
    #[serde(default)]
    pub partner: Option<String>,
    /// Set when both sides went peer-to-peer; closing then doesn't alert the partner.
    #[serde(default)]
    pub p2p: bool,
    #[serde(default)]
    pub since: u64,
    // ---- Find-by-ID ("direct" lobby) ----
    /// This person's shareable Chat ID.
    #[serde(default)]
    pub chat_id: String,
    /// Whether they accept requests by Chat ID.
    #[serde(default)]
    pub allow: bool,
    /// Caller: the connection being called.
    #[serde(default)]
    pub target: Option<String>,
    /// Listener: the connection currently calling us.
    #[serde(default)]
    pub ringing: Option<String>,
    /// Caller: times of recent calls (rate limit).
    #[serde(default)]
    pub calls: Vec<u64>,
    // ---- Languages ----
    /// Random display name for this connection, e.g. "Quiet Fox 42". Never the username.
    #[serde(default)]
    pub alias: String,
    /// Languages this person can chat in (BCP-47 codes like "en", "vi", "zh-Hant").
    #[serde(default)]
    pub langs: Vec<String>,
    /// Happy to chat across languages using on-device machine translation.
    #[serde(default)]
    pub translate: bool,
    /// Drawn avatar code ("p:fox" or "c:213042"); never an image.
    #[serde(default)]
    pub avatar: String,
}

/// Accepts only the short avatar codes the app draws itself.
fn clean_avatar(v: Option<&Value>) -> String {
    let s = v.and_then(|v| v.as_str()).unwrap_or("");
    let ok = match s.split_once(':') {
        Some(("p", name)) => (2..=10).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_lowercase()),
        Some(("c", digits)) => digits.len() == 6 && digits.bytes().all(|b| b.is_ascii_digit()),
        _ => false,
    };
    if ok { s.to_string() } else { String::new() }
}

const ADJ: [&str; 24] = ["Quiet", "Amber", "Silver", "Velvet", "Hidden", "Gentle", "Lunar", "Misty", "Paper", "Indigo", "Dusky", "Calm",
    "Wild", "Hollow", "Bright", "Soft", "Silent", "Golden", "Shadow", "Crimson", "Frost", "Cobalt", "Ivory", "Smoky"];
const NOUN: [&str; 24] = ["Fox", "Owl", "Moth", "Heron", "Otter", "Lynx", "Wren", "Comet", "Willow", "Harbor", "Lantern", "River",
    "Ember", "Raven", "Maple", "Cedar", "Falcon", "Panda", "Tiger", "Lotus", "Koi", "Crane", "Orchid", "Sparrow"];

fn random_alias() -> String {
    let mut b = [0u8; 3];
    getrandom::getrandom(&mut b).expect("random");
    format!("{} {} {:02}", ADJ[b[0] as usize % ADJ.len()], NOUN[b[1] as usize % NOUN.len()], b[2] % 100)
}

/// Keeps up to 5 well-formed language codes.
fn clean_langs(v: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = v
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str())
                .filter(|s| {
                    let mut p = s.split('-');
                    let main = p.next().unwrap_or("");
                    (2..=3).contains(&main.len())
                        && main.bytes().all(|b| b.is_ascii_lowercase())
                        && p.all(|r| (2..=4).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_alphanumeric()))
                })
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    out.dedup();
    out.truncate(5);
    out
}

fn share_lang(a: &Conn, b: &Conn) -> bool {
    a.langs.is_empty() || b.langs.is_empty() || a.langs.iter().any(|l| b.langs.contains(l))
}

/// At most this many calls per person per 10 minutes.
const MAX_CALLS: usize = 10;

#[durable_object]
pub struct Lobby {
    state: State,
    env: Env,
    /// Bytes each connection has sent through the relay. Files are meant to go
    /// device-to-device; this keeps the relay from being used to move huge files.
    relay_used: std::cell::RefCell<std::collections::HashMap<String, usize>>,
}

/// Most a single connection may send through the relay (text and files together).
const RELAY_BUDGET: usize = 128 * 1024 * 1024;

fn rand_id() -> String {
    let mut b = [0u8; 12];
    getrandom::getrandom(&mut b).expect("random");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn send(ws: &WebSocket, v: Value) {
    let _ = ws.send_with_str(v.to_string());
}

impl Lobby {
    fn conn(ws: &WebSocket) -> Option<Conn> {
        ws.deserialize_attachment::<Conn>().ok().flatten()
    }

    fn save(ws: &WebSocket, c: &Conn) {
        let _ = ws.serialize_attachment(c);
    }

    fn by_id(&self, id: &str) -> Option<WebSocket> {
        self.state.get_websockets_with_tag(id).into_iter().next()
    }

    fn keys(&self) -> Result<Keys> {
        Ok(Keys::from_secret(&self.env.secret("SERVER_SECRET")?.to_string()))
    }

    async fn blocked(&self, a: &str, b: &str) -> bool {
        let Ok(db) = self.env.d1("DB") else { return false };
        let q = db
            .prepare("SELECT 1 AS x FROM blocks WHERE (blocker=?1 AND blocked=?2) OR (blocker=?2 AND blocked=?1) LIMIT 1")
            .bind(&[a.into(), b.into()]);
        match q {
            Ok(q) => matches!(q.first::<Value>(None).await, Ok(Some(_))),
            Err(_) => false,
        }
    }

    fn compatible(&self, mode: &str, a: &Conn, b: &Conn) -> bool {
        if a.user == b.user {
            return false;
        }
        // Same language, or both happy to use translation.
        if !share_lang(a, b) && !(a.translate && b.translate) {
            return false;
        }
        if mode == "date" {
            let (Some(ga), Some(gb)) = (&a.gender, &b.gender) else { return false };
            if !a.seek.contains(gb) || !b.seek.contains(ga) {
                return false;
            }
        }
        // Area: both shared a location → must match, unless either has widened.
        match (&a.cell, &b.cell) {
            (Some(x), Some(y)) if x != y => a.widened || b.widened,
            _ => true,
        }
    }

    /// Pairs two people and sends each the other's one-time public key and a sealed ticket.
    /// `a` becomes the WebRTC initiator.
    fn pair(&self, ws_a: &WebSocket, a: &mut Conn, ws_b: &WebSocket, b: &mut Conn, mode: &str, near: bool) -> Result<()> {
        let keys = self.keys()?;
        let exp = now_secs() + TICKET_SECS;
        for c in [&mut *a, &mut *b] {
            c.state = "paired".into();
            c.target = None;
            c.ringing = None;
        }
        a.partner = Some(b.id.clone());
        b.partner = Some(a.id.clone());
        Lobby::save(ws_a, a);
        Lobby::save(ws_b, b);
        let t_a = keys.seal_ticket(&Ticket { me: a.user.clone(), partner: b.user.clone(), mode: mode.into(), exp });
        let t_b = keys.seal_ticket(&Ticket { me: b.user.clone(), partner: a.user.clone(), mode: mode.into(), exp });
        // In direct mode both already know each other's Chat ID; elsewhere nobody learns it.
        let (id_a, id_b) = if mode == "direct" { (json!(a.chat_id), json!(b.chat_id)) } else { (Value::Null, Value::Null) };
        send(ws_a, json!({"t":"matched","initiator":true,"peer_pub":b.pubkey,"ticket":t_a,"near":near,"peer_gender":b.gender,"peer_chat_id":id_b,
            "peer_alias":b.alias,"peer_langs":b.langs,"peer_translate":b.translate,"peer_avatar":b.avatar}));
        send(ws_b, json!({"t":"matched","initiator":false,"peer_pub":a.pubkey,"ticket":t_b,"near":near,"peer_gender":a.gender,"peer_chat_id":id_a,
            "peer_alias":a.alias,"peer_langs":a.langs,"peer_translate":a.translate,"peer_avatar":a.avatar}));
        Ok(())
    }

    /// Clears a pending call in either direction and tells the other side.
    fn drop_call(&self, me: &mut Conn) {
        if let Some(tid) = me.target.take() {
            if let Some(tws) = self.by_id(&tid) {
                if let Some(mut t) = Lobby::conn(&tws) {
                    if t.ringing.as_deref() == Some(me.id.as_str()) {
                        t.ringing = None;
                        Lobby::save(&tws, &t);
                        send(&tws, json!({"t":"call_cancelled"}));
                    }
                }
            }
        }
        if let Some(cid) = me.ringing.take() {
            if let Some(cws) = self.by_id(&cid) {
                if let Some(mut c) = Lobby::conn(&cws) {
                    if c.target.as_deref() == Some(me.id.as_str()) {
                        c.target = None;
                        c.state = "idle".into();
                        Lobby::save(&cws, &c);
                        send(&cws, json!({"t":"call_result","r":"unavailable"}));
                    }
                }
            }
        }
        if me.state == "calling" {
            me.state = "idle".into();
        }
    }

    async fn try_match(&self, ws: &WebSocket, me: &mut Conn, mode: &str) -> Result<()> {
        let mut candidates: Vec<(WebSocket, Conn)> = self
            .state
            .get_websockets()
            .into_iter()
            .filter_map(|w| Lobby::conn(&w).map(|c| (w, c)))
            .filter(|(_, c)| c.state == "waiting" && c.id != me.id && self.compatible(mode, me, c))
            .collect();
        // Longest-waiting first; same area first.
        // A person picked from the "around" list comes first; then same language, same area, longest waiting.
        let pick = me.target.take();
        candidates.sort_by_key(|(_, c)| (pick.as_deref() != Some(c.alias.as_str()), !share_lang(me, c), c.cell.is_none() || c.cell != me.cell, c.since));
        if pick.is_some() && candidates.first().map(|(_, c)| Some(c.alias.as_str()) != pick.as_deref()).unwrap_or(true) {
            send(ws, json!({"t":"pick_gone"}));
        }

        for (other_ws, mut other) in candidates {
            if self.blocked(&me.user, &other.user).await {
                continue;
            }
            let near = me.cell.is_some() && me.cell == other.cell;
            // The newcomer starts the WebRTC offer.
            self.pair(ws, me, &other_ws, &mut other, mode, near)?;
            return Ok(());
        }
        me.state = "waiting".into();
        Lobby::save(ws, me);
        let waiting = self
            .state
            .get_websockets()
            .iter()
            .filter_map(Lobby::conn)
            .filter(|c| c.state == "waiting")
            .count();
        send(ws, json!({"t":"waiting","others_waiting":waiting.saturating_sub(1)}));
        Ok(())
    }

    /// Ends the pairing and tells the partner, unless the pair already went P2P.
    fn unpair(&self, me: &mut Conn, notify: bool) {
        if let Some(pid) = me.partner.take() {
            if let Some(pws) = self.by_id(&pid) {
                if let Some(mut p) = Lobby::conn(&pws) {
                    if p.partner.as_deref() == Some(me.id.as_str()) {
                        p.partner = None;
                        p.state = "idle".into();
                        p.p2p = false;
                        Lobby::save(&pws, &p);
                        if notify {
                            send(&pws, json!({"t":"peer_left"}));
                        }
                    }
                }
            }
        }
        me.state = "idle".into();
        me.p2p = false;
    }
}

impl DurableObject for Lobby {
    fn new(state: State, env: Env) -> Self {
        Self { state, env, relay_used: Default::default() }
    }

    async fn fetch(&self, req: Request) -> Result<Response> {
        // Who's waiting right now: random names and languages only.
        if req.path().ends_with("/around") {
            let mut list: Vec<Conn> = self
                .state
                .get_websockets()
                .iter()
                .filter_map(Lobby::conn)
                .filter(|c| c.state == "waiting")
                .collect();
            list.sort_by_key(|c| c.since);
            let total = list.len();
            let people: Vec<Value> = list.iter().take(20).map(|c| json!({"alias": c.alias, "langs": c.langs, "translate": c.translate, "avatar": c.avatar})).collect();
            return Response::from_json(&json!({"waiting": total, "people": people}));
        }
        // Only the Worker can reach this object; it has already checked the session.
        let user = req.headers().get("X-Blind-User")?.unwrap_or_default();
        let mode = req.headers().get("X-Blind-Mode")?.unwrap_or_default();
        let chat_id = req.headers().get("X-Blind-ChatId")?.unwrap_or_default();
        let allow = req.headers().get("X-Blind-Allow")?.as_deref() == Some("1");
        if user.is_empty() || mode.is_empty() {
            return Response::error("Unauthorized", 401);
        }
        let pair = WebSocketPair::new()?;
        let id = rand_id();
        self.state.accept_websocket_with_tags(&pair.server, &[id.as_str(), mode.as_str()]);
        let c = Conn { id, user, mode: mode.clone(), state: "idle".into(), since: now_secs(), chat_id, allow, alias: random_alias(), ..Default::default() };
        Lobby::save(&pair.server, &c);
        send(&pair.server, json!({"t":"hello","mode":mode,"alias":c.alias}));
        // Keep-alive pings are answered without waking the object (free while idle).
        let _ = self.state.set_websocket_auto_response(&worker::WebSocketRequestResponsePair::new("ping", "pong")?);
        let headers = Headers::new();
        headers.set("Sec-WebSocket-Protocol", "blindchat")?;
        Ok(Response::from_websocket(pair.client)?.with_headers(headers))
    }

    async fn websocket_message(&self, ws: WebSocket, message: WebSocketIncomingMessage) -> Result<()> {
        let text = match message {
            WebSocketIncomingMessage::String(s) => s,
            WebSocketIncomingMessage::Binary(_) => {
                send(&ws, json!({"t":"error","msg":"text frames only"}));
                return Ok(());
            }
        };
        if text.len() > MAX_FRAME {
            send(&ws, json!({"t":"error","msg":"frame too large"}));
            return Ok(());
        }
        let Some(mut me) = Lobby::conn(&ws) else { return Ok(()) };
        let mode = me.mode.clone();
        let Ok(msg) = serde_json::from_str::<Value>(&text) else { return Ok(()) };
        let t = msg.get("t").and_then(|v| v.as_str()).unwrap_or("");

        match t {
            "find" => {
                if me.state == "paired" {
                    self.unpair(&mut me, true);
                }
                let pubkey = msg.get("pub").and_then(|v| v.as_str()).unwrap_or("");
                if pubkey.len() != 44 {
                    send(&ws, json!({"t":"error","msg":"bad key"}));
                    return Ok(());
                }
                me.pubkey = pubkey.to_string();
                me.cell = msg
                    .get("cell")
                    .and_then(|v| v.as_str())
                    .filter(|s| s.len() == 3 && s.chars().all(|c| c.is_ascii_alphanumeric()))
                    .map(str::to_string);
                me.widened = false;
                me.since = now_secs();
                me.langs = clean_langs(msg.get("langs"));
                me.translate = msg.get("translate").and_then(|v| v.as_bool()).unwrap_or(false);
                me.avatar = clean_avatar(msg.get("avatar"));
                me.target = msg.get("pick").and_then(|v| v.as_str()).filter(|s| s.len() <= 40).map(String::from);
                if mode == "date" {
                    let g = msg.get("gender").and_then(|v| v.as_str()).unwrap_or("");
                    if !GENDERS.contains(&g) {
                        send(&ws, json!({"t":"error","msg":"choose your gender in your date profile"}));
                        return Ok(());
                    }
                    me.gender = Some(g.into());
                    me.seek = msg
                        .get("seek")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str()).filter(|s| GENDERS.contains(s)).map(String::from).collect())
                        .unwrap_or_default();
                    if me.seek.is_empty() {
                        send(&ws, json!({"t":"error","msg":"choose who you'd like to meet"}));
                        return Ok(());
                    }
                }
                self.try_match(&ws, &mut me, &mode).await?;
            }
            "widen" => {
                if me.state == "waiting" {
                    me.widened = true;
                    self.try_match(&ws, &mut me, &mode).await?;
                }
            }
            // ---- Find by Chat ID ----
            "listen" => {
                if mode != "direct" {
                    return Ok(());
                }
                if !me.allow {
                    send(&ws, json!({"t":"listen_off"}));
                    return Ok(());
                }
                self.drop_call(&mut me);
                if me.state == "paired" {
                    self.unpair(&mut me, true);
                }
                me.state = "listening".into();
                Lobby::save(&ws, &me);
                send(&ws, json!({"t":"listening","chat_id":me.chat_id}));
            }
            "call" => {
                if mode != "direct" {
                    return Ok(());
                }
                let target = msg.get("id").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_uppercase();
                let pubkey = msg.get("pub").and_then(|v| v.as_str()).unwrap_or("");
                if !crate::valid_chat_id(&target) || pubkey.len() != 44 {
                    send(&ws, json!({"t":"call_result","r":"invalid"}));
                    return Ok(());
                }
                if target == me.chat_id {
                    send(&ws, json!({"t":"call_result","r":"self"}));
                    return Ok(());
                }
                let now = now_secs();
                me.calls.retain(|t| now - *t < 600);
                if me.calls.len() >= MAX_CALLS {
                    send(&ws, json!({"t":"call_result","r":"too_many"}));
                    return Ok(());
                }
                me.calls.push(now);
                self.drop_call(&mut me);
                if me.state == "paired" {
                    self.unpair(&mut me, true);
                }
                me.pubkey = pubkey.to_string();
                me.langs = clean_langs(msg.get("langs"));
                me.translate = msg.get("translate").and_then(|v| v.as_bool()).unwrap_or(false);
                me.avatar = clean_avatar(msg.get("avatar"));
                // Same answer for "no such ID", "offline", "not accepting" and "blocked",
                // so nobody can probe who exists or who blocked them.
                let found = self
                    .state
                    .get_websockets()
                    .into_iter()
                    .filter_map(|w| Lobby::conn(&w).map(|c| (w, c)))
                    .find(|(_, c)| c.chat_id == target && c.state == "listening" && c.allow && c.user != me.user);
                let Some((tws, mut t)) = found else {
                    me.state = "idle".into();
                    Lobby::save(&ws, &me);
                    send(&ws, json!({"t":"call_result","r":"unavailable"}));
                    return Ok(());
                };
                if self.blocked(&me.user, &t.user).await {
                    me.state = "idle".into();
                    Lobby::save(&ws, &me);
                    send(&ws, json!({"t":"call_result","r":"unavailable"}));
                    return Ok(());
                }
                if t.ringing.is_some() {
                    me.state = "idle".into();
                    Lobby::save(&ws, &me);
                    send(&ws, json!({"t":"call_result","r":"busy"}));
                    return Ok(());
                }
                me.state = "calling".into();
                me.target = Some(t.id.clone());
                t.ringing = Some(me.id.clone());
                Lobby::save(&ws, &me);
                Lobby::save(&tws, &t);
                send(&tws, json!({"t":"incoming","from":me.chat_id}));
                send(&ws, json!({"t":"ringing"}));
            }
            "accept" => {
                let pubkey = msg.get("pub").and_then(|v| v.as_str()).unwrap_or("");
                let Some(cid) = me.ringing.clone() else { return Ok(()) };
                if pubkey.len() != 44 {
                    send(&ws, json!({"t":"error","msg":"bad key"}));
                    return Ok(());
                }
                let caller = self.by_id(&cid).and_then(|w| Lobby::conn(&w).map(|c| (w, c)));
                match caller {
                    Some((cws, mut c)) if c.state == "calling" && c.target.as_deref() == Some(me.id.as_str()) => {
                        me.pubkey = pubkey.to_string();
                        me.langs = clean_langs(msg.get("langs"));
                        me.translate = msg.get("translate").and_then(|v| v.as_bool()).unwrap_or(false);
                me.avatar = clean_avatar(msg.get("avatar"));
                        // The caller makes the WebRTC offer.
                        self.pair(&cws, &mut c, &ws, &mut me, "direct", false)?;
                    }
                    _ => {
                        me.ringing = None;
                        Lobby::save(&ws, &me);
                        send(&ws, json!({"t":"call_cancelled"}));
                    }
                }
            }
            "decline" => {
                if let Some(cid) = me.ringing.take() {
                    if let Some(cws) = self.by_id(&cid) {
                        if let Some(mut c) = Lobby::conn(&cws) {
                            if c.target.as_deref() == Some(me.id.as_str()) {
                                c.target = None;
                                c.state = "idle".into();
                                Lobby::save(&cws, &c);
                                send(&cws, json!({"t":"call_result","r":"declined"}));
                            }
                        }
                    }
                    Lobby::save(&ws, &me);
                }
            }
            "cancel" | "leave" => {
                self.drop_call(&mut me);
                self.unpair(&mut me, true);
                Lobby::save(&ws, &me);
                send(&ws, json!({"t":"idle"}));
            }
            // WebRTC offer/answer/ICE and encrypted relay frames: forward to the partner only.
            "signal" | "relay" | "p2p" => {
                if me.state != "paired" {
                    return Ok(());
                }
                let Some(pid) = me.partner.clone() else { return Ok(()) };
                let Some(pws) = self.by_id(&pid) else {
                    self.unpair(&mut me, false);
                    Lobby::save(&ws, &me);
                    send(&ws, json!({"t":"peer_left"}));
                    return Ok(());
                };
                if t == "p2p" {
                    me.p2p = true;
                    Lobby::save(&ws, &me);
                }
                if t == "relay" {
                    let mut used = self.relay_used.borrow_mut();
                    let n = used.entry(me.id.clone()).or_insert(0);
                    *n += text.len();
                    if *n > RELAY_BUDGET {
                        send(&ws, json!({"t":"error","msg":"relay limit"}));
                        return Ok(());
                    }
                }
                let data = msg.get("data").cloned().unwrap_or(Value::Null);
                send(&pws, json!({"t": t, "data": data}));
            }
            "ping" => send(&ws, json!({"t":"pong"})),
            _ => {}
        }
        Ok(())
    }

    async fn websocket_close(&self, ws: WebSocket, _code: usize, _reason: String, _clean: bool) -> Result<()> {
        if let Some(c) = Lobby::conn(&ws) {
            self.relay_used.borrow_mut().remove(&c.id);
        }
        if let Some(mut me) = Lobby::conn(&ws) {
            let notify = !me.p2p;
            self.drop_call(&mut me);
            self.unpair(&mut me, notify);
            Lobby::save(&ws, &me);
        }
        let _ = ws.close(Some(1000), Some("bye"));
        Ok(())
    }

    async fn websocket_error(&self, ws: WebSocket, _error: Error) -> Result<()> {
        if let Some(mut me) = Lobby::conn(&ws) {
            let notify = !me.p2p;
            self.drop_call(&mut me);
            self.unpair(&mut me, notify);
            Lobby::save(&ws, &me);
        }
        Ok(())
    }
}
