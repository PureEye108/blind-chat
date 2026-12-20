// Blind Chat web client.
// All cryptography runs in Rust (blind-core, compiled to WebAssembly).
// This file only handles screens, the network, and WebRTC.

import { avatarSVG, isValid as validAvatar, PRESETS, PARTS, decode as decodeAvatar, encode as encodeAvatar, randomCustom } from "./avatar.js";
import init, { Account, Chat, checkText, coarseArea, sealVault, openVault } from "./pkg/blind_core.js";

// ---------------------------------------------------------------------------
// Config: same origin on the web; the deployed address inside the desktop/mobile apps.
// ---------------------------------------------------------------------------
const DEPLOYED = "https://blindchat.org";
const API = location.protocol.startsWith("http") && !location.hostname.endsWith("tauri.localhost")
  ? location.origin
  : DEPLOYED;
const WS_BASE = API.replace(/^http/, "ws");
const P2P_TIMEOUT_MS = 9000;
const WIDEN_AFTER_MS = 20000;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const store = {
  get(k, d = null) { try { const v = localStorage.getItem("bc." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("bc." + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem("bc." + k); } catch {} },
};
const b64 = {
  enc(u8) { let s = ""; for (const b of u8) s += String.fromCharCode(b); return btoa(s); },
  dec(str) { const s = atob(str); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toast(text, ms = 2600) {
  const t = $("[data-toast]");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), ms);
}

async function api(path, body, method = body ? "POST" : "GET") {
  const headers = { "Content-Type": "application/json" };
  const token = store.get("token");
  if (token) headers.Authorization = "Bearer " + token;
  let res;
  try {
    res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store", credentials: "omit" });
  } catch {
    throw new Error("Can't reach the server. Check your connection.");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/login") {
    signOut(false);
    throw new Error(data.error || "Please log in again");
  }
  if (!res.ok) throw new Error(data.error || "Something went wrong");
  return data;
}

// Random alias per chat, made on this device — never linked to the username.
const ADJ = ["Quiet", "Amber", "Silver", "Velvet", "Hidden", "Gentle", "Lunar", "Misty", "Paper", "Indigo", "Dusky", "Calm", "Wild", "Hollow", "Bright", "Soft"];
const NOUN = ["Fox", "Owl", "Moth", "Heron", "Otter", "Lynx", "Wren", "Comet", "Willow", "Harbor", "Lantern", "River", "Ember", "Raven", "Maple", "Cedar"];
const alias = () => {
  const r = crypto.getRandomValues(new Uint8Array(2));
  return `${ADJ[r[0] % ADJ.length]} ${NOUN[r[1] % NOUN.length]}`;
};

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------
let current = "welcome";
let aroundTimer = null;
const history = [];
function show(name, { push = true } = {}) {
  if (push && current !== name) history.push(current);
  current = name;
  for (const s of $$("[data-screen]")) s.hidden = s.id !== "s-" + name;
  window.scrollTo(0, 0);
  clearInterval(aroundTimer);
  if (name === "home") { renderHome(); startListener(); loadAround(); aroundTimer = setInterval(loadAround, 15000); }
  if (name === "profile") loadProfileForm();
  if (name === "avatar") openAvatarEditor();
  if (name === "settings") {
    renderLangChips();
    $("#opt-translate").checked = translateOn();
    $("#opt-hide-ip").checked = hideIpOn();
    $("#opt-allow-id").checked = store.get("allowId", true) !== false;
  }
}
function back() {
  show(history.pop() || (store.get("token") ? "home" : "welcome"), { push: false });
}

document.addEventListener("click", (e) => {
  const go = e.target.closest("[data-go]");
  if (go) { e.preventDefault(); show(go.dataset.go); return; }
  if (e.target.closest("[data-back]")) { back(); return; }
  const start = e.target.closest("[data-start]");
  if (start) { startSearch(start.dataset.start); return; }
  const act = e.target.closest("[data-action]");
  if (act) actions[act.dataset.action]?.(act);
});

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------
function setBusy(form, busy, label) {
  const btn = $("button[type=submit]", form);
  if (!btn.dataset.label) btn.dataset.label = btn.textContent;
  btn.textContent = busy ? label : btn.dataset.label;
  btn.classList.toggle("busy", busy);
  btn.disabled = busy;
}
function formError(form, msg) { $("[data-error]", form).textContent = msg || ""; }

// Argon2id takes about a second: let the "Working…" label paint first.
const deriveAccount = async (u, p) => { await sleep(30); return new Account(u, p); };

$("#f-signup").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  const d = Object.fromEntries(new FormData(f));
  formError(f, "");
  if (d.password !== d.password2) return formError(f, "The passwords don't match");
  if (!d.password) return formError(f, "Please enter a password");
  const year = Number(d.birth);
  const thisYear = new Date().getFullYear();
  if (!/^\d{4}$/.test(d.birth || "") || year < thisYear - 120 || year > thisYear) return formError(f, "Please enter your year of birth, like 1990");
  if (thisYear - year < 18) return formError(f, "Blind Chat is only for people aged 18 and over");
  if (!f.agree.checked) return formError(f, "Please accept the rules to continue");
  setBusy(f, true, "Securing your account…");
  try {
    const acct = await deriveAccount(d.username, d.password);
    const r = await api("/api/register", { username: acct.username, publicKey: acct.publicKey(), birthYear: year, agree: true });
    store.set("vaultKey", acct.vaultKey());
    acct.free();
    signedIn(r.username, r.token, r.chatId);
    f.reset();
    toast("Welcome. You're anonymous here.");
  } catch (err) {
    formError(f, String(err.message || err));
  } finally {
    setBusy(f, false);
  }
});

async function loginWithPassword(username, password) {
  const acct = await deriveAccount(username, password);
  try {
    const { challenge } = await api("/api/challenge", { username: acct.username });
    const r = await api("/api/login", { username: acct.username, challenge, signature: acct.signLogin(challenge) });
    store.set("vaultKey", acct.vaultKey());
    return r;
  } finally {
    acct.free();
  }
}

$("#f-login").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  const d = Object.fromEntries(new FormData(f));
  formError(f, "");
  setBusy(f, true, "Checking…");
  try {
    const r = await loginWithPassword(d.username, d.password);
    signedIn(r.username, r.token);
    f.reset();
  } catch (err) {
    formError(f, String(err.message || err));
  } finally {
    setBusy(f, false);
  }
});

function signedIn(username, token, chatId) {
  store.set("token", token);
  store.set("user", username);
  if (chatId) store.set("chatId", chatId);
  refreshMe();
  history.length = 0;
  show("home", { push: false });
}

function signOut(showWelcome = true) {
  stopListener();
  store.del("token");
  store.del("user");
  store.del("chatId");
  store.del("vaultKey");
  store.del("contacts");
  store.del("recent");
  endChat("left", { silent: true });
  history.length = 0;
  if (showWelcome) show("welcome", { push: false });
  else { show("login", { push: false }); }
}

// ---------------------------------------------------------------------------
// Home, location, profile
// ---------------------------------------------------------------------------
function renderHome() {
  $("[data-username]").textContent = "@" + (store.get("user") || "");
  $("[data-chat-id]").textContent = store.get("chatId") || "····-····";
  renderContacts();
  $("[data-my-avatar]").innerHTML = avatarSVG(myAvatar(), 52, "Your avatar");
  $("[data-my-langs]").textContent = myLangs().map((c) => c.toUpperCase()).join(" ") + (translateOn() ? " · translation on" : "");
  const p = store.get("profile");
  $("[data-profile-summary]").textContent = p?.gender ? `· ${labelGender(p.gender)}, ${p.age || "?"}` : "· not set";
  $("#opt-area").checked = !!store.get("area");
  $("[data-area-status]").textContent = store.get("area") ? "Matching with people in your area first." : "";
}
const labelGender = (g) => ({ woman: "woman", man: "man", nonbinary: "non-binary" }[g] || g);

