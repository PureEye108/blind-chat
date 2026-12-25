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
    // ---- Group chats ----
    /// Group code this connection belongs to (or is knocking on).
    #[serde(default)]
    pub group: Option<String>,
    /// Random member id inside the group; the only thing other members learn.
    #[serde(default)]
    pub gmember: Option<String>,
    /// Knocked, waiting for the host to let them in.
    #[serde(default)]
    pub gpending: bool,
    /// The host lets people in. Passes to the next member if the host leaves.
    #[serde(default)]
    pub ghost: bool,
    /// Name shown to the host when knocking.
    #[serde(default)]
    pub gname: String,
    // ---- Group settings (kept by the host, handed on with the host role) ----
    /// The group's title (shown in search if public).
    #[serde(default)]
    pub gtitle: String,
    /// Public groups can be found by search; private ones only by code.
    #[serde(default)]
    pub gpublic: bool,
    /// How people get in: "approve" (host lets each in), "auto" (anyone with the code
    /// or from search), "password" (anyone who knows the group password).
    #[serde(default)]
    pub gjoin: String,
    /// SHA-256 of the group password (with the room code), only for "password".
    #[serde(default)]
    pub gpass: String,
    // ---- Who's online ----
    /// Listener chose to appear in the online list (their username is shown).
    #[serde(default)]
    pub visible: bool,
    /// This call was made by username from the online list (both learn usernames).
    #[serde(default)]
    pub via_user: bool,
}

/// Most people in one group. Everyone connects to everyone, so this stays small.
pub const MAX_GROUP: usize = 8;
const GROUP_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";

fn rand_token(n: usize) -> String {
    let mut b = vec![0u8; n];
    getrandom::getrandom(&mut b).expect("random");
    b.iter().map(|x| GROUP_ALPHABET[*x as usize % GROUP_ALPHABET.len()] as char).collect()
}

fn valid_group_code(s: &str) -> bool {
    s.len() == 10 && s.bytes().all(|b| GROUP_ALPHABET.contains(&b))
}