$("#opt-area").addEventListener("change", async (e) => {
  if (!e.target.checked) { store.del("area"); renderHome(); return; }
  if (!navigator.geolocation) { toast("Location isn't available on this device"); e.target.checked = false; return; }
  $("[data-area-status]").textContent = "Asking for your location…";
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      // Reduce to a ~150 km area right here; the exact position is never stored or sent.
      store.set("area", coarseArea(pos.coords.latitude, pos.coords.longitude));
      renderHome();
    },
    () => { e.target.checked = false; store.del("area"); $("[data-area-status]").textContent = "Location permission was not given."; },
    { enableHighAccuracy: false, maximumAge: 3600_000, timeout: 15000 },
  );
});

function loadProfileForm() {
  const f = $("#f-profile");
  const p = store.get("profile", {});
  for (const r of f.querySelectorAll("[name=gender]")) r.checked = r.value === p.gender;
  for (const c of f.querySelectorAll("[name=seek]")) c.checked = (p.seek || []).includes(c.value);
  f.age.value = p.age || "";
  f.about.value = p.about || "";
  formError(f, "");
}
$("#f-profile").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  const gender = f.querySelector("[name=gender]:checked")?.value;
  const seek = [...f.querySelectorAll("[name=seek]:checked")].map((x) => x.value);
  const age = parseInt(f.age.value, 10);
  if (!gender) return formError(f, "Choose what describes you");
  if (!seek.length) return formError(f, "Choose who you'd like to meet");
  if (!(age >= 18 && age <= 99)) return formError(f, "Age must be between 18 and 99");
  const about = f.about.value.trim().slice(0, 200);
  if (about && checkText(about)) return formError(f, checkText(about));
  store.set("profile", { gender, seek, age, about });
  toast("Profile saved on this device");
  if (store.get("pendingDate")) { store.del("pendingDate"); startSearch("date"); }
  else back();
});

$("#opt-hide-ip").addEventListener("change", (e) => {
  store.set("hideIp", e.target.checked);
  toast(e.target.checked ? "Your IP will be hidden from people you chat with" : "Direct peer-to-peer is on");
});

// ---------------------------------------------------------------------------
// Search + chat state
// ---------------------------------------------------------------------------
/** @type {null | {
 *   mode: string, ws: WebSocket|null, chat: Chat, initiator: boolean, ticket: string|null,
 *   pc: RTCPeerConnection|null, dc: RTCDataChannel|null, transport: "p2p"|"relay"|null,
 *   ended: boolean, peerP2P: boolean, iSentP2P: boolean, name: string, widenTimer: any, p2pTimer: any,
 *   pendingCandidates: any[], sent: number, received: number
 * }} */
let S = null;

async function startSearch(mode, { target = null, ws: givenWs = null, chat: givenChat = null, peerId = null, pick = null } = {}) {
  if (mode === "date") {
    const p = store.get("profile");
    if (!p?.gender || !p?.seek?.length || !p?.age) {
      store.set("pendingDate", true);
      toast("Set up your date profile first");
      show("profile");
      return;
    }
  }
  endChat("left", { silent: true });
  if (!givenWs) stopListener();
  const chat = givenChat || new Chat();
  S = {
    mode, ws: null, chat, initiator: false, ticket: null, pc: null, dc: null, transport: null,
    ended: false, peerP2P: false, iSentP2P: false, name: peerId || target || alias(), widenTimer: null, p2pTimer: null,
    pendingCandidates: [], sent: 0, received: 0, target, callTimer: null,
    pick, myAlias: null, peerLangs: [], peerTranslate: false,
  };
  $("#s-search").classList.toggle("date-mode", mode === "date");
  $("#s-search .vault-lock use").setAttribute("href", mode === "date" ? "#i-heart" : "#i-lock");
  $("[data-search-title]").textContent =
    mode === "date" ? "Looking for a match…" : mode === "direct" ? (target ? `Calling ${target}…` : "Opening a private line…") : pick ? `Connecting you with ${pick}…` : "Looking for someone…";
  $("[data-search-status]").textContent = "Connecting";
  show("search", { push: current !== "search" && current !== "chat" });

  let ws = givenWs;
  if (!ws) {
    try {
      ws = new WebSocket(`${WS_BASE}/ws/${mode}`, ["blindchat", store.get("token")]);
    } catch {
      return searchFailed("Can't reach the server");
    }
  }
  S.ws = ws;
  const mine = S;
  ws.onmessage = (ev) => { if (S !== mine) return; let m; try { m = JSON.parse(ev.data); } catch { return; } onLobby(m); };
  ws.onclose = () => {
    if (S !== mine) return;
    if (!S.transport && !S.ended && current === "search") searchFailed("Lost connection to the server");
    else if (S.transport === "relay" && !S.ended) endChat("lost");
  };
  ws.onerror = () => {};
}

function searchFailed(msg) {
  toast(msg);
  endChat("left", { silent: true });
  show("home", { push: false });
}

function lobbySend(obj) {
  if (S?.ws?.readyState === WebSocket.OPEN) S.ws.send(JSON.stringify(obj));
}

function onLobby(m) {
  switch (m.t) {
    case "hello": {
      S.myAlias = m.alias || null;
      if (S.mode === "direct") {
        if (S.target) lobbySend({ t: "call", id: S.target, pub: S.chat.myPublic(), langs: myLangs(), translate: translateOn(), avatar: myAvatar() });
        break;
      }
      const find = { t: "find", pub: S.chat.myPublic(), cell: store.get("area") || null, langs: myLangs(), translate: translateOn(), avatar: myAvatar(), pick: S.pick || undefined };
      if (S.mode === "date") { const p = store.get("profile"); find.gender = p.gender; find.seek = p.seek; }
      lobbySend(find);
      break;
    }
    case "waiting":
      $("[data-search-status]").textContent = m.others_waiting > 0
        ? `${m.others_waiting} other ${m.others_waiting === 1 ? "person is" : "people are"} waiting — none matched yet`
        : "Waiting for someone to join";
      if (store.get("area") && !S.widenTimer) {
        S.widenTimer = setTimeout(() => { lobbySend({ t: "widen" }); $("[data-search-status]").textContent = "Nobody nearby yet — looking further away"; }, WIDEN_AFTER_MS);
      }
      break;
    case "pick_gone":
      if (S.pick) $("[data-search-status]").textContent = `${S.pick} already started a chat. Finding someone else for you.`;
      break;
    case "ringing":
      $("[data-search-status]").textContent = "Waiting for them to accept. Ask them to keep Blind Chat open.";
      S.callTimer = setTimeout(() => { if (S && !S.transport) { lobbySend({ t: "cancel" }); searchFailed("No answer"); } }, 45000);
      break;
    case "call_result": {
      const why = {
        declined: "They declined the request",
        unavailable: "Not available. Either the ID is wrong, they're offline, or they aren't taking requests.",
        busy: "They're busy right now. Try again soon.",
        invalid: "That doesn't look like a Chat ID (format XXXX-XXXX)",
        self: "That's your own Chat ID",
        too_many: "Too many requests. Wait a few minutes.",
      }[m.r] || "Couldn't connect";
      searchFailed(why);
      break;
    }
    case "matched":
      clearTimeout(S.widenTimer);
      clearTimeout(S.callTimer);
      onMatched(m);
      break;
    case "signal":
      onSignal(m.data);
      break;
    case "relay":
      if (typeof m.data === "string") onCipher(b64.dec(m.data));
      break;
    case "p2p":
      S.peerP2P = true;
      maybeCloseLobby();
      break;
    case "peer_left":
      if (S.transport !== "p2p") endChat("left");
      break;
    case "error":
      toast(m.msg || "Error");
      if (current === "search") { endChat("left", { silent: true }); show("home", { push: false }); }
      break;
  }
}

async function onMatched(m) {
  S.initiator = !!m.initiator;
  S.ticket = m.ticket;
  let code;
  try {
    code = S.chat.complete(m.peer_pub, S.initiator);
  } catch (e) {
    toast("Secure connection failed. Finding someone else.");
    return startSearch(S.mode);
  }
  if (S.mode === "direct" && m.peer_chat_id) S.name = m.peer_chat_id;
  else if (m.peer_alias) S.name = m.peer_alias;
  S.peerLangs = Array.isArray(m.peer_langs) ? m.peer_langs : [];
  S.iKeep = false; S.theyKeep = false; S.sentContact = false;
  setKeepButton();
  if (S.mode === "direct" && ID_RE.test(S.name)) addRecent(S.name);
  S.peerTranslate = !!m.peer_translate;
  S.peerAvatar = validAvatar(m.peer_avatar) ? m.peer_avatar : "";
  openChatScreen(code, m.near);
  runLockchain(S.chat.myPublic(), m.peer_pub, code);
  languageIntro();
  if (hideIpOn()) {
    lobbySend({ t: "signal", data: { fallback: true, hidden: true } }); // tell them right away: no P2P
    useRelay("IP hidden");
  } else {
    startP2P().catch(() => fallbackToRelay());
  }
}

// ---------------------------------------------------------------------------
// WebRTC peer-to-peer
// ---------------------------------------------------------------------------
async function iceServers() {
  const cached = store.get("ice");
  if (cached && cached.exp > Date.now()) return cached.servers;
  try {
    const r = await api("/api/ice");
    store.set("ice", { servers: r.iceServers, exp: Date.now() + 30 * 60_000 });
    return r.iceServers;
  } catch {
    return [{ urls: ["stun:stun.cloudflare.com:3478"] }];
  }
}

async function startP2P() {
  if (typeof RTCPeerConnection === "undefined") throw new Error("no webrtc");
  const mine = S;
  const pc = new RTCPeerConnection({ iceServers: await iceServers() });
  if (S !== mine) { pc.close(); return; }
  S.pc = pc;
  pc.onicecandidate = (e) => { if (e.candidate) lobbySend({ t: "signal", data: { cand: e.candidate.toJSON() } }); };
  pc.onconnectionstatechange = () => {
    if (S !== mine) return;
    if (["failed", "closed"].includes(pc.connectionState) && S.transport === "p2p" && !S.ended) endChat("left");
    if (pc.connectionState === "failed" && !S.transport) fallbackToRelay();
  };
  if (S.initiator) {
    attachChannel(pc.createDataChannel("chat", { ordered: true }));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    lobbySend({ t: "signal", data: { sdp: pc.localDescription.toJSON() } });
  } else {
    pc.ondatachannel = (e) => attachChannel(e.channel);
  }
  S.p2pTimer = setTimeout(() => { if (S === mine && !S.transport) fallbackToRelay(); }, P2P_TIMEOUT_MS);
  // Replay any signals that arrived while we were still setting up.
  for (const d of S.pendingCandidates.splice(0)) await onSignal(d);
}

async function onSignal(data) {
  if (!data || S.ended) return;
  if (data.fallback) { if (!S.transport) useRelay(data.hidden ? "they hide their IP" : "direct link blocked"); return; }
  if (!S.pc) {
    if (hideIpOn() || S.transport === "relay") return; // we chose relay; ignore offers
    // Signals can arrive before our PeerConnection exists; keep them.
    S.pendingCandidates.push(data);
    return;
  }
  try {
    if (data.sdp) {
      await S.pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === "offer") {
        const answer = await S.pc.createAnswer();
        await S.pc.setLocalDescription(answer);
        lobbySend({ t: "signal", data: { sdp: S.pc.localDescription.toJSON() } });
      }
      for (const c of S.pendingCandidates.splice(0)) await onSignal(c);
    } else if (data.cand) {
      if (!S.pc.remoteDescription) { S.pendingCandidates.push(data); return; }
      await S.pc.addIceCandidate(data.cand).catch(() => {});
    }
  } catch {
    fallbackToRelay();
  }
}

function attachChannel(dc) {
  S.dc = dc;
  dc.binaryType = "arraybuffer";
  const mine = S;
  dc.onopen = () => {
    if (S !== mine || S.transport) return;
    clearTimeout(S.p2pTimer);
    S.transport = "p2p";
    setLinkState("p2p", "Direct · peer-to-peer");
    sys("Connected directly. The server is no longer involved.");
    lobbySend({ t: "p2p" });
    S.iSentP2P = true;
    maybeCloseLobby();
    chatReady();
  };
  dc.onmessage = (e) => { if (S === mine) onCipher(new Uint8Array(e.data)); };
  dc.onclose = () => { if (S === mine && S.transport === "p2p" && !S.ended) endChat("left"); };
}

// Once both sides are peer-to-peer, drop the server connection entirely.
function maybeCloseLobby() {
  if (S?.iSentP2P && S?.peerP2P && S.ws) {
    const ws = S.ws;
    S.ws = null;
    setTimeout(() => ws.close(1000, "p2p"), 300);
  }
}

function fallbackToRelay() {
  if (!S || S.transport || S.ended) return;
  lobbySend({ t: "signal", data: { fallback: true } });
  useRelay("direct link blocked");
}

function useRelay(why) {
  clearTimeout(S.p2pTimer);
  try { S.pc?.close(); } catch {}
  S.pc = null; S.dc = null;
  S.transport = "relay";
  setLinkState("relay", "Relayed · " + why);
  sys("Messages pass through our relay, still end-to-end encrypted. We can't read them.");
  chatReady();
}

// ---------------------------------------------------------------------------
// Encrypted messages
// ---------------------------------------------------------------------------
function sendFrame(obj) {
  if (!S?.transport || S.ended) return false;
  let ct;
  try { ct = S.chat.encrypt(JSON.stringify(obj)); } catch { return false; }
  try {
    if (S.transport === "p2p" && S.dc?.readyState === "open") S.dc.send(ct);
    else if (S.transport === "relay") lobbySend({ t: "relay", data: b64.enc(ct) });
    else return false;
  } catch { return false; }
  return true;
}