fn clean_text(v: Option<&Value>, max: usize) -> String {
    let s: String = v
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control() && !matches!(*c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .take(max)
        .collect();
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn pass_hash(room: &str, pw: &str) -> String {
    use sha2::{Digest, Sha256};
    let d = Sha256::digest(format!("blindchat/v1/gpass/{room}/{pw}").as_bytes());
    d.iter().map(|b| format!("{b:02x}")).collect()
}

/// Reads group settings sent by the host. Returns (title, public, join, password hash) or an error code.
fn read_gsettings(msg: &Value, room: &str, old_pass: &str) -> std::result::Result<(String, bool, String, String), &'static str> {
    let title = clean_text(msg.get("title"), 40);
    let public = msg.get("public").and_then(|v| v.as_bool()).unwrap_or(false);
    let join = match msg.get("join").and_then(|v| v.as_str()).unwrap_or("approve") {
        "auto" => "auto",
        "password" => "password",
        _ => "approve",
    }
    .to_string();
    if public && title.chars().count() < 3 {
        return Err("title");
    }
    let pw = msg.get("pass").and_then(|v| v.as_str()).unwrap_or("");
    let hash = if join == "password" {
        if pw.is_empty() {
            if old_pass.is_empty() {
                return Err("password");
            }
            old_pass.to_string()
        } else if pw.chars().count() > 64 {
            return Err("password");
        } else {
            pass_hash(room, pw)
        }
    } else {
        String::new()
    };
    Ok((title, public, join, hash))
}

fn group_info(c: &Conn) -> Value {
    json!({"t":"g-info","title":c.gtitle,"public":c.gpublic,"join": if c.gjoin.is_empty() { "approve" } else { c.gjoin.as_str() }})
}

fn clean_gname(v: Option<&Value>) -> String {
    let s: String = v
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control() && !matches!(*c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .take(24)
        .collect();
    let s = s.trim().to_string();
    if s.is_empty() { random_alias() } else { s }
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

    /// Everyone in a group (including people still knocking).
    fn group_conns(&self, room: &str) -> Vec<(WebSocket, Conn)> {
        self.state
            .get_websockets()
            .into_iter()
            .filter_map(|w| Lobby::conn(&w).map(|c| (w, c)))
            .filter(|(_, c)| c.group.as_deref() == Some(room))
            .collect()
    }

    /// Takes `me` out of its group and tells the others. Hands over the host role.
    fn leave_group(&self, me: &mut Conn) {
        let (Some(room), Some(mid)) = (me.group.take(), me.gmember.take()) else {
            me.gpending = false;
            me.ghost = false;
            return;
        };
        let was_host = me.ghost;
        let was_pending = me.gpending;
        me.ghost = false;
        me.gpending = false;
        let mut others: Vec<(WebSocket, Conn)> = self.group_conns(&room).into_iter().filter(|(_, c)| c.id != me.id).collect();
        others.sort_by_key(|(_, c)| c.since);
        if was_pending {
            for (w, c) in &others {
                if c.ghost {
                    send(w, json!({"t":"g-knock-gone","mid":mid}));
                }
            }
            return;
        }
        for (w, c) in &others {
            if !c.gpending {
                send(w, json!({"t":"g-left","mid":mid}));
            }
        }
        if was_host {
            if let Some((w, mut c)) = others.iter().find(|(_, c)| !c.gpending).cloned() {
                c.ghost = true;
                c.gtitle = me.gtitle.clone();
                c.gpublic = me.gpublic;
                c.gjoin = me.gjoin.clone();
                c.gpass = me.gpass.clone();
                Lobby::save(&w, &c);
                send(&w, json!({"t":"g-host"}));
                // People still knocking ask the new host.
                for (pw, p) in &others {
                    if p.gpending {
                        send(&w, json!({"t":"g-knock","mid":p.gmember,"name":p.gname}));
                        let _ = pw;
                    }
                }
            } else {
                // Nobody left: send knockers away.
                for (pw, mut p) in others {
                    p.group = None;
                    p.gmember = None;
                    p.gpending = false;
                    Lobby::save(&pw, &p);
                    send(&pw, json!({"t":"g-result","r":"unavailable"}));
                }
            }
        }
    }

    /// Lets a knocking person in: they get the member list, the others are told.
    fn admit(&self, room: &str, jws: &WebSocket, mut j: Conn, host: &Conn) {
        let inside: Vec<(WebSocket, Conn)> = self.group_conns(room).into_iter().filter(|(_, c)| !c.gpending && c.id != j.id).collect();
        j.gpending = false;
        Lobby::save(jws, &j);
        let list: Vec<Value> = inside.iter().map(|(_, c)| json!({"mid": c.gmember})).collect();
        send(jws, json!({"t":"g-joined","me":j.gmember,"room":room,"members":list}));
        send(jws, group_info(host));
        for (w, _) in &inside {
            send(w, json!({"t":"g-member","mid":j.gmember}));
        }
    }

    fn by_id(&self, id: &str) -> Option<WebSocket> {
        self.state.get_websockets_with_tag(id).into_iter().next()
    }

    fn keys(&self) -> Result<Keys> {
        Ok(Keys::from_secret(&self.env.secret("SERVER_SECRET")?.to_string()))
    }

    fn is_visible(&self, user: &str) -> bool {
        self.state.get_websockets().iter().filter_map(Lobby::conn).any(|c| c.user == user && c.visible && c.state == "listening")
    }

    /// Everyone this person blocked or was blocked by.
    async fn block_set(&self, user: &str) -> std::collections::HashSet<String> {
        let mut out = std::collections::HashSet::new();
        let Ok(db) = self.env.d1("DB") else { return out };
        if let Ok(q) = db.prepare("SELECT blocker, blocked FROM blocks WHERE blocker=?1 OR blocked=?1").bind(&[user.into()]) {
            if let Ok(r) = q.all().await {
                if let Ok(rows) = r.results::<Value>() {
                    for row in rows {
                        for k in ["blocker", "blocked"] {
                            if let Some(u) = row.get(k).and_then(|v| v.as_str()) {
                                if u != user {
                                    out.insert(u.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
        out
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
        // Picked from "Who's online": both chose to show their username, and the Chat IDs stay private.
        let by_user = mode == "direct" && (a.via_user || b.via_user);
        let (id_a, id_b) = if mode == "direct" && !by_user { (json!(a.chat_id), json!(b.chat_id)) } else { (Value::Null, Value::Null) };
        let (u_a, u_b) = if by_user { (json!(a.user), json!(b.user)) } else { (Value::Null, Value::Null) };
        a.via_user = false;
        b.via_user = false;
        Lobby::save(ws_a, a);
        Lobby::save(ws_b, b);
        send(ws_a, json!({"t":"matched","initiator":true,"peer_pub":b.pubkey,"ticket":t_a,"near":near,"peer_gender":b.gender,"peer_chat_id":id_b,"peer_user":u_b,
            "peer_alias":b.alias,"peer_langs":b.langs,"peer_translate":b.translate,"peer_avatar":b.avatar}));
        send(ws_b, json!({"t":"matched","initiator":false,"peer_pub":a.pubkey,"ticket":t_b,"near":near,"peer_gender":a.gender,"peer_chat_id":id_a,"peer_user":u_a,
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
        // Public groups, found by title. Private groups never show up here.
        if req.path().ends_with("/groups") {
            let me = req.headers().get("X-Blind-User")?.unwrap_or_default();
            let url = req.url()?;
            let q: String = url.query_pairs().find(|(k, _)| k == "q").map(|(_, v)| v.to_lowercase()).unwrap_or_default().chars().take(40).collect();
            let q = q.trim().to_string();
            let blocks = self.block_set(&me).await;
            let conns: Vec<Conn> = self.state.get_websockets().iter().filter_map(Lobby::conn).filter(|c| c.group.is_some() && !c.gpending).collect();
            let mut out: Vec<Value> = Vec::new();
            for h in conns.iter().filter(|c| c.ghost && c.gpublic) {
                let room = h.group.as_deref().unwrap_or("");
                if !q.is_empty() && !h.gtitle.to_lowercase().contains(&q) {
                    continue;
                }
                let members: Vec<&Conn> = conns.iter().filter(|c| c.group.as_deref() == Some(room)).collect();
                if members.len() >= MAX_GROUP || members.iter().any(|c| c.user == me || blocks.contains(&c.user)) {
                    continue;
                }
                let mut langs: Vec<String> = Vec::new();
                for c in &members {
                    for l in &c.langs {
                        if !langs.contains(l) && langs.len() < 4 {
                            langs.push(l.clone());
                        }
                    }
                }
                out.push(json!({"room": room, "title": h.gtitle, "count": members.len(), "max": MAX_GROUP,
                    "join": if h.gjoin.is_empty() { "approve" } else { h.gjoin.as_str() }, "langs": langs}));
            }
            let mut rnd = vec![0u8; out.len() * 4];
            getrandom::getrandom(&mut rnd).ok();
            for i in (1..out.len()).rev() {
                let r = u32::from_le_bytes([rnd[i * 4], rnd[i * 4 + 1], rnd[i * 4 + 2], rnd[i * 4 + 3]]) as usize % (i + 1);
                out.swap(i, r);
            }
            out.truncate(40);
            return Response::from_json(&json!({"groups": out}));
        }
        // Who's online: usernames of people who chose to be listed. Only for people listed themselves.
        if req.path().ends_with("/online") {
            let me = req.headers().get("X-Blind-User")?.unwrap_or_default();
            if me.is_empty() || !self.is_visible(&me) {
                return Response::from_json(&json!({"visible": false, "people": []}));
            }
            let blocks = self.block_set(&me).await;
            let mut seen = std::collections::HashSet::new();
            let mut people: Vec<Conn> = self
                .state
                .get_websockets()
                .iter()
                .filter_map(Lobby::conn)
                .filter(|c| c.visible && c.state == "listening" && c.user != me && !blocks.contains(&c.user))
                .filter(|c| seen.insert(c.user.clone()))
                .collect();
            // Random order, as asked: nobody is always at the top.
            let mut rnd = vec![0u8; people.len() * 4];
            getrandom::getrandom(&mut rnd).ok();
            let total = people.len();
            for i in (1..total).rev() {
                let r = u32::from_le_bytes([rnd[i * 4], rnd[i * 4 + 1], rnd[i * 4 + 2], rnd[i * 4 + 3]]) as usize % (i + 1);
                people.swap(i, r);
            }
            let list: Vec<Value> = people.iter().take(60).map(|c| json!({"user": c.user, "langs": c.langs, "avatar": c.avatar})).collect();
            return Response::from_json(&json!({"visible": true, "online": total, "people": list}));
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
            // ---- Group chats: the server only introduces members and passes sealed bytes ----
            "g-create" => {
                if mode != "direct" {
                    return Ok(());
                }
                self.leave_group(&mut me);
                let room = rand_token(10);
                let (title, public, join, pass) = match read_gsettings(&msg, &room, "") {
                    Ok(v) => v,
                    Err(e) => {
                        Lobby::save(&ws, &me);
                        send(&ws, json!({"t":"g-result","r": format!("bad_{e}")}));
                        return Ok(());
                    }
                };
                me.group = Some(room);
                me.gmember = Some(rand_token(8));
                me.ghost = true;
                me.gpending = false;
                me.gname = clean_gname(msg.get("name"));
                me.langs = clean_langs(msg.get("langs"));
                me.gtitle = title;
                me.gpublic = public;
                me.gjoin = join;
                me.gpass = pass;
                me.since = now_secs();
                Lobby::save(&ws, &me);
                send(&ws, json!({"t":"g-created","room":me.group,"me":me.gmember}));
                send(&ws, group_info(&me));
            }
            "g-join" => {
                if mode != "direct" {
                    return Ok(());
                }
                let room: String = msg.get("room").and_then(|v| v.as_str()).unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_uppercase();
                let now = now_secs();
                me.calls.retain(|t| now - *t < 600);
                if me.calls.len() >= MAX_CALLS {
                    send(&ws, json!({"t":"g-result","r":"too_many"}));
                    return Ok(());
                }
                me.calls.push(now);
                self.leave_group(&mut me);
                if !valid_group_code(&room) {
                    Lobby::save(&ws, &me);
                    send(&ws, json!({"t":"g-result","r":"unavailable"}));
                    return Ok(());
                }
                let members = self.group_conns(&room);
                let Some((hws, _host)) = members.iter().find(|(_, c)| c.ghost && !c.gpending).cloned() else {
                    Lobby::save(&ws, &me);
                    send(&ws, json!({"t":"g-result","r":"unavailable"}));
                    return Ok(());
                };
                // Nobody joins a group with someone they blocked, or who blocked them.
                let mut blocked_any = false;
                for (_, c) in members.iter().filter(|(_, c)| !c.gpending) {
                    if c.user == me.user || self.blocked(&me.user, &c.user).await {
                        blocked_any = true;
                        break;
                    }
                }
                if blocked_any {
                    Lobby::save(&ws, &me);
                    send(&ws, json!({"t":"g-result","r":"unavailable"}));
                    return Ok(());
                }
                if members.iter().filter(|(_, c)| !c.gpending).count() >= MAX_GROUP {
                    Lobby::save(&ws, &me);
                    send(&ws, json!({"t":"g-result","r":"full"}));
                    return Ok(());
                }
                let join = if _host.gjoin.is_empty() { "approve".to_string() } else { _host.gjoin.clone() };
                if join == "password" {
                    let pw = msg.get("pass").and_then(|v| v.as_str()).unwrap_or("");
                    if pw.is_empty() {
                        Lobby::save(&ws, &me);
                        send(&ws, json!({"t":"g-result","r":"need_password","title":_host.gtitle}));
                        return Ok(());
                    }
                    // Constant-time compare of the two hashes.
                    let a = pass_hash(&room, pw);
                    let same = a.len() == _host.gpass.len() && a.bytes().zip(_host.gpass.bytes()).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0;
                    if !same {
                        Lobby::save(&ws, &me);
                        send(&ws, json!({"t":"g-result","r":"wrong_password"}));
                        return Ok(());
                    }
                }
                me.group = Some(room.clone());
                me.gmember = Some(rand_token(8));
                me.gpending = true;
                me.ghost = false;
                me.gname = clean_gname(msg.get("name"));
                me.langs = clean_langs(msg.get("langs"));
                me.since = now;
                Lobby::save(&ws, &me);
                if join == "approve" {
                    send(&hws, json!({"t":"g-knock","mid":me.gmember,"name":me.gname}));
                    send(&ws, json!({"t":"g-waiting","title":_host.gtitle}));
                } else {
                    // Open group, or the right password: straight in.
                    self.admit(&room, &ws, me.clone(), &_host);
                    send(&hws, json!({"t":"g-auto-joined","name":me.gname}));
                }
            }
            "g-admit" => {
                let (Some(room), true) = (me.group.clone(), me.ghost) else { return Ok(()) };
                let mid = msg.get("mid").and_then(|v| v.as_str()).unwrap_or("");
                let ok = msg.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                let members = self.group_conns(&room);
                let Some((jws, mut j)) = members.iter().find(|(_, c)| c.gpending && c.gmember.as_deref() == Some(mid)).cloned() else { return Ok(()) };
                let inside: Vec<&(WebSocket, Conn)> = members.iter().filter(|(_, c)| !c.gpending).collect();
                if !ok || inside.len() >= MAX_GROUP {
                    j.group = None;
                    j.gmember = None;
                    j.gpending = false;
                    Lobby::save(&jws, &j);
                    send(&jws, json!({"t":"g-result","r": if ok { "full" } else { "declined" }}));
                    return Ok(());
                }
                self.admit(&room, &jws, j, &me);
            }
            "g-settings" => {
                let (Some(room), true) = (me.group.clone(), me.ghost) else { return Ok(()) };
                match read_gsettings(&msg, &room, &me.gpass) {
                    Ok((title, public, join, pass)) => {
                        me.gtitle = title;
                        me.gpublic = public;
                        me.gjoin = join;
                        me.gpass = pass;
                        Lobby::save(&ws, &me);
                        for (w, c) in self.group_conns(&room) {
                            if !c.gpending {
                                send(&w, group_info(&me));
                            }
                        }
                        send(&ws, json!({"t":"g-settings-ok"}));
                    }
                    Err(e) => send(&ws, json!({"t":"g-settings-bad","r":e})),
                }
            }
            "g-signal" | "g-relay" => {
                let (Some(room), Some(from), false) = (me.group.clone(), me.gmember.clone(), me.gpending) else { return Ok(()) };
                let to = msg.get("to").and_then(|v| v.as_str()).unwrap_or("");
                let Some(data) = msg.get("data") else { return Ok(()) };
                if t == "g-relay" {
                    let mut used = self.relay_used.borrow_mut();
                    let n = used.entry(me.id.clone()).or_insert(0);
                    *n += text.len();
                    if *n > RELAY_BUDGET {
                        send(&ws, json!({"t":"error","msg":"relay limit"}));
                        return Ok(());
                    }
                }
                if let Some((w, _)) = self.group_conns(&room).into_iter().find(|(_, c)| !c.gpending && c.gmember.as_deref() == Some(to) && c.id != me.id) {
                    send(&w, json!({"t": t, "from": from, "data": data}));
                }
            }
            "g-leave" => {
                self.leave_group(&mut me);
                Lobby::save(&ws, &me);
            }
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
                me.visible = msg.get("visible").and_then(|v| v.as_bool()).unwrap_or(false);
                me.langs = clean_langs(msg.get("langs"));
                me.avatar = clean_avatar(msg.get("avatar"));
                if !me.allow && !me.visible {
                    send(&ws, json!({"t":"listen_off"}));
                    return Ok(());
                }
                // One visible listener per person (a newer tab replaces an older one in the list).
                if me.visible {
                    for w in self.state.get_websockets() {
                        if let Some(mut c) = Lobby::conn(&w) {
                            if c.user == me.user && c.id != me.id && c.visible {
                                c.visible = false;
                                Lobby::save(&w, &c);
                            }
                        }
                    }
                }
                self.drop_call(&mut me);
                if me.state == "paired" {
                    self.unpair(&mut me, true);
                }
                me.state = "listening".into();
                Lobby::save(&ws, &me);
                send(&ws, json!({"t":"listening","chat_id":me.chat_id,"visible":me.visible}));
            }
            "call" => {
                if mode != "direct" {
                    return Ok(());
                }
                let target = msg.get("id").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_uppercase();
                let target_user = msg.get("user").and_then(|v| v.as_str()).map(|u| u.trim().to_ascii_lowercase());
                let pubkey = msg.get("pub").and_then(|v| v.as_str()).unwrap_or("");
                if let Some(tu) = &target_user {
                    if *tu == me.user {
                        send(&ws, json!({"t":"call_result","r":"self"}));
                        return Ok(());
                    }
                }
                if (target_user.is_none() && !crate::valid_chat_id(&target)) || pubkey.len() != 44 {
                    send(&ws, json!({"t":"call_result","r":"invalid"}));
                    return Ok(());
                }
                if target_user.is_none() && me.chat_id.is_empty() {
                    // Guests have no Chat ID of their own, so they can't use the private line by ID.
                    send(&ws, json!({"t":"call_result","r":"need_account"}));
                    return Ok(());
                }
                if target_user.is_none() && target == me.chat_id {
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
                    .find(|(_, c)| {
                        c.state == "listening" && c.user != me.user && match &target_user {
                            // By username: only people who are in the online list.
                            Some(tu) => c.user == *tu && c.visible,
                            None => c.chat_id == target && c.allow,
                        }
                    });
                // Calling from the online list needs you to be in it too.
                if target_user.is_some() && !self.is_visible(&me.user) {
                    me.state = "idle".into();
                    Lobby::save(&ws, &me);
                    send(&ws, json!({"t":"call_result","r":"not_visible"}));
                    return Ok(());
                }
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
                me.via_user = target_user.is_some();
                me.target = Some(t.id.clone());
                t.ringing = Some(me.id.clone());
                Lobby::save(&ws, &me);
                Lobby::save(&tws, &t);
                if me.via_user {
                    send(&tws, json!({"t":"incoming","from":me.chat_id,"user":me.user}));
                } else {
                    send(&tws, json!({"t":"incoming","from":me.chat_id}));
                }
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
            self.leave_group(&mut me);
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
            self.leave_group(&mut me);
            let notify = !me.p2p;
            self.drop_call(&mut me);
            self.unpair(&mut me, notify);
            Lobby::save(&ws, &me);
        }
        Ok(())
    }
}