function onCipher(bytes) {
  if (!S || S.ended) return;
  let frame;
  try { frame = JSON.parse(S.chat.decrypt(bytes)); } catch { return; } // tampered or replayed: drop
  switch (frame.t) {
    case "msg":
      if (typeof frame.body !== "string" || checkText(frame.body)) return; // text only, enforced on receive too
      {
        const li = addMsg(frame.body, "them", true);
        if (typeof frame.lang === "string" && frame.lang.length <= 12) maybeTranslate(li, frame.body, frame.lang);
      }
      S.received++;
      setTyping(false);
      break;
    case "typing":
      setTyping(true);
      break;
    case "profile":
      if (S.mode === "date") showPeerCard(frame);
      break;
    case "bye":
      endChat("left");
      break;
    case "keep":
      S.theyKeep = true;
      if (S.iKeep) sendMyContact();
      else sys(`${S.name} would like to keep in touch. Tap ☆ Keep in touch to agree; you'll both be saved in each other's contacts.`);
      break;
    case "contact":
      if (S.iKeep && typeof frame.chatId === "string" && ID_RE.test(frame.chatId)) {
        addContact(frame.chatId, S.name);
        sys(`Saved ${S.name} (${frame.chatId}) to your contacts.`);
        setKeepButton();
      }
      break;
  }
}

function chatReady() {
  finishLockchain(S.transport);
  const input = $("[data-input]");
  input.disabled = false;
  $(".send").disabled = !input.value.trim();
  if (matchMedia("(pointer: fine)").matches) input.focus();
  if (S.mode === "date") {
    const p = store.get("profile", {});
    sendFrame({ t: "profile", gender: p.gender, age: p.age, about: p.about || "" });
  }
}

// ---------------------------------------------------------------------------
// Chat UI
// ---------------------------------------------------------------------------
function openChatScreen(code, near) {
  $("[data-log]").replaceChildren();
  $("[data-peer-name]").textContent = S.name;
  $("[data-peer-avatar]").innerHTML = avatarSVG(S.peerAvatar || "", 36, S.name);
  $("[data-safety]").textContent = code;
  $("[data-ended]").hidden = true;
  $("[data-typing]").hidden = true;
  $("[data-peer-card]").hidden = true;
  $("[data-composer]").hidden = false;
  $(".chat-foot").hidden = false;
  $("[data-count]").textContent = "";
  const input = $("[data-input]");
  input.value = "";
  input.disabled = true;
  autosize(input);
  setLinkState("", "Connecting securely…");
  sys(S.mode === "direct"
    ? `Private line with ${S.name}. Only the two of you can read this.`
    : `You're chatting with a stranger${S.mode === "date" ? " who'd like to meet someone like you" : ""}${near ? " · nearby" : ""}. Say hi.`);
  show("chat", { push: false });
}

function setLinkState(cls, text) {
  const el = $("[data-link-state]");
  el.className = "link-state " + cls;
  el.textContent = text;
}

function addMsg(text, who, scramble = false) {
  const li = document.createElement("li");
  li.className = "msg " + who;
  li.textContent = text; // never innerHTML: links stay plain text
  li._ready = scramble && !REDUCED && text.length <= 400 ? decryptEffect(li, text) : Promise.resolve();
  const log = $("[data-log]");
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.append(li);
  if (stick || who === "me") log.scrollTop = log.scrollHeight;
  return li;
}

function sys(text) {
  const li = document.createElement("li");
  li.className = "sys";
  li.textContent = text;
  $("[data-log]").append(li);
}

function showPeerCard(p) {
  const card = $("[data-peer-card]");
  const age = Number.isInteger(p.age) && p.age >= 18 && p.age <= 99 ? p.age : "?";
  const about = typeof p.about === "string" && !checkText(p.about) ? p.about.slice(0, 200) : "";
  card.replaceChildren();
  const av = document.createElement("span"); av.innerHTML = avatarSVG(S.peerAvatar || "", 44, S.name);
  card.append(av.firstChild);
  const k = document.createElement("div"); k.className = "k"; k.textContent = "Their profile ♥";
  const line = document.createElement("div"); line.textContent = `${labelGender(p.gender) || "—"}, ${age}`;
  card.append(k, line);
  if (about) { const a = document.createElement("div"); a.className = "muted"; a.textContent = "“" + about + "”"; card.append(a); }
  card.hidden = false;
}

let typingTimer;
function setTyping(on) {
  $("[data-typing]").textContent = `${S?.name || "Stranger"} is typing…`;
  $("[data-typing]").hidden = !on;
  clearTimeout(typingTimer);
  if (on) typingTimer = setTimeout(() => ($("[data-typing]").hidden = true), 4000);
}

function autosize(t) { t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight + 2, 140) + "px"; }

const input = $("[data-input]");
let lastTypingSent = 0;
input.addEventListener("input", () => {
  autosize(input);
  const len = [...input.value].length;
  $(".send").disabled = !input.value.trim() || !S?.transport;
  $("[data-count]").textContent = len > 800 ? `${len}/1000` : "";
  if (S?.transport && Date.now() - lastTypingSent > 2500 && input.value) { lastTypingSent = Date.now(); sendFrame({ t: "typing" }); }
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && matchMedia("(pointer: fine)").matches) { e.preventDefault(); $("[data-composer]").requestSubmit(); }
});
// Text only: refuse pasted or dropped files and images.
input.addEventListener("paste", (e) => {
  if ([...(e.clipboardData?.items || [])].some((i) => i.kind === "file")) { e.preventDefault(); toast("Only text can be sent"); }
});
for (const ev of ["drop", "dragover"]) document.addEventListener(ev, (e) => { e.preventDefault(); if (ev === "drop") toast("Only text can be sent"); });

$("[data-composer]").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = input.value.replace(/\s+$/, "");
  const problem = checkText(text);
  if (problem) { if (text.trim()) toast(problem); return; }
  if (!sendFrame({ t: "msg", body: text, lang: myLangs()[0] })) { toast("Not connected"); return; }
  addMsg(text, "me");
  S.sent++;
  input.value = "";
  autosize(input);
  $(".send").disabled = true;
  $("[data-count]").textContent = "";
});

function endChat(reason, { silent = false } = {}) {
  if (!S) return;
  const s = S;
  if (!s.ended && s.transport) sendFrameFor(s, { t: "bye" });
  s.ended = true;
  clearTimeout(s.widenTimer);
  clearTimeout(s.p2pTimer);
  clearTimeout(s.callTimer);
  try { s.ws && s.ws.readyState === WebSocket.OPEN && s.ws.send(JSON.stringify({ t: "leave" })); } catch {}
  setTimeout(() => { try { s.ws?.close(1000); } catch {} try { s.dc?.close(); } catch {} try { s.pc?.close(); } catch {} }, 150);
  try { s.chat.close(); s.chat.free(); } catch {}
  if (silent) { S = null; return; }
  $("[data-input]").disabled = true;
  $(".send").disabled = true;
  $("[data-composer]").hidden = true;
  $("[data-typing]").hidden = true;
  $("[data-ended-text]").textContent = reason === "me" ? "You left the chat. The keys are destroyed." : reason === "lost" ? "Connection lost." : `${s.name} left the chat.`;
  $("[data-ended]").hidden = false;
  $(".chat-foot").hidden = true;
  // keep S (ended) so Report still works with its ticket
}
function sendFrameFor(s, obj) { const prev = S; S = s; try { sendFrame(obj); } finally { S = prev; } }

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
const actions = {
  "av-random"() { avDraft = randomCustom(); renderAvatarEditor(); },
  "av-save"() { store.set("avatar", avDraft); toast("Saved your look"); back(); },
  keep() {
    if (!S || S.ended || !S.transport) return toast("Not connected");
    if (S.mode === "direct") {
      if (!ID_RE.test(S.name)) return;
      addContact(S.name, S.name);
      setKeepButton();
      return toast("Saved to your contacts");
    }
    if (S.iKeep) return;
    S.iKeep = true;
    setKeepButton();
    sendFrame({ t: "keep" });
    if (S.theyKeep) sendMyContact();
    else sys("You asked to keep in touch. If they agree, you'll both get each other's Chat ID.");
  },
  async "copy-id"() {
    const id = store.get("chatId");
    if (!id) return;
    try { await navigator.clipboard.writeText(id); toast("Chat ID copied"); } catch { toast(id); }
  },
  async "rotate-id"() {
    if (!confirm("Get a new Chat ID? Your old ID stops working, so people who had it can't reach you anymore.")) return;
    try {
      const r = await api("/api/chat-id/rotate", {});
      store.set("chatId", r.chatId);
      renderHome();
      restartListener();
      toast("New Chat ID: " + r.chatId);
    } catch (e) { toast(e.message); }
  },
  "accept-call"() { acceptIncoming(); },
  "decline-call"() { declineIncoming(); },
  "cancel-search"() { endChat("left", { silent: true }); show("home", { push: false }); },
  end() {
    if (!S || S.ended) { const m = S?.mode; S = null; return m ? show("home", { push: false }) : null; }
    if (S.sent + S.received > 0 && !confirm("Leave this chat? The conversation will be gone for good.")) return;
    endChat("me");
  },
  next() { const mode = S?.mode || "talk"; endChat("me", { silent: true }); startSearch(mode); },
  home() { endChat("me", { silent: true }); show("home", { push: false }); },
  safety() {
    alert(`Safety code: ${$("[data-safety]").textContent}\n\nYour chat partner sees a code too. If both codes are the same, nobody — not even our server — is secretly in the middle.\n\nIt's safe to compare codes inside the chat.`);
  },
  report() {
    if (!S?.ticket) return toast("Nothing to report yet");
    const f = $("#f-report"); f.reset(); formError(f, "");
    $("[data-sheet]").hidden = false;
  },
  "close-sheet"() { $("[data-sheet]").hidden = true; },
  async block() {
    try { await api("/api/block", { ticket: S.ticket }); toast("Blocked. You won't be matched again."); }
    catch (e) { toast(e.message); }
    $("[data-sheet]").hidden = true;
    endChat("me");
  },
  logout() { if (confirm("Log out on this device?")) signOut(true); },
  async delete() {
    if (!confirm("Delete your account permanently? Your username will be freed and this can't be undone.")) return;
    const password = prompt("Enter your password to confirm");
    if (!password) return;
    try {
      const acct = await deriveAccount(store.get("user"), password);
      try {
        const { challenge } = await api("/api/challenge", { username: acct.username });
        await api("/api/delete", { challenge, signature: acct.signLogin(challenge) });
      } finally { acct.free(); }
      store.del("profile"); store.del("area"); store.del("hideIp"); store.del("ice");
      signOut(true);
      toast("Your account has been deleted");
    } catch (e) { toast(e.message); }
  },
};

$("#f-report").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  const reason = f.querySelector("[name=reason]:checked")?.value;
  if (!reason) return formError(f, "Choose a reason");
  setBusy(f, true, "Sending…");
  try {
    await api("/api/report", { ticket: S.ticket, reason, note: f.note.value.trim() });
    $("[data-sheet]").hidden = true;
    toast("Thanks. They've been reported and blocked.");
    endChat("me");
  } catch (err) {
    formError(f, err.message);
  } finally {
    setBusy(f, false);
  }
});
$("[data-sheet]").addEventListener("click", (e) => { if (e.target === e.currentTarget) e.currentTarget.hidden = true; });

// Leaving the page ends the chat cleanly.
addEventListener("pagehide", () => { if (S && !S.ended) endChat("me", { silent: true }); });

// ---------------------------------------------------------------------------
// Languages and on-device translation
// ---------------------------------------------------------------------------
function myLangs() {
  const l = store.get("langs");
  if (Array.isArray(l) && l.length) return l;
  const nav = (navigator.language || "en").split("-")[0].toLowerCase();
  return [/^[a-z]{2,3}$/.test(nav) ? nav : "en"];
}
// Both privacy-friendly options are ON unless the person turns them off.
function translateOn() { return store.get("translate", true) !== false; }
function hideIpOn() { return store.get("hideIp", true) !== false; }
let displayNames = null;
function langName(code) {
  try { displayNames ||= new Intl.DisplayNames([myLangs()[0], "en"], { type: "language" }); return displayNames.of(code) || code; } catch { return code; }
}

function renderLangChips() {
  const order = myLangs();
  for (const cb of $$("#f-langs [name=lang]")) {
    const i = order.indexOf(cb.value);
    cb.checked = i >= 0;
    const span = cb.nextElementSibling;
    $(".order", span)?.remove();
    if (i >= 0) { const o = document.createElement("b"); o.className = "order"; o.textContent = i === 0 ? "MAIN" : String(i + 1); span.append(o); }
  }
}
$("#f-langs").addEventListener("change", (e) => {
  if (e.target.name !== "lang") return;
  let l = [...myLangs()];
  const v = e.target.value;
  if (e.target.checked) { if (!l.includes(v)) l.push(v); }
  else l = l.filter((x) => x !== v);
  if (!l.length) { e.target.checked = true; return toast("Keep at least one language"); }
  if (l.length > 5) { e.target.checked = false; return toast("Up to 5 languages"); }
  store.set("langs", l);
  displayNames = null;
  renderLangChips();
});
$("#opt-translate").addEventListener("change", (e) => {
  store.set("translate", e.target.checked);
  toast(e.target.checked ? "You can now match across languages" : "You'll only match people who share your language");
});

// Who's waiting in Talk: random names and languages, refreshed while Home is open.
async function loadAround() {
  if (current !== "home" || !store.get("token")) return;
  try { renderAround(await api("/api/around?mode=talk")); } catch {}
}
function renderAround(r) {
  const box = $("[data-around]");
  box.replaceChildren();
  $("[data-around-count]").textContent = r.waiting ? `${r.waiting} waiting` : "";
  if (!r.people?.length) {
    const p = document.createElement("div");
    p.className = "around-empty";
    p.textContent = "Nobody is waiting right now. Tap Talk and you'll be first in line.";
    box.append(p);
    return;
  }
  for (const pp of r.people) {
    const b = document.createElement("button");
    b.className = "person";
    b.title = `Chat with ${pp.alias}`;
    const dot = document.createElement("span"); dot.innerHTML = avatarSVG(validAvatar(pp.avatar) ? pp.avatar : "", 24, pp.alias);
    const nm = document.createElement("span"); nm.textContent = pp.alias;
    const lg = document.createElement("span"); lg.className = "lg"; lg.textContent = (pp.langs || []).map((c) => c.toUpperCase()).join(" ");
    lg.title = (pp.langs || []).map(langName).join(", ");
    b.append(dot.firstChild, nm, lg);
    if (pp.translate) { const tr = document.createElement("span"); tr.className = "tr"; tr.textContent = "⇄"; tr.title = "Happy to use translation"; b.append(tr); }
    b.addEventListener("click", () => startSearch("talk", { pick: pp.alias }));
    box.append(b);
  }
}

function sysButton(text, label, onClick) {
  const li = document.createElement("li");
  li.className = "sys";
  li.textContent = text + " ";
  const b = document.createElement("button");
  b.textContent = label;
  b.addEventListener("click", async () => { b.disabled = true; await onClick(); li.remove(); });
  li.append(document.createElement("br"), b);
  $("[data-log]").append(li);
}

function languageIntro() {
  const mine = myLangs();
  const theirs = S.peerLangs || [];
  if (S.myAlias && S.mode !== "direct") sys(`You appear to them as ${S.myAlias}.`);
  if (theirs.length) sys(`${S.name} chats in ${theirs.map(langName).join(", ")}.`);
  const shared = theirs.length === 0 || theirs.some((l) => mine.includes(l));
  if (shared) return;
  if (!translateOn()) { sys("You don't share a language. Turn on translation in Settings to have their messages translated on this device."); return; }
  prepareTranslation(theirs[0], mine[0]);
}

// On-device translation: Chrome/Edge built-in Translator API. Text never leaves the device.
const trCache = new Map();
async function getTranslator(from, to, allowDownload) {
  if (!("Translator" in self) || from === to) return null;
  const key = from + ">" + to;
  if (trCache.has(key)) return trCache.get(key);
  let av;
  try { av = await Translator.availability({ sourceLanguage: from, targetLanguage: to }); } catch { return null; }
  if (av === "unavailable") return null;
  if (av !== "available" && !allowDownload) return null;
  try {
    const t = await Translator.create({ sourceLanguage: from, targetLanguage: to });
    trCache.set(key, t);
    return t;
  } catch { return null; }
}
async function prepareTranslation(from, to) {
  if (!from || !to || from === to) return;
  const pair = `${langName(from)} → ${langName(to)}`;
  if (!("Translator" in self)) {
    sys(`Translation (${pair}) isn't available in this browser. It works on-device in Chrome and Edge on computers. You'll see their original words.`);
    return;
  }
  let av = "unavailable";
  try { av = await Translator.availability({ sourceLanguage: from, targetLanguage: to }); } catch {}
  if (av === "available") { await getTranslator(from, to, false); sys(`Translating ${pair} on this device.`); return; }
  if (av === "unavailable") { sys(`This browser can't translate ${pair} yet. You'll see their original words.`); return; }
  sysButton(`Translation ${pair} needs a one-time language pack on this device.`, "Download and translate", async () => {
    const t = await getTranslator(from, to, true);
    sys(t ? `Translating ${pair} on this device.` : "The language pack couldn't be downloaded.");
  });
}
async function maybeTranslate(li, text, from) {
  const to = myLangs()[0];
  if (!translateOn() || myLangs().includes(from)) return;
  const t = await getTranslator(from, to, false);
  if (!t) return;
  let out;
  try { out = await t.translate(text); } catch { return; }
  await li._ready;
  if (!li.isConnected || !out) return;
  let showingOriginal = false;
  const render = () => {
    li.textContent = showingOriginal ? text : out;
    const note = document.createElement("span");
    note.className = "tr-note";
    note.textContent = showingOriginal ? `Original (${langName(from)}) · ` : `Translated from ${langName(from)} on this device · `;
    const b = document.createElement("button");
    b.textContent = showingOriginal ? "show translation" : "show original";
    b.addEventListener("click", () => { showingOriginal = !showingOriginal; render(); });
    note.append(b);
    li.append(note);
  };
  render();
}

// ---------------------------------------------------------------------------
// Avatar: ready-made icons or a custom character (hat, hair, glasses…). Drawn, never a photo.
// ---------------------------------------------------------------------------
function myAvatar() {
  let a = store.get("avatar");
  if (!validAvatar(a)) { a = randomCustom(); store.set("avatar", a); }
  return a;
}
let avDraft = null;
let avTab = "preset";
const PRESET_NAMES = { fox: "Fox", owl: "Owl", cat: "Cat", bear: "Bear", ghost: "Ghost", robot: "Robot", moon: "Moon", alien: "Alien" };
function openAvatarEditor() {
  avDraft = myAvatar();
  avTab = avDraft.startsWith("p:") ? "preset" : "custom";
  renderAvatarEditor();
}
function renderAvatarEditor() {
  $("[data-av-preview]").innerHTML = avatarSVG(avDraft, 132, "Preview");
  for (const t of $$("[data-av-tab]")) t.setAttribute("aria-selected", String(t.dataset.avTab === avTab));
  for (const p of $$("[data-av-panel]")) p.hidden = p.dataset.avPanel !== avTab;
  // ready-made grid
  const grid = $("[data-av-panel=preset]");
  grid.replaceChildren(...PRESETS.map((id) => {
    const b = document.createElement("button");
    b.setAttribute("aria-pressed", String(avDraft === "p:" + id));
    b.innerHTML = avatarSVG("p:" + id, 56, PRESET_NAMES[id]);
    const l = document.createElement("span"); l.textContent = PRESET_NAMES[id];
    b.append(l);
    b.addEventListener("click", () => { avDraft = "p:" + id; renderAvatarEditor(); });
    return b;
  }));
  // custom builder
  const d = avDraft.startsWith("c:") ? decodeAvatar(avDraft) : decodeAvatar(randomCustom());
  const parts = $("[data-parts]");
  parts.replaceChildren(...Object.entries(PARTS).map(([key, part]) => {
    const wrap = document.createElement("div"); wrap.className = "part";
    const t = document.createElement("b"); t.textContent = part.label;
    const opts = document.createElement("div"); opts.className = "opts";
    part.options.forEach((opt, i) => {
      const b = document.createElement("button");
      const isColor = opt.startsWith("#");
      if (isColor) { b.className = "swatch"; b.style.background = opt; b.setAttribute("aria-label", `${part.label} ${i + 1}`); }
      else b.textContent = opt;
      b.setAttribute("aria-pressed", String(avDraft.startsWith("c:") && d[key] === i));
      b.addEventListener("click", () => { d[key] = i; avDraft = encodeAvatar(d); renderAvatarEditor(); });
      opts.append(b);
    });
    wrap.append(t, opts);
    return wrap;
  }));
}
for (const t of $$("[data-av-tab]")) t.addEventListener("click", () => {
  avTab = t.dataset.avTab;
  if (avTab === "custom" && !avDraft.startsWith("c:")) avDraft = randomCustom();
  if (avTab === "preset" && !avDraft.startsWith("p:")) avDraft = "p:" + PRESETS[0];
  renderAvatarEditor();
});

// ---------------------------------------------------------------------------
// Saved contacts: kept on this device and backed up encrypted (vault key from the password)
// ---------------------------------------------------------------------------
const ID_RE = /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/;
const contactsList = () => store.get("contacts", []);
function sendMyContact() {
  if (S.sentContact || !store.get("chatId")) return;
  S.sentContact = true;
  sendFrame({ t: "contact", chatId: store.get("chatId") });
}
function setKeepButton() {
  const b = $(".chat-foot .keep");
  if (!b || !S) return;
  const saved = S.mode === "direct" ? contactsList().some((c) => c.chatId === S.name) : S.iKeep;
  b.classList.toggle("on", !!saved);
  b.textContent = S.mode === "direct" ? (saved ? "★ Saved" : "☆ Save contact") : (saved ? "★ Asked to keep in touch" : "☆ Keep in touch");
}
function addContact(chatId, name) {
  const list = contactsList().filter((c) => c.chatId !== chatId);
  list.unshift({ chatId, name: String(name || chatId).slice(0, 40), savedAt: Date.now() });
  saveContacts(list.slice(0, 150));
}
function addRecent(chatId) {
  const r = store.get("recent", []).filter((x) => x.chatId !== chatId);
  r.unshift({ chatId, at: Date.now() });
  store.set("recent", r.slice(0, 8));
}
function setSync(text) { const el = $("[data-contacts-sync]"); if (el) el.textContent = text; }
async function saveContacts(list) {
  store.set("contacts", list);
  renderContacts();
  const k = store.get("vaultKey");
  if (!k) { setSync("this device only"); return; }
  try { await api("/api/vault", { blob: sealVault(k, JSON.stringify(list)) }); setSync("encrypted backup ✓"); }
  catch { setSync("backup failed"); }
}
async function loadVault() {
  const k = store.get("vaultKey");
  if (!k) { setSync(contactsList().length ? "this device only" : ""); return; }
  try {
    const r = await api("/api/vault");
    const remote = r.blob ? JSON.parse(openVault(k, r.blob)) : [];
    const byId = new Map();
    for (const c of [...remote, ...contactsList()]) {
      if (!c || !ID_RE.test(c.chatId)) continue;
      const old = byId.get(c.chatId);
      if (!old || (c.savedAt || 0) > (old.savedAt || 0)) byId.set(c.chatId, c);
    }
    const merged = [...byId.values()].sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    store.set("contacts", merged);
    if (JSON.stringify(merged) !== JSON.stringify(remote) && merged.length) await saveContacts(merged);
    else { renderContacts(); setSync(merged.length ? "encrypted backup ✓" : ""); }
  } catch { setSync("couldn't unlock backup"); }
}
function contactRow(c, saved) {
  const li = document.createElement("li");
  li.className = "contact";
  const who = document.createElement("div"); who.className = "who2";
  const b = document.createElement("b"); b.textContent = c.name || c.chatId;
  const id = document.createElement("span"); id.textContent = c.chatId;
  who.append(b, id);
  const chat = document.createElement("button"); chat.className = "btn primary"; chat.textContent = "Chat";
  chat.addEventListener("click", () => startSearch("direct", { target: c.chatId }));
  li.append(who, chat);
  if (saved) {
    const ren = document.createElement("button"); ren.className = "icon-btn"; ren.textContent = "✎"; ren.title = "Rename"; ren.setAttribute("aria-label", "Rename " + (c.name || c.chatId));
    ren.addEventListener("click", () => {
      const n = prompt("Name for this contact (only you see it)", c.name || "");
      if (n === null) return;
      saveContacts(contactsList().map((x) => (x.chatId === c.chatId ? { ...x, name: n.trim().slice(0, 40) || x.chatId, savedAt: Date.now() } : x)));
    });
    const del = document.createElement("button"); del.className = "icon-btn"; del.textContent = "✕"; del.title = "Remove"; del.setAttribute("aria-label", "Remove " + (c.name || c.chatId));
    del.addEventListener("click", () => {
      if (!confirm(`Remove ${c.name || c.chatId} from your contacts?`)) return;
      saveContacts(contactsList().filter((x) => x.chatId !== c.chatId));
    });
    li.append(ren, del);
  } else {
    const save = document.createElement("button"); save.className = "icon-btn"; save.textContent = "☆"; save.title = "Save contact"; save.setAttribute("aria-label", "Save " + c.chatId);
    save.addEventListener("click", () => addContact(c.chatId, c.chatId));
    li.append(save);
  }
  return li;
}
function renderContacts() {
  const box = $("[data-contacts]");
  if (!box) return;
  const list = contactsList();
  box.replaceChildren();
  if (!list.length) {
    const p = document.createElement("li"); p.className = "contacts-empty";
    p.textContent = "No saved contacts yet.";
    box.append(p);
  } else for (const c of list) box.append(contactRow(c, true));
  const savedIds = new Set(list.map((c) => c.chatId));
  const recent = store.get("recent", []).filter((r) => !savedIds.has(r.chatId));
  $("[data-recent-wrap]").hidden = !recent.length;
  const rb = $("[data-recent]");
  rb.replaceChildren(...recent.map((r) => contactRow(r, false)));
}

// ---------------------------------------------------------------------------
// Account info (Chat ID, request setting)
// ---------------------------------------------------------------------------
async function refreshMe() {
  try {
    const r = await api("/api/me");
    store.set("chatId", r.chatId);
    store.set("allowId", !!r.allowIdRequests);
    if (current === "home") renderHome();
    restartListener();
    loadVault();
  } catch (e) {
    // Logs out if the session expired or the account was banned.
    if (/banned/i.test(e.message)) { signOut(true); toast(e.message, 5000); }
  }
}

$("#opt-allow-id").addEventListener("change", async (e) => {
  const on = e.target.checked;
  try {
    await api("/api/settings", { allowIdRequests: on });
    store.set("allowId", on);
    toast(on ? "People with your Chat ID can send you requests" : "Nobody can reach you by Chat ID now");
    restartListener();
  } catch (err) { e.target.checked = !on; toast(err.message); }
});

// Chat ID input: uppercase, only allowed letters, auto dash.
const ID_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const findInput = $("#find-id-input");
findInput.addEventListener("input", () => {
  let v = findInput.value.toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");
  v = [...v].filter((c) => ID_ALPHABET.includes(c)).join("").slice(0, 8);
  findInput.value = v.length > 4 ? v.slice(0, 4) + "-" + v.slice(4) : v;
});
$("[data-find-id]").addEventListener("submit", (e) => {
  e.preventDefault();
  const id = findInput.value;
  if (!/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/.test(id)) return toast("Enter a Chat ID like K7Q2-9DXM");
  if (id === store.get("chatId")) return toast("That's your own Chat ID");
  findInput.value = "";
  startSearch("direct", { target: id });
});

// ---------------------------------------------------------------------------
// Private line: while on Home, listen for requests by Chat ID.
// The socket sleeps on the server between messages, so it costs nothing while idle.
// ---------------------------------------------------------------------------
let L = null;
function setListen(text, on) {
  const el = $("[data-listen]");
  el.textContent = text;
  el.classList.toggle("on", !!on);
}
function startListener() {
  if (L || !store.get("token") || store.get("allowId", true) === false || current !== "home" || (S && !S.ended)) {
    if (store.get("allowId", true) === false) setListen("requests off", false);
    return;
  }
  let ws;
  try { ws = new WebSocket(`${WS_BASE}/ws/direct`, ["blindchat", store.get("token")]); } catch { return; }
  const me = { ws, ping: setInterval(() => ws.readyState === 1 && ws.send("ping"), 25000), from: null, timer: null };
  L = me;
  setListen("connecting", false);
  ws.onmessage = (ev) => {
    if (L !== me) return;
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    switch (m.t) {
      case "hello": ws.send(JSON.stringify({ t: "listen" })); break;
      case "listening": setListen("listening", true); break;
      case "listen_off": setListen("requests off", false); break;
      case "incoming": showIncoming(m.from); break;
      case "call_cancelled": hideIncoming(); toast("The request was cancelled"); break;
    }
  };
  ws.onclose = () => {
    if (L !== me) return;
    clearInterval(me.ping);
    L = null;
    hideIncoming();
    setListen("offline", false);
    if (current === "home") setTimeout(startListener, 4000);
  };
}
function stopListener() {
  if (!L) return;
  const me = L;
  L = null;
  clearInterval(me.ping);
  hideIncoming();
  try { me.ws.close(1000); } catch {}
  setListen("offline", false);
}
function restartListener() { stopListener(); startListener(); }

let incomingTimer = null;
function showIncoming(from) {
  if (!L) return;
  L.from = from;
  $("[data-incoming-from]").textContent = from;
  $("[data-incoming]").hidden = false;
  let left = 30;
  $("[data-incoming-timer]").textContent = `(${left})`;
  clearInterval(incomingTimer);
  incomingTimer = setInterval(() => {
    left--;
    $("[data-incoming-timer]").textContent = `(${left})`;
    if (left <= 0) declineIncoming();
  }, 1000);
  try { navigator.vibrate?.([120, 80, 120]); } catch {}
}
function hideIncoming() {
  clearInterval(incomingTimer);
  $("[data-incoming]").hidden = true;
}
function declineIncoming() {
  hideIncoming();
  if (L?.ws.readyState === 1) L.ws.send(JSON.stringify({ t: "decline" }));
}
function acceptIncoming() {
  if (!L || L.ws.readyState !== 1) { hideIncoming(); return toast("The request expired"); }
  hideIncoming();
  const me = L;
  L = null; // this socket now carries the chat
  clearInterval(me.ping);
  const chat = new Chat();
  startSearch("direct", { ws: me.ws, chat, peerId: me.from });
  me.ws.send(JSON.stringify({ t: "accept", pub: chat.myPublic(), langs: myLangs(), translate: translateOn(), avatar: myAvatar() }));
  me.ws.onclose = () => { if (S && S.ws === me.ws && !S.transport && !S.ended) searchFailed("Lost connection to the server"); else if (S && S.ws === me.ws && S.transport === "relay" && !S.ended) endChat("lost"); };
}

// ---------------------------------------------------------------------------
// The lock chain: shows the real key exchange, step by step.
// Only PUBLIC values are shown (one-time public keys, the safety code).
// ---------------------------------------------------------------------------
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches;
const HEX = "0123456789abcdef";
const b64hex = (b) => [...b64.dec(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const groupHex = (h) => h.slice(0, 16).replace(/(.{4})/g, "$1 ").trim().toUpperCase();

function scrambleTo(el, finalText, ms = 650) {
  if (REDUCED) { el.textContent = finalText; return Promise.resolve(); }
  return new Promise((done) => {
    const start = performance.now();
    const tick = (t) => {
      const k = Math.min(1, (t - start) / ms);
      const fixed = Math.floor(finalText.length * k);
      let out = finalText.slice(0, fixed);
      for (let i = fixed; i < finalText.length; i++) out += finalText[i] === " " ? " " : HEX[(Math.random() * 16) | 0].toUpperCase();
      el.textContent = out;
      if (k < 1) requestAnimationFrame(tick); else done();
    };
    requestAnimationFrame(tick);
  });
}

let lockRun = 0;
async function runLockchain(myPub, peerPub, code) {
  const run = ++lockRun;
  const box = $("[data-lockchain]");
  box.classList.remove("done");
  $("[data-lc-title]").textContent = "ESTABLISHING SECRET CHANNEL";
  const blocks = $$(".lc-block", box), links = $$(".lc-link", box);
  blocks.forEach((b) => { b.classList.remove("ok", "active"); });
  links.forEach((l) => l.classList.remove("ok"));
  $("[data-lc-val]", blocks[3]).textContent = "OPEN";
  $(".lc-lock use", blocks[3]).setAttribute("href", "#i-unlock");
  const values = [groupHex(b64hex(myPub)), groupHex(b64hex(peerPub)), "SAFETY " + code];
  for (let i = 0; i < 3; i++) {
    if (run !== lockRun) return;
    blocks[i].classList.add("active");
    await scrambleTo($("[data-lc-val]", blocks[i]), values[i]);
    blocks[i].classList.replace("active", "ok");
    links[i].classList.add("ok");
  }
  if (run !== lockRun) return;
  blocks[3].classList.add("active");
  $("[data-lc-val]", blocks[3]).textContent = "CONNECTING…";
  if (S?.transport) finishLockchain(S.transport);
}

async function finishLockchain(transport) {
  const run = lockRun;
  const box = $("[data-lockchain]");
  const blocks = $$(".lc-block", box);
  if (!blocks[2].classList.contains("ok")) return; // runLockchain will call back when it gets there
  if (blocks[3].classList.contains("ok")) return;
  blocks[3].classList.remove("active");
  blocks[3].classList.add("ok");
  $(".lc-lock use", blocks[3]).setAttribute("href", "#i-lock");
  await scrambleTo($("[data-lc-val]", blocks[3]), transport === "p2p" ? "LOCKED · PEER-TO-PEER" : "LOCKED · RELAYED", 400);
  $("[data-lc-title]").textContent = "CHANNEL LOCKED — ONLY YOU TWO HAVE THE KEYS";
  setTimeout(() => { if (run === lockRun) box.classList.add("done"); }, 3200);
}

// Received messages briefly "decrypt" from scrambled glyphs into the real text.
function decryptEffect(li, text) {
  return new Promise((resolve) => {
  li.classList.add("decrypting");
  const glyphs = "▓▒░█▚▞#%&@$01";
  const ms = Math.min(700, 180 + text.length * 8);
  const start = performance.now();
  const tick = (t) => {
    if (!li.isConnected) return;
    const k = Math.min(1, (t - start) / ms);
    const fixed = Math.floor(text.length * k);
    let out = text.slice(0, fixed);
    for (let i = fixed; i < text.length; i++) out += /\s/.test(text[i]) ? text[i] : glyphs[(Math.random() * glyphs.length) | 0];
    li.textContent = out;
    if (k < 1) requestAnimationFrame(tick);
    else { li.textContent = text; li.classList.remove("decrypting"); resolve(); }
  };
  requestAnimationFrame(tick);
  });
}

// ---------------------------------------------------------------------------
// Background: faint columns of hex drifting down, like encrypted traffic.
// Cheap: ~12 frames a second, paused when the tab is hidden, static if reduced motion.
// ---------------------------------------------------------------------------
(function codeRain() {
  const c = $("#bg");
  const ctx = c.getContext("2d");
  let cols = [], w = 0, h = 0, size = 14, last = 0;
  const chars = "0123456789ABCDEF";
  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    w = innerWidth; h = innerHeight;
    c.width = w * dpr; c.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = `600 ${size - 2}px ui-monospace, Menlo, Consolas, monospace`;
    cols = Array.from({ length: Math.ceil(w / (size * 1.6)) }, () => ({ y: Math.random() * h, speed: 0.4 + Math.random() * 1.1 }));
  }
  function frame(t) {
    requestAnimationFrame(frame);
    if (document.hidden || t - last < 80) return;
    last = t;
    ctx.fillStyle = "rgba(8, 9, 11, 0.16)";
    ctx.fillRect(0, 0, w, h);
    cols.forEach((col, i) => {
      const x = i * size * 1.6 + 4;
      const ch = chars[(Math.random() * 16) | 0];
      const bright = Math.random() < 0.025;
      ctx.fillStyle = bright ? "rgba(242, 180, 65, 0.55)" : "rgba(143, 209, 158, 0.13)";
      ctx.fillText(ch, x, col.y);
      col.y += size * col.speed;
      if (col.y > h + 20) { col.y = -Math.random() * 200; col.speed = 0.4 + Math.random() * 1.1; }
    });
  }
  resize();
  addEventListener("resize", resize);
  if (REDUCED) {
    ctx.fillStyle = "rgba(143, 209, 158, 0.08)";
    for (let i = 0; i < 400; i++) ctx.fillText(chars[(Math.random() * 16) | 0], Math.random() * w, Math.random() * h);
  } else {
    requestAnimationFrame(frame);
  }
})();

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
await init();
document.documentElement.dataset.ready = "1";
if (store.get("token")) {
  show("home", { push: false });
  refreshMe();
} else {
  show("welcome", { push: false });
}


