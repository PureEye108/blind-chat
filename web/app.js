// Blind Chat web client.
// All cryptography runs in Rust (blind-core, compiled to WebAssembly).
// This file only handles screens, the network, and WebRTC.

import { avatarSVG, isValid as validAvatar, PRESETS, PARTS, decode as decodeAvatar, encode as encodeAvatar, randomCustom } from "./avatar.js";
import { tr, initI18n, setLang, LANGS, savedChoice } from "./i18n.js";
import init, { Account, Chat, checkText, coarseArea, sealVault, openVault, identityPublic, identitySign, identityVerify, identityFingerprint, mailboxPublic, mailSeal, mailOpen, identitySignNote, identityVerifyNote } from "./pkg/blind_core.js";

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
// Guest mode (no account): everything about the session lives in this tab only
// (sessionStorage), so closing Blind Chat forgets it. Settings like the app language
// still use the device's normal storage.
let GUEST = (() => { try { return sessionStorage.getItem("bc.guest") === "1"; } catch { return false; } })();
const SESSION_KEYS = new Set(["token", "user", "chatId", "idKey", "vaultKey", "contacts", "recent", "talked", "inbox", "online", "keepTalked", "pins", "allowId", "guestName", "guestYear"]);
const storeArea = (k) => (GUEST && SESSION_KEYS.has(k) ? sessionStorage : localStorage);
const store = {
  get(k, d = null) { try { const v = storeArea(k).getItem("bc." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { storeArea(k).setItem("bc." + k, JSON.stringify(v)); } catch {} },
  del(k) { try { storeArea(k).removeItem("bc." + k); } catch {} },
};
if (GUEST) document.documentElement.dataset.guest = "";
// How a username is shown: "@name" for accounts, "name (guest)" for guests.
const USER_RE = /^~?[a-z0-9_]{3,20}$/;
const isGuestName = (u) => typeof u === "string" && u.startsWith("~");
const at = (u) => (isGuestName(u) ? `${u.slice(1)} (${tr("guest")})` : "@" + u);
const plainName = (u) => (isGuestName(u) ? `${u.slice(1)} (${tr("guest")})` : u || "");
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
  if (res.status === 401 && path !== "/api/login" && path !== "/api/guest") {
    if (GUEST) { resumeGuest(); throw new Error(data.error || "Reconnecting…"); }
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
// Screens where Chat ID requests still come in.
const LISTEN_SCREENS = ["home", "chat", "group"];
// The group chat in progress, if any (see "Group chat" below).
let G = null;
let aroundTimer = null;
const history = [];
function show(name, { push = true } = {}) {
  if (push && current !== name) history.push(current);
  current = name;
  for (const s of $$("[data-screen]")) s.hidden = s.id !== "s-" + name;
  window.scrollTo(0, 0);
  clearInterval(aroundTimer);
  if (name === "home") {
    renderHome(); startListener(); loadAround(); loadOnline(); loadInbox();
    aroundTimer = setInterval(() => { loadAround(); loadOnline(); loadInbox(); }, 30000);
  }
  if (name === "chat" || name === "home") renderChatTabs();
  if (name === "profile") loadProfileForm();
  if (name === "avatar") openAvatarEditor();
  if (name === "settings") {
    renderLangChips();
    $("#opt-translate").checked = translateOn();
    $("#opt-hide-ip").checked = hideIpOn();
    $("#opt-allow-id").checked = store.get("allowId", true) !== false;
    $("#opt-auto-known").checked = autoKnownOn();
    renderMailboxSettings();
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
  if (act) { if (A && (current === "chat" || current === "search")) S = A; actions[act.dataset.action]?.(act); }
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
    store.set("idKey", acct.identityKey());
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
    store.set("idKey", acct.identityKey());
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

// ---------------------------------------------------------------------------
// Guest mode
// ---------------------------------------------------------------------------
const GADJ = ["quiet", "gentle", "brave", "calm", "lucky", "sunny", "misty", "silver", "golden", "kind", "swift", "shy", "bright", "cosy", "wild", "happy", "sleepy", "clever", "humble", "jolly", "lone", "soft", "bold", "warm"];
const GANIMAL = ["fox", "owl", "otter", "panda", "tiger", "koala", "heron", "lynx", "robin", "whale", "deer", "crane", "wolf", "seal", "finch", "hare", "moth", "swan", "yak", "bee", "crow", "lark", "mole", "newt"];
function randomGuestName() {
  const r = crypto.getRandomValues(new Uint8Array(3));
  return `${GADJ[r[0] % GADJ.length]}_${GANIMAL[r[1] % GANIMAL.length]}_${10 + (r[2] % 90)}`;
}
$("[data-guest-random]").addEventListener("click", () => { $("#f-guest [name=name]").value = randomGuestName(); });
function enterGuest(r, year) {
  try { sessionStorage.setItem("bc.guest", "1"); } catch {}
  GUEST = true;
  document.documentElement.dataset.guest = "";
  store.set("guestName", r.name);
  store.set("guestYear", year);
  store.set("allowId", false);
  // A fresh identity key for this visit only: it proves "same person" inside a chat and is then forgotten.
  if (!store.get("idKey")) store.set("idKey", b64.enc(crypto.getRandomValues(new Uint8Array(32))));
}
$("#f-guest").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  const d = Object.fromEntries(new FormData(f));
  formError(f, "");
  const year = Number(d.birth);
  const thisYear = new Date().getFullYear();
  if (!/^\d{4}$/.test(d.birth || "") || year < thisYear - 120 || year > thisYear) return formError(f, "Please enter your year of birth, like 1990");
  if (thisYear - year < 18) return formError(f, "Blind Chat is only for people aged 18 and over");
  if (!f.agree.checked) return formError(f, "Please accept the rules to continue");
  setBusy(f, true, "Starting…");
  try {
    const r = await api("/api/guest", { name: (d.name || "").trim(), birthYear: year, agree: true });
    enterGuest(r, year);
    signedIn(r.username, r.token);
    f.reset();
    toast(tr("You're {0}. Nothing is kept when you close Blind Chat.", r.name));
  } catch (err) {
    formError(f, String(err.message || err));
  } finally {
    setBusy(f, false);
  }
});
// After a reload the old guest session was ended when the page closed: start a new
// one with the same name, or a random one if someone took it meanwhile.
let resuming = null;
function resumeGuest() {
  if (resuming) return resuming;
  resuming = (async () => {
    const year = store.get("guestYear");
    const name = store.get("guestName") || "";
    if (!year) { signOut(true); return; }
    let r = null;
    for (const n of [name, ""]) {
      try {
        const res = await fetch(API + "/api/guest", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: n, birthYear: year, agree: true }), cache: "no-store", credentials: "omit" });
        const d = await res.json().catch(() => ({}));
        if (res.ok) { r = d; break; }
        if (res.status !== 409) { signOut(true); toast(d.error || "Please start again"); return; }
      } catch { toast("Can't reach the server. Check your connection."); return; }
    }
    if (!r) { signOut(true); return; }
    store.set("token", r.token);
    store.set("user", r.username);
    store.set("guestName", r.name);
    if (r.name !== name) toast(tr("Your guest name is now {0}.", r.name));
    if (current === "home") renderHome();
    restartListener();
  })().finally(() => { resuming = null; });
  return resuming;
}
function endGuestOnServer() {
  const token = store.get("token");
  if (!GUEST || !token) return;
  try { navigator.sendBeacon(API + "/api/guest/end", new Blob([JSON.stringify({ token })], { type: "text/plain" })); } catch {}
}
// Closing or leaving the page ends the guest session at once and frees the name.
window.addEventListener("pagehide", endGuestOnServer);

function signOut(showWelcome = true) {
  const wasGuest = GUEST;
  if (wasGuest) endGuestOnServer();
  stopListener();
  leaveGroup();
  store.del("token");
  store.del("user");
  store.del("chatId");
  store.del("vaultKey");
  store.del("idKey");
  store.del("contacts");
  store.del("recent");
  store.del("talked");
  store.del("inbox");
  store.del("online");
  store.del("keepTalked");
  stopOnline();
  for (const c of [...CHATS]) { S = c; endChat("left", { silent: true }); }
  A = null; S = null;
  history.length = 0;
  if (wasGuest) {
    store.del("guestName"); store.del("guestYear"); store.del("pins"); store.del("allowId");
    try { sessionStorage.removeItem("bc.guest"); } catch {}
    GUEST = false;
    delete document.documentElement.dataset.guest;
  }
  if (showWelcome || wasGuest) show("welcome", { push: false });
  else { show("login", { push: false }); }
}

// ---------------------------------------------------------------------------
// Home, location, profile
// ---------------------------------------------------------------------------
function setHomeTab(tab) {
  tab = tab === "group" ? "group" : "private";
  store.set("homeTab", tab);
  $(".home").dataset.tab = tab;
  for (const b of $$("[data-home-tab]")) b.setAttribute("aria-selected", String(b.dataset.homeTab === tab));
  renderHomeDots();
}
// A red dot on the other tab when something there needs you.
function renderHomeDots() {
  const tab = $(".home").dataset.tab || "private";
  const privateNews = CHATS.some((c) => c.opened && c.unread) || inboxList().length > 0;
  $("[data-tab-dot=private]").hidden = tab === "private" || !privateNews;
  $("[data-tab-dot=group]").hidden = tab === "group" || !(G && G.unseen);
  const ig = $("[data-ingroup]");
  ig.hidden = !G;
  if (G) $("[data-ingroup-title]").textContent = G.title || tr("Group {0}", fmtGroup(G.code));
}
for (const b of $$("[data-home-tab]")) b.addEventListener("click", () => setHomeTab(b.dataset.homeTab));
function renderHome() {
  $("[data-username]").textContent = GUEST ? store.get("guestName") || "" : "@" + (store.get("user") || "");
  setHomeTab(store.get("homeTab", "private"));
  renderHomeOnline();
  renderTalked();
  renderInbox();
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
// Several chats can be open at once. CHATS holds every chat of this login (live or ended);
// A is the one on screen. S is the chat the code is working on right now: callbacks switch
// S to their own chat first with use(), so each chat's messages land in its own log.
// Nothing here is saved: the list is gone when you log out or close the page.
const CHATS = [];
let A = null;
const MAX_LIVE_CHATS = 6;
function use(s) { if (!s || !CHATS.includes(s)) return false; S = s; return true; }
const liveChats = () => CHATS.filter((c) => !c.ended);
function searchStatus(text) { if (S === A) $("[data-search-status]").textContent = text; }

async function startSearch(mode, { target = null, user = null, ws: givenWs = null, chat: givenChat = null, peerId = null, pick = null, background = false } = {}) {
  if (mode === "date") {
    const p = store.get("profile");
    if (!p?.gender || !p?.seek?.length || !p?.age) {
      store.set("pendingDate", true);
      toast("Set up your date profile first");
      show("profile");
      return;
    }
  }
  if (liveChats().length >= MAX_LIVE_CHATS) {
    toast(tr("You have {0} chats open. Close one first.", MAX_LIVE_CHATS));
    try { givenWs?.close(1000); } catch {}
    return;
  }
  const chat = givenChat || new Chat();
  S = newSession({
    mode, chat, name: peerId || (user ? at(user) : null) || target || alias(), target, targetUser: user, pick,
  });
  // In the background: the chat opens as a new tab without taking the screen.
  if (background) {
    renderChatTabs();
  } else {
  A = S;
  $("#s-search").classList.toggle("date-mode", mode === "date");
  $("#s-search .vault-lock use").setAttribute("href", mode === "date" ? "#i-heart" : "#i-lock");
  $("[data-search-title]").textContent =
    mode === "date" ? "Looking for a match…" : mode === "direct" ? (user ? tr("Calling {0}…", at(user)) : target ? tr("Calling {0}…", target) : "Opening a private line…") : pick ? `Connecting you with ${pick}…` : "Looking for someone…";
  $("[data-search-status]").textContent = "Connecting";
  show("search", { push: current !== "search" && current !== "chat" });
  }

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
  ws.onmessage = (ev) => { if (!use(mine)) return; let m; try { m = JSON.parse(ev.data); } catch { return; } onLobby(m); };
  ws.onclose = () => {
    if (!use(mine)) return;
    if (!S.transport && !S.ended) searchFailed("Lost connection to the server");
    else if (S.transport === "relay" && !S.ended) endChat("lost");
  };
  ws.onerror = () => {};
}

function newSession(o) {
  const log = document.createElement("ol");
  log.className = "log";
  log.setAttribute("aria-live", "polite");
  log.hidden = true;
  $("[data-logs]").append(log);
  const s = {
    mode: o.mode, ws: null, chat: o.chat, initiator: false, ticket: null, pc: null, dc: null, transport: null,
    ended: false, peerP2P: false, iSentP2P: false, name: o.name, widenTimer: null, p2pTimer: null,
    pendingCandidates: [], sent: 0, received: 0, target: o.target || null, targetUser: o.targetUser || null, callTimer: null,
    pick: o.pick || null, myAlias: null, peerLangs: [], peerTranslate: false, peerAvatar: "",
    log, unread: 0, code: "", link: ["", "Connecting securely…"], endedText: "", opened: false, fileUrls: [],
  };
  CHATS.push(s);
  return s;
}
// Removes a chat from the list for good (its messages and received files are freed).
function dropSession(s) {
  const i = CHATS.indexOf(s);
  if (i >= 0) CHATS.splice(i, 1);
  s.log?.remove();
  for (const u of s.fileUrls?.splice(0) || []) URL.revokeObjectURL(u);
  if (A === s) A = null;
  if (S === s) S = null;
  renderChatTabs();
}
function searchFailed(msg) {
  const s = S;
  toast(msg);
  endChat("left", { silent: true });
  if (s === A || !A) leaveChatScreen();
}
// After the chat on screen goes away: show another open chat, or Home.
function leaveChatScreen() {
  if (current !== "chat" && current !== "search") { renderChatTabs(); return; }
  // Back to a chat that's still going; ended ones stay in the list on Home.
  const next = [...CHATS].reverse().find((c) => c.opened && !c.ended);
  if (next && (current === "chat" || current === "search")) return openChat(next);
  A = null;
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
        if (S.targetUser) lobbySend({ t: "call", user: S.targetUser, pub: S.chat.myPublic(), langs: myLangs(), translate: translateOn(), avatar: myAvatar() });
        else if (S.target) lobbySend({ t: "call", id: S.target, pub: S.chat.myPublic(), langs: myLangs(), translate: translateOn(), avatar: myAvatar() });
        break;
      }
      const find = { t: "find", pub: S.chat.myPublic(), cell: store.get("area") || null, langs: myLangs(), translate: translateOn(), avatar: myAvatar(), pick: S.pick || undefined };
      if (S.mode === "date") { const p = store.get("profile"); find.gender = p.gender; find.seek = p.seek; }
      lobbySend(find);
      break;
    }
    case "waiting":
      searchStatus(m.others_waiting > 0
        ? `${m.others_waiting} other ${m.others_waiting === 1 ? "person is" : "people are"} waiting — none matched yet`
        : "Waiting for someone to join");
      if (store.get("area") && !S.widenTimer) {
        const s = S;
        S.widenTimer = setTimeout(() => { if (!use(s)) return; lobbySend({ t: "widen" }); searchStatus("Nobody nearby yet — looking further away"); }, WIDEN_AFTER_MS);
      }
      break;
    case "pick_gone":
      if (S.pick) searchStatus(`${S.pick} already started a chat. Finding someone else for you.`);
      break;
    case "ringing":
      searchStatus("Waiting for them to accept. Ask them to keep Blind Chat open.");
      { const s = S; S.callTimer = setTimeout(() => { if (use(s) && !S.transport && !S.ended) { lobbySend({ t: "cancel" }); searchFailed("No answer"); } }, 45000); }
      break;
    case "call_result": {
      const why = {
        declined: "They declined the request",
        unavailable: "Not available. Either the ID is wrong, they're offline, or they aren't taking requests.",
        busy: "They're busy right now. Try again soon.",
        invalid: "That doesn't look like a Chat ID (format XXXX-XXXX)",
        self: "That's your own Chat ID",
        need_account: "Guests can't use Chat IDs. Make a free account to use the private line.",
        too_many: "Too many requests. Wait a few minutes.",
        not_visible: "Turn on \"Show me in Who's online\" first. People you call from the list see your username too.",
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
      if (!S.transport) searchFailed(m.msg || "Error");
      else toast(m.msg || "Error");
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
    return searchFailed("Secure connection failed. Please try again.");
  }
  S.code = code;
  if (S.mode === "direct" && typeof m.peer_user === "string" && m.peer_user) { S.name = at(m.peer_user); S.peerUser = m.peer_user; addTalked(m.peer_user); }
  else if (S.mode === "direct" && m.peer_chat_id) S.name = m.peer_chat_id;
  else if (m.peer_alias) S.name = m.peer_alias;
  S.peerLangs = Array.isArray(m.peer_langs) ? m.peer_langs : [];
  S.iKeep = false; S.theyKeep = false; S.sentContact = false;
  setKeepButton();
  if (S.mode === "direct" && ID_RE.test(S.name)) addRecent(S.name);
  S.peerTranslate = !!m.peer_translate;
  S.peerAvatar = validAvatar(m.peer_avatar) ? m.peer_avatar : "";
  openChatScreen(code, m.near);
  setTimeout(startListener, 500); // keep taking requests during the chat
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
  const ice = await iceServers();
  if (!use(mine) || mine.ended) return;
  const pc = new RTCPeerConnection({ iceServers: ice });
  S.pc = pc;
  pc.onicecandidate = (e) => { if (e.candidate && use(mine)) lobbySend({ t: "signal", data: { cand: e.candidate.toJSON() } }); };
  pc.onconnectionstatechange = () => {
    if (!use(mine)) return;
    if (["failed", "closed"].includes(pc.connectionState) && S.transport === "p2p" && !S.ended) endChat("left");
    if (pc.connectionState === "failed" && !S.transport) fallbackToRelay();
    if (pc.connectionState === "failed" && S.upgrading) upgradeFailed();
  };
  if (S.initiator) {
    attachChannel(pc.createDataChannel("chat", { ordered: true }));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (!use(mine)) return;
    lobbySend({ t: "signal", data: { sdp: pc.localDescription.toJSON() } });
  } else {
    pc.ondatachannel = (e) => attachChannel(e.channel);
  }
  S.p2pTimer = setTimeout(() => { if (use(mine) && !S.transport) fallbackToRelay(); }, P2P_TIMEOUT_MS);
  // Replay any signals that arrived while we were still setting up.
  for (const d of S.pendingCandidates.splice(0)) { use(mine); await onSignal(d); }
}

async function onSignal(data) {
  const s = S;
  if (!data || s.ended) return;
  if (data.fallback) { if (!S.transport) useRelay(data.hidden ? "they hide their IP" : "direct link blocked"); return; }
  if (!S.pc) {
    if ((hideIpOn() || S.transport === "relay") && !S.upgrading) return; // we chose relay; ignore offers
    // Signals can arrive before our PeerConnection exists; keep them.
    S.pendingCandidates.push(data);
    return;
  }
  try {
    if (data.sdp) {
      await s.pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === "offer") {
        const answer = await s.pc.createAnswer();
        await s.pc.setLocalDescription(answer);
        if (!use(s)) return;
        lobbySend({ t: "signal", data: { sdp: s.pc.localDescription.toJSON() } });
      }
      for (const c of s.pendingCandidates.splice(0)) { use(s); await onSignal(c); }
    } else if (data.cand) {
      if (!s.pc.remoteDescription) { s.pendingCandidates.push(data); return; }
      await s.pc.addIceCandidate(data.cand).catch(() => {});
    }
  } catch {
    if (use(s)) fallbackToRelay();
  }
}

function attachChannel(dc) {
  S.dc = dc;
  dc.binaryType = "arraybuffer";
  const mine = S;
  dc.onopen = () => {
    if (!use(mine)) return;
    if (S.upgrading && S.transport === "relay") return finishUpgrade(dc);
    if (S.transport) return;
    clearTimeout(S.p2pTimer);
    S.transport = "p2p";
    setLinkState("p2p", "Direct · peer-to-peer");
    sys("Connected directly. The server is no longer involved.");
    lobbySend({ t: "p2p" });
    S.iSentP2P = true;
    maybeCloseLobby();
    chatReady();
  };
  dc.onmessage = (e) => { if (use(mine) && S.dc === dc) onCipher(new Uint8Array(e.data)); };
  dc.onclose = () => { if (use(mine) && S.dc === dc && S.transport === "p2p" && !S.ended) endChat("left"); };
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
  try { ct = obj.t === "f-chunk" ? S.chat.encryptBulk(JSON.stringify(obj)) : S.chat.encrypt(JSON.stringify(obj)); } catch { return false; }
  try {
    if (S.transport === "bot") { const s = S; setTimeout(() => botReceive(s, ct), 0); }
    else if (S.transport === "p2p" && S.dc?.readyState === "open") S.dc.send(ct);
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
      if (chatProblem(frame.body)) { sys("A message was hidden because it may be offensive. If it keeps happening, tap ⚑ to report."); S.received++; break; }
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
    case "direct-ask": onDirectAsk(); break;
    case "direct-ok": if (S.directAsked) { sys("They agreed. Switching to a direct link…"); startUpgrade(); } break;
    case "direct-no": if (S.directAsked) { S.directAsked = false; S.directFile = null; sys("They'd rather keep their IP hidden. Files over " + fmtSize(RELAY_FILE_MAX) + " can't be sent in this chat."); } break;
    case "f-offer": case "f-ok": case "f-no": case "f-chunk": case "f-end": case "f-stop":
      onFileFrame(frame);
      break;
    case "keep":
      S.theyKeep = true;
      if (S.iKeep) sendMyContact();
      else sys(`${S.name} would like to keep in touch. Tap ☆ Keep in touch to agree; you'll both be saved in each other's contacts.`);
      break;
    case "id":
      onPeerIdentity(frame);
      break;
    case "contact":
      if (S.iKeep && typeof frame.chatId === "string" && ID_RE.test(frame.chatId)) {
        addContact(frame.chatId, S.name, S.peerFp);
        { const cid = frame.chatId; sysButton("Saved to your contacts.", "Give them a nickname", () => askNickname(cid)); }
        if (S.peerFp) pinSet(frame.chatId, S.peerFp);
        sys(`Saved ${S.name} (${frame.chatId}) to your contacts.`);
        setKeepButton();
      }
      break;
  }
}

function chatReady() {
  if (S === A) finishLockchain(S.transport);
  S.lockShown = true;
  sendIdentity();
  if (S === A) {
    const input = $("[data-input]");
    input.disabled = false;
    $(".send").disabled = !input.value.trim();
    $("[data-attach]").disabled = false;
    if (matchMedia("(pointer: fine)").matches && current === "chat") input.focus();
  }
  if (S.mode === "date") {
    const p = store.get("profile", {});
    sendFrame({ t: "profile", gender: p.gender, age: p.age, about: p.about || "" });
  }
}

// ---------------------------------------------------------------------------
// Chat UI
// ---------------------------------------------------------------------------
function openChatScreen(code, near) {
  const s = S;
  s.code = code;
  s.opened = true;
  s.link = ["", "Connecting securely…"];
  sys(s.mode === "direct"
    ? `Private line with ${s.name}. Only the two of you can read this.`
    : `You're chatting with a stranger${s.mode === "date" ? " who'd like to meet someone like you" : ""}${near ? " · nearby" : ""}. Say hi.`);
  if (A === s) openChat(s);
  else { s.unread++; renderChatTabs(); toast(tr("New chat with {0}", s.name)); }
}

function peerLabel(s) {
  const nick = ID_RE.test(s.name) ? contactsList().find((c) => c.chatId === s.name) : null;
  return nick && nick.name && nick.name !== s.name ? nick.name : s.name;
}

// Puts a chat on screen: its own log, header, safety code and composer state.
function openChat(s) {
  if (!CHATS.includes(s)) return;
  const input = $("[data-input]");
  if (A && A !== s && CHATS.includes(A)) A.draft = input.value;
  if (A !== s) { input.value = s.draft || ""; autosize(input); }
  A = s;
  S = s;
  s.unread = 0;
  for (const c of CHATS) c.log.hidden = c !== s;
  $("[data-peer-name]").textContent = peerLabel(s);
  $("[data-peer-avatar]").innerHTML = avatarSVG(s.peerAvatar || "", 36, s.name);
  $("[data-safety]").textContent = s.code || "···· ···· ···· ···· ···· ····";
  $("[data-peer-card]").hidden = true;
  $("[data-typing]").hidden = true;
  const el = $("[data-link-state]");
  el.className = "link-state " + s.link[0];
  el.textContent = s.link[1];
  const ended = s.ended;
  $("[data-ended]").hidden = !ended;
  $("[data-ended-text]").textContent = s.endedText;
  $("[data-composer]").hidden = ended;
  $(".chat-foot").hidden = ended;
  for (const b of $$("[data-next]")) b.hidden = s.mode === "direct";
  input.disabled = ended || !s.transport;
  $(".send").disabled = input.disabled || !input.value.trim();
  $("[data-attach]").disabled = ended || !s.transport;
  $("[data-count]").textContent = "";
  if (s.lockShown) $("[data-lockchain]").classList.add("done");
  setKeepButton();
  if (current !== "chat") show("chat", { push: current !== "search" });
  s.log.scrollTop = s.log.scrollHeight;
  renderChatTabs();
}

// The row of open chats above the conversation (and on Home).
function renderChatTabs() {
  for (const box of $$("[data-chat-tabs]")) {
    box.replaceChildren();
    const shown = CHATS.filter((c) => c.opened);
    if (box.dataset.chatTabs === "home") box.closest("[data-chat-wrap]").hidden = !shown.length;
    else box.hidden = shown.length < 2;
    for (const c of shown) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chat-tab" + (c === A && current === "chat" ? " on" : "") + (c.ended ? " ended" : "");
      b.setAttribute("data-notr", "");
      const av = document.createElement("span"); av.innerHTML = avatarSVG(c.peerAvatar || "", 22, c.name);
      const nm = document.createElement("span"); nm.className = "nm"; nm.textContent = peerLabel(c);
      b.append(av.firstChild, nm);
      if (c.unread) { const u = document.createElement("span"); u.className = "unread"; u.textContent = c.unread > 9 ? "9+" : String(c.unread); b.append(u); }
      b.title = c.ended ? tr("{0} · ended", peerLabel(c)) : peerLabel(c);
      b.addEventListener("click", () => openChat(c));
      box.append(b);
    }
  }
  renderHomeDots();
  const n = CHATS.filter((c) => c.opened && c.unread).length;
  const badge = $("[data-chats-unread]");
  if (badge) { badge.hidden = !n; badge.textContent = String(n); }
}

function setLinkState(cls, text) {
  S.link = [cls, text];
  if (S !== A) return;
  const el = $("[data-link-state]");
  el.className = "link-state " + cls;
  el.textContent = text;
}

function addMsg(text, who, scramble = false) {
  const li = document.createElement("li");
  li.className = "msg " + who;
  li.textContent = text; // never innerHTML: links stay plain text
  li._ready = scramble && !REDUCED && text.length <= 400 ? decryptEffect(li, text) : Promise.resolve();
  const log = S.log;
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.append(li);
  if (stick || who === "me") log.scrollTop = log.scrollHeight;
  if (who === "them" && (S !== A || current !== "chat")) {
    S.unread++;
    renderChatTabs();
    if (S.opened) toast(tr("New message from {0}", peerLabel(S)));
  }
  return li;
}

function sys(text) {
  const li = document.createElement("li");
  li.className = "sys";
  li.textContent = text;
  S.log.append(li);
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
  if (S !== A) return;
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
  S = A;
  $(".send").disabled = !input.value.trim() || !S?.transport || S.ended;
  $("[data-count]").textContent = len > 800 ? `${len}/1000` : "";
  if (S?.transport && !S.ended && Date.now() - lastTypingSent > 2500 && input.value) { lastTypingSent = Date.now(); sendFrame({ t: "typing" }); }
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
  S = A;
  if (S?.keyChanged) { toast("Answer the security warning first"); return; }
  const problem = checkText(text) || chatProblem(text);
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
  const wasEnded = s.ended;
  if (!s.ended && s.transport) sendFrameFor(s, { t: "bye" });
  s.ended = true;
  clearTimeout(s.widenTimer);
  clearTimeout(s.p2pTimer);
  clearTimeout(s.callTimer);
  try { s.ws && s.ws.readyState === WebSocket.OPEN && s.ws.send(JSON.stringify({ t: "leave" })); } catch {}
  setTimeout(() => { try { s.ws?.close(1000); } catch {} try { s.dc?.close(); } catch {} try { s.pc?.close(); } catch {} }, 150);
  if (!wasEnded) { try { s.chat.close(); s.chat.free(); } catch {} }
  stopAllFiles(s);
  // Silent: a search that never became a chat, or a chat closed for good.
  if (silent || !s.opened) { dropSession(s); return; }
  if (wasEnded) return;
  s.endedText = reason === "me" ? "You left the chat. The keys are destroyed." : reason === "lost" ? "Connection lost." : tr("{0} left the chat.", peerLabel(s));
  sys(s.endedText);
  if (s === A && current === "chat") openChat(s);
  else renderChatTabs();
  // The ended chat stays readable in the list until you close it or log out,
  // and Report still works with its ticket.
}
function sendFrameFor(s, obj) { const prev = S; S = s; try { return sendFrame(obj); } finally { S = prev; } }

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
const actions = {
  "av-random"() { avDraft = randomCustom(); renderAvatarEditor(); },
  "av-save"() { store.set("avatar", avDraft); toast("Saved your look"); back(); },
  keep() {
    if (S?.mode === "bot") return toast("The test bot can't be saved — it lives only on this device");
    if (!S || S.ended || !S.transport) return toast("Not connected");
    if (S.mode === "direct" && ID_RE.test(S.name)) {
      addContact(S.name, S.name, S.peerFp);
      setKeepButton();
      sysButton("Saved to your contacts.", "Give them a nickname", () => askNickname(S.name));
      return;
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
  "cancel-search"() { if (S && !S.transport) { try { S.ws && S.ws.readyState === 1 && S.ws.send(JSON.stringify({ t: "cancel" })); } catch {} endChat("left", { silent: true }); } leaveChatScreen(); },
  end() {
    if (!S) return show("home", { push: false });
    if (S.ended) { dropSession(S); return leaveChatScreen(); }
    if (S.sent + S.received > 0 && !confirm("Leave this chat? The keys are destroyed and they can't write to you here anymore.")) return;
    endChat("me");
  },
  "close-chat"() { if (!S) return; if (!S.ended) { if (!confirm("Leave this chat? The keys are destroyed and they can't write to you here anymore.")) return; endChat("me"); } dropSession(S); leaveChatScreen(); },
  "chats-home"() { show("home", { push: false }); },
  next() { const mode = S?.mode || "talk"; if (S && !S.ended) endChat("me"); if (mode === "bot") openBot(); else startSearch(mode); },
  bot() { openBot(); },
  "group-new"() { openGroupSheet("new"); },
  "group-home"() { setHomeTab("group"); show("home", { push: false }); },
  "group-back"() { if (G) { G.unseen = 0; show("group", { push: false }); renderHomeDots(); } },
  "group-settings"() { if (G?.host) openGroupSheet("edit"); },
  "group-leave"() {
    if (G && G.count > 0 && !confirm("Leave the group? The conversation will be gone for good.")) return;
    leaveGroup();
    show("home", { push: false });
  },
  "copy-group"() {
    if (!G?.code) return;
    navigator.clipboard?.writeText(fmtGroup(G.code)).then(() => toast("Group code copied"), () => toast(fmtGroup(G.code)));
  },
  home() { show("home", { push: false }); },
  safety() {
    const sk = store.get("idKey");
    let mine = "", theirs = "";
    try { if (sk) mine = identityFingerprint(identityPublic(sk)); } catch {}
    try { if (S?.peerId) theirs = identityFingerprint(S.peerId); } catch {}
    alert(`Safety code:\n${$("[data-safety]").textContent}\n\nYour chat partner sees a code too. If both codes are the same, nobody — not even our server — is secretly in the middle. It's safe to compare codes inside the chat, and even safer by voice or in person.`
      + (theirs ? `\n\nTheir security key: ${theirs}${S?.verified ? " (same as before ✓)" : ""}` : "\n\nTheir security key: not received (they may be using an older version)")
      + (mine ? `\nYour security key: ${mine}` : ""));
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
  logout() { if (confirm(GUEST ? "End your guest session? Your guest name and chats disappear." : "Log out on this device?")) signOut(true); },
  "guest-signup"() {
    if (!confirm("Your guest session will end and your chats will close. Make an account now?")) return;
    signOut(true);
    show("signup");
  },
  async "logout-all"() {
    if (!confirm("Log out on every device? Anyone using your account anywhere will have to enter the password again.")) return;
    try { await api("/api/logout-all", {}); } catch (e) { return toast(e.message); }
    signOut(true);
    toast("Logged out everywhere");
  },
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
  S = A;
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
addEventListener("pagehide", () => { for (const c of [...CHATS]) { S = c; endChat("me", { silent: true }); } });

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

// ---------------------------------------------------------------------------
// Security keys: "is this the same person as last time?"
// Each account has an identity key made from its password on the device. Inside the
// encrypted chat, each side signs a value only this chat's two ends can compute.
// We remember a fingerprint of the other person's key per Chat ID and warn loudly
// if it ever changes, which is what someone in the middle would look like.
// ---------------------------------------------------------------------------
async function sha256hex(text) {
  const dg = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(dg)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// Stored as hashes, so the list says nothing readable about who you talked to.
const pinSlot = async (chatId) => (await sha256hex(`pin|${store.get("user") || ""}|${chatId}`)).slice(0, 32);
async function pinGet(chatId) {
  const c = contactsList().find((x) => x.chatId === chatId);
  if (c?.k) return c.k;
  return store.get("pins", {})[await pinSlot(chatId)] || null;
}
async function pinSet(chatId, fp) {
  const pins = store.get("pins", {});
  const keys = Object.keys(pins);
  if (keys.length > 600) for (const k of keys.slice(0, 100)) delete pins[k];
  pins[await pinSlot(chatId)] = fp;
  store.set("pins", pins);
  const list = contactsList();
  const c = list.find((x) => x.chatId === chatId);
  if (c && c.k !== fp) { c.k = fp; c.savedAt = Date.now(); saveContacts(list); }
}
function sendIdentity() {
  const sk = store.get("idKey");
  if (!sk || !S) return;
  try { sendFrame({ t: "id", pub: identityPublic(sk), sig: identitySign(sk, S.chat.binding(), S.initiator) }); } catch {}
}
async function onPeerIdentity(f) {
  const s = S;
  if (!s || s.peerId) return;
  if (typeof f.pub !== "string" || typeof f.sig !== "string" || f.pub.length > 64 || f.sig.length > 128) return;
  let ok = false;
  try { ok = identityVerify(f.pub, s.chat.binding(), !s.initiator, f.sig); } catch {}
  if (!ok) { sysWarn("⚠ This person's security key could not be verified. Compare the safety code before you share anything private."); return; }
  s.peerId = f.pub;
  s.peerFp = (await sha256hex("fp|" + f.pub)).slice(0, 32);
  if (!use(s) || s.ended) return;
  if (s.mode !== "direct" || !(ID_RE.test(s.name) || s.name.startsWith("@"))) return;
  const known = await pinGet(s.name);
  if (!use(s) || s.ended) return;
  if (!known) {
    await pinSet(s.name, s.peerFp);
    sys("🔑 Security key remembered. You'll be warned if it ever changes.");
  } else if (known === s.peerFp) {
    s.verified = true;
    sys("✓ Verified: the same security key as your earlier chats with this person.");
  } else {
    s.keyChanged = true;
    const who = s.match?.name || s.name;
    const li = sysWarn(tr("⚠ SECURITY WARNING. The security key for {0} is different from last time. They may have made a new account, or someone may be pretending to be them. Don't share anything private until you're sure, for example by comparing the safety code another way.", who));
    const trust = document.createElement("button"); trust.textContent = "It's really them, trust the new key";
    const leave = document.createElement("button"); leave.textContent = "Leave this chat";
    trust.addEventListener("click", async () => { await pinSet(s.name, s.peerFp); s.keyChanged = false; li.remove(); if (use(s)) sys("New security key saved."); });
    leave.addEventListener("click", () => { if (use(s) && !s.ended) endChat("me"); });
    li.append(document.createElement("br"), trust, " ", leave);
  }
}
function sysWarn(text) {
  const li = document.createElement("li");
  li.className = "sys warn";
  li.textContent = text;
  const log = S.log;
  log.append(li);
  log.scrollTop = log.scrollHeight;
  return li;
}

function sysButton(text, label, onClick) {
  const li = document.createElement("li");
  li.className = "sys";
  li.textContent = text + " ";
  const b = document.createElement("button");
  b.textContent = label;
  const s = S;
  b.addEventListener("click", async () => { b.disabled = true; use(s); await onClick(); li.remove(); });
  li.append(document.createElement("br"), b);
  S.log.append(li);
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
  const s = S;
  const pair = `${langName(from)} → ${langName(to)}`;
  if (!("Translator" in self)) {
    sys(`Translation (${pair}) isn't available in this browser. It works on-device in Chrome and Edge on computers. You'll see their original words.`);
    return;
  }
  let av = "unavailable";
  try { av = await Translator.availability({ sourceLanguage: from, targetLanguage: to }); } catch {}
  if (!use(s)) return;
  if (av === "available") { await getTranslator(from, to, false); if (use(s)) sys(`Translating ${pair} on this device.`); return; }
  if (av === "unavailable") { sys(`This browser can't translate ${pair} yet. You'll see their original words.`); return; }
  sysButton(`Translation ${pair} needs a one-time language pack on this device.`, "Download and translate", async () => {
    const t = await getTranslator(from, to, true);
    if (use(s)) sys(t ? `Translating ${pair} on this device.` : "The language pack couldn't be downloaded.");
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
  if (S !== A) return;
  const byId = S.mode === "direct" && ID_RE.test(S.name);
  const saved = byId ? contactsList().some((c) => c.chatId === S.name) : S.iKeep;
  // Guests have nothing to keep contacts in.
  b.hidden = S.mode === "bot" || GUEST;
  b.classList.toggle("on", !!saved);
  b.textContent = byId ? (saved ? "★ Saved" : "☆ Save contact") : (saved ? "★ Asked to keep in touch" : "☆ Keep in touch");
}
function addContact(chatId, name, k = null) {
  const old = contactsList().find((c) => c.chatId === chatId);
  const list = contactsList().filter((c) => c.chatId !== chatId);
  const entry = { chatId, name: String(name || chatId).slice(0, 40), savedAt: Date.now() };
  if (k || old?.k) entry.k = k || old.k; // fingerprint of their security key
  list.unshift(entry);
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
  await saveVault();
}
// The encrypted backup holds the contacts and, only if you chose to keep it, the list of
// usernames you talked to. Locked with your password before it leaves the device.
async function saveVault() {
  const k = store.get("vaultKey");
  if (!k) { setSync("this device only"); return; }
  const keep = !!store.get("keepTalked");
  const data = { v: 2, contacts: contactsList(), keepTalked: keep, talked: keep ? talkedList() : [] };
  try { await api("/api/vault", { blob: sealVault(k, JSON.stringify(data)) }); setSync("encrypted backup ✓"); }
  catch { setSync("backup failed"); }
}
async function loadVault() {
  const k = store.get("vaultKey");
  if (!k) { setSync(contactsList().length ? "this device only" : ""); return; }
  try {
    const r = await api("/api/vault");
    const raw = r.blob ? JSON.parse(openVault(k, r.blob)) : [];
    const remote = Array.isArray(raw) ? raw : Array.isArray(raw?.contacts) ? raw.contacts : [];
    if (raw && !Array.isArray(raw) && raw.keepTalked) {
      store.set("keepTalked", true);
      const byUser = new Map();
      for (const t of [...(Array.isArray(raw.talked) ? raw.talked : []), ...talkedList()]) {
        if (!t || typeof t.user !== "string" || !/^[a-z0-9_]{3,20}$/.test(t.user)) continue;
        const o = byUser.get(t.user);
        if (!o || (t.at || 0) > (o.at || 0)) byUser.set(t.user, { user: t.user, at: Number(t.at) || 0 });
      }
      store.set("talked", [...byUser.values()].sort((a, b) => b.at - a.at).slice(0, 200));
      renderTalked();
    }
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
    const ren = document.createElement("button"); ren.className = "icon-btn"; ren.textContent = "✎ Nickname"; ren.title = "Give a nickname"; ren.setAttribute("aria-label", "Nickname for " + (c.name || c.chatId));
    ren.addEventListener("click", () => {
      askNickname(c.chatId);
    });
    const del = document.createElement("button"); del.className = "icon-btn"; del.textContent = "✕"; del.title = "Remove"; del.setAttribute("aria-label", "Remove " + (c.name || c.chatId));
    del.addEventListener("click", () => {
      if (!confirm(tr("Remove {0} from your contacts?", c.name || c.chatId))) return;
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
    if (r.guest) { if (current === "home") renderHome(); restartListener(); return; }
    store.set("chatId", r.chatId);
    store.set("allowId", !!r.allowIdRequests);
    if (r.mailbox) { mailbox = r.mailbox; renderMailboxSettings(); loadInbox(); }
    if (current === "home") renderHome();
    restartListener();
    loadVault();
  } catch (e) {
    // Logs out if the session expired or the account was banned.
    if (/banned|paused/i.test(e.message)) { signOut(true); toast(e.message, 6000); }
  }
}

$("#opt-auto-known").addEventListener("change", (e) => { store.set("autoKnown", e.target.checked); });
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
  const allowId = store.get("allowId", true) !== false;
  if (L || !store.get("token") || (!allowId && !onlineOn()) || !LISTEN_SCREENS.includes(current)) {
    if (!allowId && !onlineOn()) setListen("requests off", false);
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
      case "hello": ws.send(JSON.stringify({ t: "listen", visible: onlineOn(), langs: myLangs(), avatar: myAvatar() })); break;
      case "listening": setListen(m.visible ? "listening · in Who's online" : "listening", true); if (m.visible) loadOnline(); break;
      case "listen_off": setListen("requests off", false); break;
      case "incoming": showIncoming(m.from, m.user); break;
      case "call_cancelled": hideIncoming(); toast("The request was cancelled"); break;
    }
  };
  ws.onclose = () => {
    if (L !== me) return;
    clearInterval(me.ping);
    L = null;
    hideIncoming();
    setListen("offline", false);
    if (LISTEN_SCREENS.includes(current)) setTimeout(startListener, 4000);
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
function showIncoming(from, user) {
  if (!L) return;
  L.from = from;
  L.fromUser = typeof user === "string" && USER_RE.test(user) ? user : null;
  const known = contactsList().find((c) => c.chatId === from);
  $("[data-incoming-from]").textContent = L.fromUser ? (isGuestName(L.fromUser) ? tr("{0} · from Who's online", at(L.fromUser)) : tr("@{0} · from Who's online", L.fromUser)) : known && known.name !== from ? `${known.name} (${from})` : from;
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
  // Someone you've chatted with before: straight in, no need to accept.
  if (autoKnownOn() && (L.fromUser ? talkedList().some((t) => t.user === L.fromUser) : !!known) && !G && liveChats().length < MAX_LIVE_CHATS) {
    acceptIncoming({ background: current === "chat" || current === "search" || current === "group" });
  }
}
function autoKnownOn() { return store.get("autoKnown", true) !== false; }
function hideIncoming() {
  clearInterval(incomingTimer);
  $("[data-incoming]").hidden = true;
}
function declineIncoming() {
  hideIncoming();
  if (L?.ws.readyState === 1) L.ws.send(JSON.stringify({ t: "decline" }));
}
function acceptIncoming({ background = false } = {}) {
  if (!L || L.ws.readyState !== 1) { hideIncoming(); return toast("The request expired"); }
  if (liveChats().length >= MAX_LIVE_CHATS) { declineIncoming(); return toast(tr("You have {0} chats open. Close one first.", MAX_LIVE_CHATS)); }
  if (G && !confirm("Accept? This takes you out of the group chat.")) return;
  if (G) leaveGroup();
  hideIncoming();
  const me = L;
  L = null; // this socket now carries the chat
  clearInterval(me.ping);
  const chat = new Chat();
  startSearch("direct", { ws: me.ws, chat, peerId: me.fromUser ? at(me.fromUser) : me.from, background });
  me.ws.send(JSON.stringify({ t: "accept", pub: chat.myPublic(), langs: myLangs(), translate: translateOn(), avatar: myAvatar() }));
  setTimeout(startListener, 300); // keep taking requests
}

// ---------------------------------------------------------------------------
// Who's online: people who chose to be listed, by username, in random order.
// You only see the list while you're in it yourself. Tap a name to ask for a chat.
// ---------------------------------------------------------------------------
function onlineOn() { return !!store.get("online"); }
let onlineTimer = null;
function stopOnline() { clearInterval(onlineTimer); onlineTimer = null; }
async function loadOnline() {
  const box = $("[data-online]");
  if (!box || current !== "home" || !store.get("token")) return;
  if (!onlineOn()) { renderOnline(null); return; }
  try { renderOnline(await api("/api/online")); } catch {}
}
function renderOnline(r) {
  const box = $("[data-online]");
  box.replaceChildren();
  $("[data-online-count]").textContent = r?.visible ? tr("{0} online", r.online || 0) : "";
  if (!onlineOn()) return;
  if (!r?.visible) {
    const p = document.createElement("div"); p.className = "around-empty";
    p.textContent = "Joining the list…";
    box.append(p);
    return;
  }
  if (!r.people?.length) {
    const p = document.createElement("div"); p.className = "around-empty";
    p.textContent = "Nobody else is in the list right now.";
    box.append(p);
    return;
  }
  for (const pp of r.people) {
    if (typeof pp.user !== "string" || !USER_RE.test(pp.user)) continue;
    const b = document.createElement("button");
    b.className = "person";
    b.setAttribute("data-notr", "");
    b.title = tr("Chat with {0}", at(pp.user));
    const dot = document.createElement("span"); dot.innerHTML = avatarSVG(validAvatar(pp.avatar) ? pp.avatar : "", 24, pp.user);
    const nm = document.createElement("span"); nm.textContent = at(pp.user);
    const lg = document.createElement("span"); lg.className = "lg"; lg.textContent = (pp.langs || []).slice(0, 3).map((c) => String(c).toUpperCase()).join(" ");
    b.append(dot.firstChild, nm, lg);
    b.addEventListener("click", () => startSearch("direct", { user: pp.user }));
    box.append(b);
  }
}
$("#opt-online").addEventListener("change", (e) => {
  const on = e.target.checked;
  if (on && !confirm(tr("Show me in Who's online?\n\nOther people in the list will see your username @{0} and can ask you for a chat. You'll see theirs. You can turn this off any time, and it turns off when you log out.", plainName(store.get("user"))))) { e.target.checked = false; return; }
  store.set("online", on);
  renderHomeOnline();
  restartListener();
  stopOnline();
  if (on) onlineTimer = setInterval(loadOnline, 30000);
  loadOnline();
});
function renderHomeOnline() {
  const on = onlineOn();
  $("#opt-online").checked = on;
  $("[data-online-wrap]").hidden = !on;
  $("[data-online-me]").textContent = on ? (GUEST ? tr("You're listed as {0}.", plainName(store.get("user"))) : tr("You're listed as @{0}.", store.get("user") || "")) : "";
}

// ---------------------------------------------------------------------------
// People you talked to (usernames only, never the messages). Kept in the encrypted
// backup only if you choose; otherwise it's gone when you log out.
// ---------------------------------------------------------------------------
const talkedList = () => store.get("talked", []);
function addTalked(user) {
  const l = talkedList().filter((t) => t.user !== user);
  l.unshift({ user, at: Date.now() });
  store.set("talked", l.slice(0, 200));
  renderTalked();
  if (store.get("keepTalked")) saveVault();
}
function renderTalked() {
  const box = $("[data-talked]");
  if (!box) return;
  const list = talkedList();
  $("#opt-keep-talked").checked = !!store.get("keepTalked");
  box.replaceChildren();
  $("[data-talked-clear]").hidden = !list.length;
  if (!list.length) {
    const p = document.createElement("li"); p.className = "contacts-empty";
    p.textContent = "Nobody yet. People you chat with from Who's online appear here.";
    box.append(p);
    return;
  }
  for (const t of list) {
    const li = document.createElement("li"); li.className = "contact";
    const who = document.createElement("div"); who.className = "who2";
    const b = document.createElement("b"); b.textContent = at(t.user);
    const when = document.createElement("span"); when.textContent = new Date(t.at).toLocaleDateString();
    who.append(b, when);
    const chat = document.createElement("button"); chat.className = "btn primary"; chat.textContent = "Chat";
    chat.title = "Works when they're in Who's online";
    chat.addEventListener("click", () => {
      if (!onlineOn()) return toast("Turn on \"Show me in Who's online\" to call people by username");
      startSearch("direct", { user: t.user });
    });
    const msg = document.createElement("button"); msg.className = "icon-btn"; msg.textContent = "✉"; msg.title = "Leave a message"; msg.setAttribute("aria-label", tr("Leave a message for {0}", "@" + t.user));
    msg.addEventListener("click", () => openCompose("@" + t.user));
    // Guests can't send or receive offline messages.
    msg.hidden = GUEST || isGuestName(t.user);
    const del = document.createElement("button"); del.className = "icon-btn"; del.textContent = "✕"; del.title = "Remove"; del.setAttribute("aria-label", "Remove " + t.user);
    del.addEventListener("click", () => { store.set("talked", talkedList().filter((x) => x.user !== t.user)); renderTalked(); if (store.get("keepTalked")) saveVault(); });
    li.append(who, chat, msg, del);
    box.append(li);
  }
}
$("#opt-keep-talked").addEventListener("change", (e) => {
  store.set("keepTalked", e.target.checked);
  toast(e.target.checked ? "The list is kept in your encrypted backup" : "The list will be deleted when you log out");
  saveVault();
});
$("[data-talked-clear]").addEventListener("click", () => {
  if (!confirm("Clear the list of people you talked to?")) return;
  store.set("talked", []);
  renderTalked();
  saveVault();
});

// ---------------------------------------------------------------------------
// Offline messages. Off unless you turn it on. You choose how long they're kept (1-15
// days) and how many a day you accept (1-100). Each message is locked on the sender's
// device to your mailbox key (made from your password) and signed with their security
// key; our server only stores the locked bytes and deletes them once you've got them.
// ---------------------------------------------------------------------------
let mailbox = { on: false, days: 7, daily: 50 };
function renderMailboxSettings() {
  const f = $("#f-mailbox");
  if (!f) return;
  f.on.checked = !!mailbox.on;
  f.days.value = mailbox.days;
  f.daily.value = mailbox.daily;
  $("[data-mailbox-opts]").hidden = !mailbox.on;
}
// Saves go one at a time, and only the newest answer updates the screen, so a slow
// earlier save can't put back a value the person has just changed.
let mailboxSeq = 0, mailboxChain = Promise.resolve();
function saveMailbox(on, days, daily) {
  const k = store.get("vaultKey");
  if (on && !k) { toast("Log out and in again to turn this on"); return Promise.resolve(false); }
  const seq = ++mailboxSeq;
  const run = mailboxChain.then(async () => {
    try {
      const r = await api("/api/mailbox", { on, days, daily, pub: on ? mailboxPublic(k) : "" });
      if (seq !== mailboxSeq) return false;
      mailbox = { on: r.on, days: r.days, daily: r.daily };
      renderMailboxSettings();
      return true;
    } catch (e) { toast(e.message); return false; }
  });
  mailboxChain = run.catch(() => {});
  return run;
}
$("#f-mailbox").addEventListener("submit", (e) => e.preventDefault());
$("#f-mailbox").addEventListener("change", async (e) => {
  const f = e.currentTarget;
  const days = Math.max(1, Math.min(15, parseInt(f.days.value, 10) || 7));
  const daily = Math.max(1, Math.min(100, parseInt(f.daily.value, 10) || 50));
  if (e.target === f.on && !f.on.checked && !confirm("Turn off offline messages? Messages waiting for you on the server are deleted.")) { f.on.checked = true; return; }
  if (await saveMailbox(f.on.checked, days, daily)) toast(mailbox.on ? tr("Offline messages on: kept {0} days, up to {1} a day", mailbox.days, mailbox.daily) : "Offline messages off");
});

const INBOX_MAX = 300;
const inboxList = () => store.get("inbox", []);
let inboxBusy = false;
async function loadInbox() {
  const k = store.get("vaultKey");
  if (!k || !mailbox.on || inboxBusy || !store.get("token")) { renderInbox(); return; }
  inboxBusy = true;
  try {
    const r = await api("/api/inbox");
    const me = store.get("user");
    const got = [];
    const ids = [];
    for (const m of r.messages || []) {
      ids.push(m.id);
      let x;
      try { x = JSON.parse(mailOpen(k, m.blob)); } catch { continue; } // not for us, or damaged
      if (!x || x.from !== m.from || x.to !== me || typeof x.body !== "string" || typeof x.at !== "number") continue;
      if (checkText(x.body) || chatProblem(x.body)) continue;
      let ok = false;
      try { ok = identityVerifyNote(x.idpub, `${x.from}|${x.to}|${x.at}|${x.body}`, x.sig); } catch {}
      if (!ok) continue;
      const fp = (await sha256hex("fp|" + x.idpub)).slice(0, 32);
      const known = await pinGet("@" + x.from);
      if (!known) await pinSet("@" + x.from, fp);
      got.push({ id: m.id, from: x.from, body: x.body, at: Math.min(x.at, Date.now()), warn: !!known && known !== fp });
    }
    if (got.length) {
      store.set("inbox", [...got, ...inboxList()].slice(0, INBOX_MAX));
      toast(got.length === 1 ? tr("New message from {0}", "@" + got[0].from) : tr("{0} new messages", got.length));
    }
    // Stored on this device now, so the server copy is deleted.
    if (ids.length) await api("/api/mail/ack", { ids });
  } catch {}
  inboxBusy = false;
  renderInbox();
}
function renderInbox() {
  const wrap = $("[data-inbox-wrap]");
  if (!wrap) return;
  const list = inboxList();
  wrap.hidden = !list.length && !mailbox.on;
  $("[data-inbox-count]").textContent = list.length ? String(list.length) : "";
  const box = $("[data-inbox]");
  box.replaceChildren();
  if (!list.length) {
    const p = document.createElement("li"); p.className = "contacts-empty";
    p.textContent = "No messages.";
    box.append(p);
    return;
  }
  for (const m of list) {
    const li = document.createElement("li"); li.className = "mail";
    const head = document.createElement("div"); head.className = "mail-head";
    const who = document.createElement("b"); who.textContent = "@" + m.from; who.setAttribute("data-notr", "");
    const when = document.createElement("span"); when.className = "muted small"; when.textContent = new Date(m.at).toLocaleString();
    head.append(who, " ", when);
    const body = document.createElement("p"); body.className = "mail-body"; body.setAttribute("data-notr", ""); body.textContent = m.body;
    li.append(head);
    if (m.warn) { const w = document.createElement("p"); w.className = "f-warn"; w.textContent = tr("⚠ The security key for {0} is different from last time. They may have made a new account, or someone may be pretending to be them. Don't share anything private until you're sure, for example by comparing the safety code another way.", "@" + m.from); li.append(w); }
    li.append(body);
    const row = document.createElement("div"); row.className = "row";
    const reply = document.createElement("button"); reply.className = "btn small"; reply.textContent = "Reply";
    reply.addEventListener("click", () => openCompose("@" + m.from));
    const chat = document.createElement("button"); chat.className = "btn small"; chat.textContent = "Chat";
    chat.addEventListener("click", () => { if (!onlineOn()) return toast("Turn on \"Show me in Who's online\" to call people by username"); startSearch("direct", { user: m.from }); });
    const del = document.createElement("button"); del.className = "icon-btn"; del.textContent = "✕"; del.setAttribute("aria-label", "Delete message");
    del.addEventListener("click", () => { store.set("inbox", inboxList().filter((x) => !(x.id === m.id && x.from === m.from))); renderInbox(); });
    row.append(reply, chat, del);
    li.append(row);
    box.append(li);
  }
}
$("[data-inbox-clear]").addEventListener("click", () => {
  if (!inboxList().length || !confirm("Delete all messages from this device?")) return;
  store.set("inbox", []);
  renderInbox();
});

// Writing an offline message.
function openCompose(to = "") {
  const f = $("#f-compose");
  f.reset();
  formError(f, "");
  f.to.value = to;
  $("[data-compose-me]").textContent = tr("They'll see your username @{0}.", store.get("user") || "");
  $("[data-compose]").hidden = false;
  (to ? f.body : f.to).focus();
}
$("#f-compose").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  formError(f, "");
  const to = f.to.value.trim().replace(/^@/, "");
  const body = f.body.value.replace(/\s+$/, "");
  if (!to) return formError(f, "Who is it for? A username or Chat ID");
  const problem = checkText(body) || chatProblem(body);
  if (problem) return formError(f, problem);
  const sk = store.get("idKey");
  if (!sk) return formError(f, "Log out and in again to send offline messages");
  setBusy(f, true, "Locking and sending…");
  try {
    const key = await api("/api/mail/key?to=" + encodeURIComponent(to));
    const me = store.get("user");
    const at = Date.now();
    const sig = identitySignNote(sk, `${me}|${key.to}|${at}|${body}`);
    const blob = mailSeal(key.pub, JSON.stringify({ v: 1, from: me, to: key.to, at, body, idpub: identityPublic(sk), sig }));
    const r = await api("/api/mail", { to: key.to, blob });
    $("[data-compose]").hidden = true;
    toast(tr("Sent. It waits up to {0} days for @{1}.", r.days, r.to));
  } catch (err) {
    formError(f, err.message);
  } finally {
    setBusy(f, false);
  }
});
$("[data-compose]").addEventListener("click", (e) => { if (e.target === e.currentTarget || e.target.closest("[data-compose-close]")) e.currentTarget.hidden = true; });
$("[data-compose-new]").addEventListener("click", () => openCompose(""));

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
  if (S !== A) return;
  const s = S;
  const run = ++lockRun;
  const box = $("[data-lockchain]");
  box.classList.remove("done");
  $("[data-lc-title]").textContent = "ESTABLISHING SECRET CHANNEL";
  const blocks = $$(".lc-block", box), links = $$(".lc-link", box);
  blocks.forEach((b) => { b.classList.remove("ok", "active"); });
  links.forEach((l) => l.classList.remove("ok"));
  $("[data-lc-val]", blocks[3]).textContent = "OPEN";
  $(".lc-lock use", blocks[3]).setAttribute("href", "#i-unlock");
  const values = [groupHex(b64hex(myPub)), groupHex(b64hex(peerPub)), "SAFETY " + code.slice(0, 14) + " …"];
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
  if (s.transport && A === s) finishLockchain(s.transport);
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
await initI18n().catch(() => {});
{
  // App language pickers (welcome screen and settings).
  for (const sel of $$("[data-ui-lang]")) {
    const auto = document.createElement("option"); auto.value = "auto"; auto.textContent = "Automatic (browser language)";
    sel.append(auto, ...LANGS.map(([c, n]) => { const o = document.createElement("option"); o.value = c; o.textContent = n; o.setAttribute("data-notr", ""); return o; }));
    sel.value = savedChoice();
    sel.addEventListener("change", async () => { await setLang(sel.value); for (const o of $$("[data-ui-lang]")) o.value = sel.value; });
  }
}
document.documentElement.dataset.ready = "1";
if (GUEST && store.get("token")) {
  show("home", { push: false });
  // If the page was closed, the old guest session ended; refreshMe then starts a new one with the same name.
  refreshMe();
} else if (store.get("token")) {
  show("home", { push: false });
  refreshMe();
} else {
  show("welcome", { push: false });
}

// A gentle nudge, never a rule: any password is accepted, but short ones are easy to guess.
{
  const pw = $("#f-signup [name=password]");
  const hint = $("[data-pw-hint]");
  if (pw && hint) pw.addEventListener("input", () => {
    const v = pw.value;
    const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(v)).length;
    hint.textContent = !v ? "" : v.length < 8 ? "Easy to guess. A few random words is much safer." : v.length < 12 && kinds < 3 ? "OK. Longer is stronger." : "Strong ✓";
    hint.dataset.level = !v ? "" : v.length < 8 ? "weak" : v.length < 12 && kinds < 3 ? "ok" : "strong";
  });
}

// ---------------------------------------------------------------------------
// Photos, videos and files, sent device-to-device.
// Every piece travels inside the same end-to-end encrypted channel as messages.
// Nothing is stored on our server. The receiver must accept each file, and
// photos and videos stay blurred until they tap them.
// ---------------------------------------------------------------------------
const FILE_CHUNK_P2P = 32 * 1024;           // fits one data-channel message after encryption
const FILE_CHUNK_RELAY = 4 * 1024;          // fits the relay's 8 KB frame limit
const RELAY_FILE_MAX = 50 * 1024 * 1024;    // the relay is for text; big files go direct
const MAX_PENDING_OFFERS = 5;
const RISKY_EXT = /\.(exe|msi|bat|cmd|com|scr|pif|vbs|vbe|js|jse|wsf|wsh|ps1|psm1|hta|jar|apk|appx|msix|dmg|pkg|app|deb|rpm|sh|run|lnk|reg|iso|img|vhd|docm|xlsm|pptm|dll|sys|cpl)$/i;

function fmtSize(n) {
  if (n < 1024) return n + " B";
  const u = ["KB", "MB", "GB", "TB"]; let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return (n < 10 ? n.toFixed(1) : Math.round(n)) + " " + u[i];
}
// A safe file name: no folders, no control characters, no hidden extensions.
function cleanName(name) {
  let n = String(name || "file").normalize("NFC").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/[\\/:*?"<>|]/g, "_").trim();
  n = n.replace(/^\.+/, "").slice(-120);
  return n || "file";
}
function newFileId() { return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join(""); }
const b64bytes = {
  enc(u8) { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); },
  dec(str) { const bin = atob(str); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8; },
};
// Decide what a file really is from its first bytes, never from the sender's word.
function sniff(head) {
  const h = head, at = (i, ...b) => b.every((x, k) => h[i + k] === x);
  if (at(0, 0xff, 0xd8, 0xff)) return { kind: "image", mime: "image/jpeg" };
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return { kind: "image", mime: "image/png" };
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return { kind: "image", mime: "image/gif" };
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return { kind: "image", mime: "image/webp" };
  if (at(4, 0x66, 0x74, 0x79, 0x70)) {
    const brand = String.fromCharCode(...h.slice(8, 12));
    if (/^(avif|avis)/.test(brand)) return { kind: "image", mime: "image/avif" };
    if (/^(heic|heix|mif1|msf1)/.test(brand)) return { kind: "file", mime: "image/heic" };
    if (/^qt/.test(brand)) return { kind: "video", mime: "video/quicktime" };
    return { kind: "video", mime: "video/mp4" };
  }
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return { kind: "video", mime: "video/webm" };
  return { kind: "file", mime: "application/octet-stream" };
}

function fileCard(who) {
  const li = document.createElement("li");
  li.className = "msg file-card " + who;
  const log = S.log;
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.append(li);
  if (stick || who === "me") log.scrollTop = log.scrollHeight;
  return li;
}
function cardHead(li, name, size, note) {
  li.replaceChildren();
  const t = document.createElement("div"); t.className = "f-name"; t.textContent = "📎 " + name;
  const m = document.createElement("div"); m.className = "f-meta"; m.textContent = fmtSize(size) + (note ? " · " + note : "");
  li.append(t, m);
  return m;
}
function cardBar(li) {
  const bar = document.createElement("div"); bar.className = "f-bar";
  const fill = document.createElement("span"); bar.append(fill);
  li.append(bar);
  return (frac) => { fill.style.width = Math.min(100, Math.round(frac * 100)) + "%"; };
}
function cardButton(li, label, cls, fn) {
  const b = document.createElement("button"); b.type = "button"; b.className = "f-btn " + (cls || ""); b.textContent = label;
  b.addEventListener("click", fn);
  li.append(b);
  return b;
}

// ---- sending ----
function canSendFiles() {
  S = A;
  if (!S || S.ended || !S.transport) { toast("Not connected"); return false; }
  if (S.keyChanged) { toast("Answer the security warning first"); return false; }
  return true;
}
function offerFile(file) {
  if (!canSendFiles()) return;
  if (S.transport === "relay" && file.size > RELAY_FILE_MAX) return askDirect(file);
  const s = S;
  s.outFiles ||= new Map();
  if ([...s.outFiles.values()].filter((f) => f.state === "offered").length >= 3) return toast("Wait for them to answer your other files first");
  const id = newFileId();
  const name = cleanName(file.name);
  const li = fileCard("me");
  const meta = cardHead(li, name, file.size, tr("waiting for them to accept…"));
  const f = { id, file, name, size: file.size, state: "offered", li, meta, sent: 0 };
  f.cancelBtn = cardButton(li, "Cancel", "", () => stopOutgoing(s, f, true));
  s.outFiles.set(id, f);
  if (!sendFrameFor(s, { t: "f-offer", id, name, size: file.size })) { meta.textContent = fmtSize(file.size) + " · " + tr("couldn't send"); s.outFiles.delete(id); }
}
async function waitForRoom(s) {
  // Back-pressure: don't pile more than ~1 MB into the network buffer.
  for (;;) {
    if (s.ended) return false;
    const buf = s.transport === "p2p" ? s.dc?.bufferedAmount ?? 0 : s.ws?.bufferedAmount ?? 0;
    if (buf < 1024 * 1024) return true;
    await sleep(s.transport === "p2p" ? 15 : 40);
  }
}
async function pumpFile(s, f) {
  f.state = "sending";
  f.meta.textContent = fmtSize(f.size) + " · " + tr("sending…");
  const progress = cardBar(f.li);
  const chunk = s.transport === "p2p" ? FILE_CHUNK_P2P : FILE_CHUNK_RELAY;
  let i = 0;
  while (f.sent < f.size) {
    if (f.state !== "sending" || s.ended) return;
    if (!(await waitForRoom(s))) return;
    const piece = new Uint8Array(await f.file.slice(f.sent, f.sent + chunk).arrayBuffer());
    if (f.state !== "sending") return;
    if (!sendFrameFor(s, { t: "f-chunk", id: f.id, i: i++, d: b64bytes.enc(piece) })) { f.meta.textContent = fmtSize(f.size) + " · " + tr("connection lost"); f.state = "failed"; return; }
    f.sent += piece.length;
    progress(f.sent / f.size);
    if (piece.length === 0) break;
  }
  sendFrameFor(s, { t: "f-end", id: f.id, n: i, size: f.size });
  f.state = "done";
  f.meta.textContent = fmtSize(f.size) + " · " + tr("sent ✓");
  f.cancelBtn?.remove();
}
function stopOutgoing(s, f, tell) {
  if (f.state === "done") return;
  f.state = "cancelled";
  f.meta.textContent = fmtSize(f.size) + " · " + tr("cancelled");
  f.cancelBtn?.remove();
  if (tell) sendFrameFor(s, { t: "f-stop", id: f.id });
}

// ---- receiving ----
async function onFileFrame(fr) {
  const s = S;
  if (!s || typeof fr.id !== "string" || !/^[0-9a-f]{16}$/.test(fr.id)) return;
  s.inFiles ||= new Map(); s.outFiles ||= new Map();
  switch (fr.t) {
    case "f-offer": {
      const size = fr.size;
      if (!Number.isSafeInteger(size) || size < 0 || s.inFiles.has(fr.id)) return;
      const pending = [...s.inFiles.values()].filter((x) => x.state === "offered").length;
      if (pending >= MAX_PENDING_OFFERS) { sendFrameFor(s, { t: "f-no", id: fr.id }); return; }
      const name = cleanName(fr.name);
      const who = s.match?.name || s.name || "They";
      const li = fileCard("them");
      const meta = cardHead(li, name, size, tr("{0} wants to send you this", who));
      const warn = RISKY_EXT.test(name) ? "This kind of file can run programs on your device. Only accept it if you trust them." : "";
      if (warn) { const w = document.createElement("div"); w.className = "f-warn"; w.textContent = "⚠ " + warn; li.append(w); }
      const f = { id: fr.id, name, size, state: "offered", li, meta, got: 0, next: 0, parts: [], buf: [], bufBytes: 0, head: null };
      s.inFiles.set(fr.id, f);
      const yes = cardButton(li, "Accept", "primary", () => acceptFile(s, f, yes, no));
      const no = cardButton(li, "Decline", "", () => {
        f.state = "declined"; yes.remove(); no.remove();
        meta.textContent = fmtSize(size) + " · " + tr("declined");
        sendFrameFor(s, { t: "f-no", id: f.id });
      });
      break;
    }
    case "f-ok": {
      const f = s.outFiles.get(fr.id);
      if (f && f.state === "offered") pumpFile(s, f);
      break;
    }
    case "f-no": {
      const f = s.outFiles.get(fr.id);
      if (f && f.state === "offered") { f.state = "declined"; f.meta.textContent = fmtSize(f.size) + " · " + tr("they declined"); f.cancelBtn?.remove(); }
      break;
    }
    case "f-stop": {
      const o = s.outFiles.get(fr.id);
      if (o && o.state !== "done") { o.state = "cancelled"; o.meta.textContent = fmtSize(o.size) + " · " + tr("they stopped it"); o.cancelBtn?.remove(); }
      const f = s.inFiles.get(fr.id);
      if (f && f.state !== "done") abortFile(f, tr("they cancelled"));
      break;
    }
    case "f-chunk": {
      const f = s.inFiles.get(fr.id);
      if (!f || f.state !== "receiving" || fr.i !== f.next || typeof fr.d !== "string") return;
      let bytes;
      try { bytes = b64bytes.dec(fr.d); } catch { return abortFile(f, tr("damaged"), s); }
      if (f.got + bytes.length > f.size) return abortFile(f, tr("bigger than announced"), s);
      f.next++;
      f.got += bytes.length;
      if (!f.head) f.head = bytes.slice(0, 16);
      if (f.writer) {
        f.writing = (f.writing || Promise.resolve()).then(() => f.writer.write(bytes));
      } else {
        // Group small pieces into larger blobs; browsers keep big blobs on disk, not in memory.
        f.buf.push(bytes); f.bufBytes += bytes.length;
        if (f.bufBytes >= 8 * 1024 * 1024) { f.parts.push(new Blob(f.buf)); f.buf = []; f.bufBytes = 0; }
      }
      f.progress?.(f.size ? f.got / f.size : 1);
      break;
    }
    case "f-end": {
      const f = s.inFiles.get(fr.id);
      if (!f || f.state !== "receiving") return;
      if (fr.n !== f.next || f.got !== f.size) return abortFile(f, tr("incomplete"), s);
      finishFile(f);
      break;
    }
  }
}
async function acceptFile(s, f, yes, no) {
  if (s.ended || f.state !== "offered") return;
  yes.remove(); no.remove();
  // Very large files on computers: write straight to a file instead of memory.
  if (f.size > 300 * 1024 * 1024 && window.showSaveFilePicker) {
    try {
      const h = await showSaveFilePicker({ suggestedName: f.name });
      f.writer = await h.createWritable();
      f.savedTo = h.name;
    } catch { /* they chose not to pick a place: keep it in the browser */ }
  }
  f.state = "receiving";
  f.meta.textContent = fmtSize(f.size) + " · " + tr("receiving…");
  f.progress = cardBar(f.li);
  f.stopBtn = cardButton(f.li, "Stop", "", () => { sendFrameFor(s, { t: "f-stop", id: f.id }); abortFile(f, tr("stopped")); });
  sendFrameFor(s, { t: "f-ok", id: f.id });
}
function abortFile(f, why, s) {
  if (f.state === "done" || f.state === "failed") return;
  f.state = "failed";
  f.parts = []; f.buf = [];
  try { f.writer?.abort(); } catch {}
  f.meta.textContent = fmtSize(f.size) + " · " + why;
  f.stopBtn?.remove();
  if (s) sendFrameFor(s, { t: "f-stop", id: f.id });
}
async function finishFile(f) {
  f.state = "done";
  f.stopBtn?.remove();
  if (f.writer) {
    try { await f.writing; await f.writer.close(); } catch { f.meta.textContent = fmtSize(f.size) + " · " + tr("couldn't save"); return; }
    f.meta.textContent = fmtSize(f.size) + ` · saved as ${f.savedTo} ✓`;
    return;
  }
  if (f.buf.length) { f.parts.push(new Blob(f.buf)); f.buf = []; }
  const type = sniff(f.head || new Uint8Array());
  const blob = new Blob(f.parts, { type: type.mime });
  f.parts = [];
  const url = URL.createObjectURL(blob);
  (S?.fileUrls || fileUrls).push(url);
  f.meta.textContent = fmtSize(f.size) + " · " + tr("received ✓");
  f.li.querySelector(".f-bar")?.remove();
  if (type.kind === "image" || type.kind === "video") {
    const box = document.createElement("div"); box.className = "f-media blurred";
    const cover = document.createElement("button"); cover.type = "button"; cover.className = "f-cover";
    cover.textContent = type.kind === "image" ? "Photo hidden · tap to view" : "▶ Video hidden · tap to show";
    if (type.kind === "image") {
      const img = new Image(); img.alt = "Photo from your chat partner"; img.src = url; img.decoding = "async";
      box.append(img, cover);
      cover.addEventListener("click", () => { box.classList.remove("blurred"); cover.remove(); });
    } else {
      box.append(cover);
      cover.addEventListener("click", () => {
        const v = document.createElement("video"); v.src = url; v.controls = true; v.playsInline = true; v.preload = "metadata";
        box.classList.remove("blurred"); cover.replaceWith(v);
      });
    }
    f.li.append(box);
  }
  const a = document.createElement("a"); a.className = "f-btn"; a.href = url; a.download = f.name; a.textContent = "Save";
  a.rel = "noopener";
  if (RISKY_EXT.test(f.name)) a.addEventListener("click", (e) => { if (!confirm(tr("\"{0}\" can run programs on your device. Only open it if you trust where it came from. Save anyway?", f.name))) e.preventDefault(); });
  f.li.append(a);
}
function stopAllFiles(s) {
  for (const f of s.outFiles?.values() || []) if (f.state === "offered" || f.state === "sending") { f.state = "cancelled"; f.meta.textContent = fmtSize(f.size) + " · " + tr("chat ended"); f.cancelBtn?.remove(); }
  for (const f of s.inFiles?.values() || []) if (f.state === "offered" || f.state === "receiving") { f.state = "failed"; f.parts = []; f.buf = []; try { f.writer?.abort(); } catch {} f.meta.textContent = fmtSize(f.size) + " · " + tr("chat ended"); f.li.querySelectorAll(".f-btn").forEach((b) => b.remove()); }
  // Files that finished stay viewable until the next chat starts.
}
// Received files stay viewable until the next chat starts, then are freed.
const fileUrls = [];
function freeFileUrls() { for (const u of fileUrls.splice(0)) URL.revokeObjectURL(u); }

{
  const picker = $("[data-file-input]");
  $("[data-attach]").addEventListener("click", () => { if (canSendFiles()) picker.click(); });
  picker.addEventListener("change", () => { for (const file of [...picker.files].slice(0, 5)) offerFile(file); picker.value = ""; });
  const log = $("#s-chat");
  log.addEventListener("dragover", (e) => { S = A; if (S?.transport && !S.ended && e.dataTransfer?.types?.includes("Files")) { e.preventDefault(); log.classList.add("drop"); } });
  log.addEventListener("dragleave", () => log.classList.remove("drop"));
  log.addEventListener("drop", (e) => { log.classList.remove("drop"); if (!e.dataTransfer?.files?.length) return; e.preventDefault(); for (const file of [...e.dataTransfer.files].slice(0, 5)) offerFile(file); });
}


// ---------------------------------------------------------------------------
// Nicknames for saved contacts (stored only in your encrypted contact list)
// ---------------------------------------------------------------------------
function askNickname(chatId) {
  const c = contactsList().find((x) => x.chatId === chatId);
  if (!c) return;
  const n = prompt(tr("Nickname for {0} (only you see it)", chatId), c.name && c.name !== chatId ? c.name : "");
  if (n === null) return;
  const name = cleanName(n).slice(0, 40) || chatId;
  saveContacts(contactsList().map((x) => (x.chatId === chatId ? { ...x, name, savedAt: Date.now() } : x)));
  if (A && A.name === chatId && current === "chat") $("[data-peer-name]").textContent = name;
  renderChatTabs();
  toast(name === chatId ? "Nickname removed" : `Saved as "${name}"`);
}

// ---------------------------------------------------------------------------
// Switching a relayed chat to a direct link (for big files). Both must agree.
// ---------------------------------------------------------------------------
function askDirect(file) {
  const s = S;
  if (s.directAsked) return toast("Waiting for them to answer");
  if (!confirm(`This file is bigger than ${fmtSize(RELAY_FILE_MAX)}, the limit while "Hide my IP" is on.\n\nSwitch this chat to a direct link? You both have to agree. A direct link shows your internet address to each other (it can reveal roughly where you are). Messages and files stay end-to-end encrypted.`)) return;
  s.directAsked = true;
  s.directFile = file;
  sendFrameFor(s, { t: "direct-ask" });
  sys("You asked to switch to a direct link for a big file. Waiting for them…");
}
function onDirectAsk() {
  const s = S;
  if (!s || s.transport !== "relay" || s.upgrading) return;
  const li = sysWarn("They want to send a big file and asked to switch to a direct link. This shows your internet address to each other (it can reveal roughly where you are). Messages stay end-to-end encrypted.");
  const yes = document.createElement("button"); yes.textContent = "Allow direct link";
  const no = document.createElement("button"); no.textContent = "Keep my IP hidden";
  yes.addEventListener("click", () => { li.remove(); if (!use(s) || s.ended) return; sendFrameFor(s, { t: "direct-ok" }); sys("Switching to a direct link…"); startUpgrade(); });
  no.addEventListener("click", () => { li.remove(); if (!use(s) || s.ended) return; sendFrameFor(s, { t: "direct-no" }); });
  li.append(document.createElement("br"), yes, " ", no);
}
function startUpgrade() {
  if (!S || S.ended || S.transport !== "relay" || S.upgrading) return;
  if (!S.ws || S.ws.readyState !== 1) return upgradeFailed();
  S.upgrading = true;
  S.pendingCandidates = S.pendingCandidates || [];
  const mine = S;
  S.upgradeTimer = setTimeout(() => { if (use(mine) && S.upgrading) upgradeFailed(); }, 20000);
  startP2P().catch(() => upgradeFailed());
}
function finishUpgrade(dc) {
  clearTimeout(S.upgradeTimer);
  S.upgrading = false;
  S.dc = dc;
  S.transport = "p2p";
  setLinkState("p2p", "Direct · peer-to-peer");
  sys("Switched to a direct link. Big files can go now.");
  lobbySend({ t: "p2p" });
  S.iSentP2P = true;
  maybeCloseLobby();
  if (S.directFile) { const f = S.directFile; S.directFile = null; S.directAsked = false; offerFile(f); }
}
function upgradeFailed() {
  if (!S) return;
  clearTimeout(S.upgradeTimer);
  const was = S.upgrading;
  S.upgrading = false;
  try { if (S.transport === "relay") { S.pc?.close(); S.pc = null; } } catch {}
  S.directAsked = false; S.directFile = null;
  if (was) sys("A direct link couldn't be made (a firewall or network may block it). The chat stays on the relay.");
}

// ---------------------------------------------------------------------------
// Test bot: a practice chat that runs entirely on this device.
// It uses two real encrypted sessions (yours and the bot's), so every message
// and file goes through the same encryption as a real chat, just without a network.
// ---------------------------------------------------------------------------
const BOT_NAME = "Test bot";
function openBot() {
  const open = CHATS.find((c) => c.mode === "bot" && !c.ended);
  if (open) return openChat(open);
  if (liveChats().length >= MAX_LIVE_CHATS) return toast(tr("You have {0} chats open. Close one first.", MAX_LIVE_CHATS));
  const mine = new Chat(), bot = new Chat();
  let code;
  try { code = mine.complete(bot.myPublic(), true); bot.complete(mine.myPublic(), false); } catch { return toast("Couldn't start the test bot"); }
  S = newSession({ mode: "bot", chat: mine, name: BOT_NAME });
  Object.assign(S, { bot: { chat: bot, files: new Map(), out: null }, initiator: true, peerLangs: myLangs(), peerAvatar: "p:robot", iKeep: false, theyKeep: false, sentContact: false });
  A = S;
  openChatScreen(code, false);
  runLockchain(mine.myPublic(), bot.myPublic(), code);
  S.transport = "bot";
  setLinkState("p2p", "Test bot · runs only on your device");
  chatReady();
  const s = S;
  setTimeout(() => botSay(s, "Hi! I'm the test bot. I live only on your device, but everything you send me is encrypted exactly like a real chat. Type help to see what I can do."), 500);
}
function botSend(s, obj) {
  if (s.ended || !use(s)) return;
  let ct;
  try { ct = obj.t === "f-chunk" ? s.bot.chat.encryptBulk(JSON.stringify(obj)) : s.bot.chat.encrypt(JSON.stringify(obj)); } catch { return; }
  onCipher(ct);
}
function botSay(s, text) {
  botSend(s, { t: "typing" });
  setTimeout(() => botSend(s, { t: "msg", body: text }), 350 + Math.min(text.length * 6, 900));
}
function randInt(n) { return crypto.getRandomValues(new Uint32Array(1))[0] % n; }
const BOT_HELP = "Things you can type:\n• help — this list\n• echo <words> — I repeat your words\n• dice — roll a die\n• coin — flip a coin\n• time — your device's time\n• photo — I send you a test photo (you'll see the accept + blur steps)\n• safety — what the safety code means\n• ping — check I'm awake\nYou can also send me a photo, video or file with 📎 and I'll tell you if it arrived intact.";
function botReceive(s, ct) {
  if (s.ended || !use(s)) return;
  let f;
  try { f = JSON.parse(s.bot.chat.decrypt(ct)); } catch { return; }
  switch (f.t) {
    case "msg": {
      const raw = String(f.body || "").trim();
      const cmd = raw.toLowerCase();
      if (["help", "hi", "hello", "start", "?", "menu"].includes(cmd)) return botSay(s, BOT_HELP);
      if (cmd.startsWith("echo ")) return botSay(s, raw.slice(5).trim() || "…");
      if (cmd === "dice" || cmd === "roll") return botSay(s, `🎲 You rolled a ${randInt(6) + 1}.`);
      if (cmd === "coin" || cmd === "flip") return botSay(s, randInt(2) ? "🪙 Heads." : "🪙 Tails.");
      if (cmd === "time") return botSay(s, `🕒 Your device says it's ${new Date().toLocaleString()}.`);
      if (cmd === "ping") return botSay(s, "pong 🏓");
      if (cmd === "safety") return botSay(s, `Our safety code is ${s.code}. In a real chat, both of you see the same code only if nobody is secretly in the middle — compare it with your partner, ideally by voice.`);
      if (cmd === "photo" || cmd === "picture" || cmd === "image") return botSendPhoto(s);
      return botSay(s, `You said: "${raw.slice(0, 300)}". It reached me encrypted and intact. Type help to see what I can do.`);
    }
    case "f-offer": {
      if (!/^[0-9a-f]{16}$/.test(f.id) || !Number.isSafeInteger(f.size)) return;
      s.bot.files.set(f.id, { name: cleanName(f.name), size: f.size, got: 0, next: 0 });
      botSay(s, `Thanks! Accepting "${cleanName(f.name)}" (${fmtSize(f.size)})…`);
      setTimeout(() => botSend(s, { t: "f-ok", id: f.id }), 300);
      return;
    }
    case "f-chunk": {
      const x = s.bot.files.get(f.id);
      if (!x || f.i !== x.next || typeof f.d !== "string") return;
      x.next++;
      try { x.got += b64bytes.dec(f.d).length; } catch {}
      return;
    }
    case "f-end": {
      const x = s.bot.files.get(f.id);
      if (!x) return;
      s.bot.files.delete(f.id);
      const ok = x.got === x.size && f.n === x.next;
      return botSay(s, ok
        ? `✅ "${x.name}" arrived intact: ${fmtSize(x.size)} in ${x.next} encrypted pieces, every one checked. In a real chat it goes straight to the other person's device — it's never uploaded.`
        : `⚠ "${x.name}" didn't arrive complete (${fmtSize(x.got)} of ${fmtSize(x.size)}).`);
    }
    case "f-stop": {
      s.bot.files.delete(f.id);
      if (s.bot.out?.id === f.id) s.bot.out = null;
      return botSay(s, "OK, stopped.");
    }
    case "f-ok": {
      const o = s.bot.out;
      if (o && o.id === f.id) botPump(s, o);
      return;
    }
    case "f-no": {
      if (s.bot.out?.id === f.id) { s.bot.out = null; botSay(s, "No problem — you declined it. In a real chat, declining means nothing is sent."); }
      return;
    }
    default: return; // typing, id, keep, bye: nothing to do
  }
}
async function botSendPhoto(s) {
  const c = document.createElement("canvas");
  c.width = 480; c.height = 320;
  const x = c.getContext("2d");
  const g = x.createLinearGradient(0, 0, 480, 320);
  g.addColorStop(0, "#1b2a49"); g.addColorStop(1, "#f2b441");
  x.fillStyle = g; x.fillRect(0, 0, 480, 320);
  x.fillStyle = "rgba(255,255,255,.9)"; x.font = "bold 44px sans-serif"; x.textAlign = "center";
  x.fillText("TEST PHOTO", 240, 150);
  x.font = "20px sans-serif"; x.fillText("sent by the test bot · " + new Date().toLocaleTimeString(), 240, 195);
  const blob = await new Promise((r) => c.toBlob(r, "image/png"));
  if (!blob || s.ended || !use(s)) return;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const id = newFileId();
  s.bot.out = { id, bytes };
  botSay(s, "Sending you a test photo. You'll be asked to accept it, and it stays blurred until you tap it.");
  setTimeout(() => botSend(s, { t: "f-offer", id, name: "test-photo.png", size: bytes.length }), 700);
}
async function botPump(s, o) {
  const CH = 32 * 1024;
  let i = 0;
  for (let off = 0; off < o.bytes.length; off += CH) {
    if (s.ended || !use(s) || s.bot.out !== o) return;
    botSend(s, { t: "f-chunk", id: o.id, i: i++, d: b64bytes.enc(o.bytes.subarray(off, off + CH)) });
    await sleep(5);
  }
  botSend(s, { t: "f-end", id: o.id, n: i, size: o.bytes.length });
  s.bot.out = null;
}

// ---------------------------------------------------------------------------
// Group chat: everyone connects to everyone (a "mesh"), and each pair has its own
// one-time keys. The server only introduces members by random numbers and, with
// "Hide my IP" on, passes sealed bytes it can't read. Up to 8 people.
// ---------------------------------------------------------------------------
const GROUP_MAX = 8;
const GROUP_RE = /^[2-9A-HJKMNP-Z]{10}$/;
const fmtGroup = (c) => (c ? c.slice(0, 5) + "-" + c.slice(5) : "·····-·····");
// The sheet for starting a group, joining one, or (host) changing its settings.
let gSheetMode = null, gSheetCode = null;
function openGroupSheet(mode, { code = null, title = "", needPass = false } = {}) {
  const f = $("#f-group");
  f.reset();
  formError(f, "");
  gSheetMode = mode;
  gSheetCode = code;
  const show = (k, on) => { $(`[data-gf="${k}"]`).hidden = !on; };
  f.name.value = store.get("gname") || alias();
  if (mode === "edit" && G) {
    f.title.value = G.title || "";
    f.vis.value = G.public ? "public" : "private";
    f.join.value = G.join || "approve";
  }
  show("name", mode !== "edit");
  show("title", mode !== "join");
  show("vis", mode !== "join");
  show("join", mode !== "join");
  $("[data-gsheet-title]").textContent = mode === "new" ? "Start a group" : mode === "edit" ? "Group settings" : title ? tr("Join \"{0}\"", title) : "Join a group";
  $("[data-gsheet-go]").textContent = mode === "new" ? "Start" : mode === "edit" ? "Save" : "Join";
  $("[data-gsheet-note]").textContent = mode === "join"
    ? (needPass ? "This group needs a password. Ask the host for it." : "")
    : "Public groups show their name and size in search. Messages stay end-to-end encrypted either way.";
  gSheetPass(needPass);
  $("[data-gsheet]").hidden = false;
  (mode === "edit" ? f.title : f.name).focus();
}
function gSheetPass(force) {
  const f = $("#f-group");
  const on = force || (gSheetMode !== "join" && f.join.value === "password");
  $('[data-gf="pass"]').hidden = !on;
  f.pass.placeholder = gSheetMode === "edit" && G?.join === "password" ? "Leave empty to keep the current password" : "";
}
$("#f-group").addEventListener("change", (e) => { if (e.target.name === "join") gSheetPass(false); });
$("[data-gsheet]").addEventListener("click", (e) => { if (e.target === e.currentTarget || e.target.closest("[data-gsheet-close]")) e.currentTarget.hidden = true; });
$("#f-group").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  formError(f, "");
  const opts = {
    name: cleanName(f.name.value).slice(0, 24) || alias(),
    title: cleanName(f.title.value).slice(0, 40),
    public: f.vis.value === "public",
    join: f.join.value || "approve",
    pass: f.pass.value,
  };
  if (gSheetMode !== "join") {
    if (opts.public && opts.title.length < 3) return formError(f, "A public group needs a name (at least 3 letters) so people can find it");
    if (opts.title && (checkText(opts.title) || chatProblem(opts.title))) return formError(f, checkText(opts.title) || chatProblem(opts.title));
    if (opts.join === "password" && !opts.pass && !(gSheetMode === "edit" && G?.join === "password")) return formError(f, "Choose a group password");
    if (opts.join === "auto" && opts.public && !confirm("Open and public: anyone can find this group and join without asking. Continue?")) return;
  } else if (!$('[data-gf="pass"]').hidden && !opts.pass) return formError(f, "Enter the group password");
  store.set("gname", opts.name);
  $("[data-gsheet]").hidden = true;
  if (gSheetMode === "edit") { if (G) gsend(G, { t: "g-settings", title: opts.title, public: opts.public, join: opts.join, pass: opts.pass }); return; }
  startGroup(gSheetMode, gSheetCode, opts);
});

// Search public groups.
$("[data-group-search]").addEventListener("submit", async (e) => {
  e.preventDefault();
  const q = e.currentTarget.q.value.trim();
  const box = $("[data-group-results]");
  box.hidden = false;
  box.replaceChildren();
  const wait = document.createElement("div"); wait.className = "around-empty"; wait.textContent = "Searching…"; box.append(wait);
  let r;
  try { r = await api("/api/groups?q=" + encodeURIComponent(q)); } catch (err) { wait.textContent = err.message; return; }
  box.replaceChildren();
  const list = (r.groups || []).filter((g) => GROUP_RE.test(g.room));
  if (!list.length) {
    const p = document.createElement("div"); p.className = "around-empty";
    p.textContent = q ? "No public group matches that. Try another word, or start one." : "No public groups right now. Start one!";
    box.append(p);
    return;
  }
  for (const g of list) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "group-hit";
    const t = document.createElement("b"); t.setAttribute("data-notr", ""); t.textContent = cleanName(g.title).slice(0, 40);
    const how = { auto: "Open", password: "Password", approve: "Ask to join" }[g.join] || "Ask to join";
    const meta = document.createElement("span"); meta.className = "muted small";
    meta.textContent = `${tr("{0}/{1} people", g.count, g.max || GROUP_MAX)} · ${tr(how)}${g.langs?.length ? " · " + g.langs.map((l) => String(l).toUpperCase()).join(" ") : ""}`;
    b.append(t, meta);
    b.addEventListener("click", () => openGroupSheet("join", { code: g.room, title: g.title, needPass: g.join === "password" }));
    box.append(b);
  }
});

function startGroup(kind, code = null, opts = {}) {
  if (!store.get("token")) return;
  const nm = opts.name || store.get("gname") || alias();
  leaveGroup();
  let ws;
  try { ws = new WebSocket(`${WS_BASE}/ws/direct`, ["blindchat", store.get("token")]); } catch { return toast("Couldn't connect"); }
  const g = { ws, kind, code, me: null, host: kind === "new", name: nm, peers: new Map(), count: 0, ended: false, knocks: new Map(), opts,
    title: opts.title || "", public: !!opts.public, join: opts.join || "approve",
    ping: setInterval(() => ws.readyState === 1 && ws.send("ping"), 25000) };
  G = g;
  show("group", { push: false });
  $("[data-glog]").replaceChildren();
  $("[data-group-code]").textContent = fmtGroup(code);
  $("[data-ginput]").value = "";
  gInfo(g);
  gStatus();
  gsys(kind === "new" ? "Creating your group…" : "Knocking on the group…");
  ws.onmessage = (ev) => { if (G !== g) return; let m; try { m = JSON.parse(ev.data); } catch { return; } onGroupServer(g, m); };
  ws.onclose = () => { if (G === g && !g.ended) { gsys("Lost the connection to the group server. People already connected directly can still be reached until they leave."); g.wsLost = true; gStatus(); } };
}
function gsend(g, obj) { if (g.ws?.readyState === 1) g.ws.send(JSON.stringify(obj)); }
function onGroupServer(g, m) {
  switch (m.t) {
    case "hello":
      gsend(g, g.kind === "new"
        ? { t: "g-create", name: g.name, langs: myLangs(), title: g.opts.title || "", public: !!g.opts.public, join: g.opts.join || "approve", pass: g.opts.pass || "" }
        : { t: "g-join", room: g.code, name: g.name, langs: myLangs(), pass: g.opts.pass || "" });
      g.opts.pass = ""; // not kept around
      break;
      break;
    case "g-created":
      g.code = m.room; g.me = m.me;
      $("[data-group-code]").textContent = fmtGroup(g.code);
      gsys({ approve: "Your group is ready. Share the code with the people you want to invite — you'll decide who gets in.",
        password: "Your group is ready. People need the code (or to find it in search, if public) and the group password.",
        auto: "Your group is ready. Anyone with the code can join straight away." }[g.join] || "Your group is ready.");
      gStatus();
      break;
    case "g-waiting": gsys("Waiting for the host to let you in…"); break;
    case "g-result": {
      if (m.r === "need_password" || m.r === "wrong_password") {
        const code = g.code, title = typeof m.title === "string" ? m.title : "";
        leaveGroup();
        show("home", { push: false });
        if (m.r === "wrong_password") toast("Wrong group password.", 4000);
        openGroupSheet("join", { code, title, needPass: true });
        break;
      }
      const why = { unavailable: "No open group has that code.", declined: "The host didn't let you in.", full: `That group is full (${GROUP_MAX} people).`, too_many: "Too many tries. Please wait a few minutes.",
        bad_title: "A public group needs a name (at least 3 letters).", bad_password: "Choose a group password (up to 64 characters)." }[m.r] || "Couldn't join.";
      toast(why, 5000);
      leaveGroup();
      show("home", { push: false });
      break;
    }
    case "g-joined":
      g.me = m.me; g.code = m.room;
      $("[data-group-code]").textContent = fmtGroup(g.code);
      gsys("You're in. Connecting to everyone…");
      for (const x of (m.members || []).slice(0, GROUP_MAX - 1)) if (typeof x.mid === "string") gPeerStart(g, x.mid, true);
      gStatus();
      break;
    case "g-member": gsys("Someone new was let in. Connecting…"); break;
    case "g-knock": gKnock(g, m.mid, m.name); break;
    case "g-info":
      g.title = typeof m.title === "string" ? cleanName(m.title).slice(0, 40) : "";
      g.public = !!m.public;
      g.join = ["approve", "auto", "password"].includes(m.join) ? m.join : "approve";
      gInfo(g);
      break;
    case "g-auto-joined": gsys(tr("\"{0}\" joined.", cleanName(m.name).slice(0, 24) || "Someone")); break;
    case "g-settings-ok": toast("Group settings saved"); break;
    case "g-settings-bad": toast(m.r === "title" ? "A public group needs a name (at least 3 letters)." : "Choose a group password (up to 64 characters)."); break;
    case "g-knock-gone": g.knocks.get(m.mid)?.remove(); g.knocks.delete(m.mid); break;
    case "g-left": {
      const p = g.peers.get(m.mid);
      if (p) { gsys(tr("{0} left.", p.name || "Someone")); gPeerClose(p); g.peers.delete(m.mid); }
      gStatus();
      break;
    }
    case "g-host": g.host = true; gsys("You're the host now: you decide who can join."); gInfo(g); gStatus(); break;
    case "g-signal": gOnSignal(g, m.from, m.data); break;
    case "g-relay": { let b; try { b = b64.dec(m.data); } catch { return; } gOnCipher(g, m.from, b); break; }
    case "error": if (m.msg === "relay limit") gsys("This group has used up its relay allowance for this session."); break;
  }
}
function gKnock(g, mid, name) {
  if (!g.host || typeof mid !== "string") return;
  const li = document.createElement("li");
  li.className = "sys warn";
  li.textContent = `"${cleanName(name).slice(0, 24)}" wants to join the group. Only let in people you invited.`;
  const yes = document.createElement("button"); yes.textContent = "Let in";
  const no = document.createElement("button"); no.textContent = "Decline";
  yes.addEventListener("click", () => { gsend(g, { t: "g-admit", mid, ok: true }); li.remove(); g.knocks.delete(mid); });
  no.addEventListener("click", () => { gsend(g, { t: "g-admit", mid, ok: false }); li.remove(); g.knocks.delete(mid); });
  li.append(document.createElement("br"), yes, " ", no);
  g.knocks.set(mid, li);
  gAppend(li);
}
function gNewPeer(g, mid, initiator) {
  const p = { mid, name: "", chat: new Chat(), initiator, transport: null, pc: null, dc: null, pending: [], code: null, timer: null };
  g.peers.set(mid, p);
  return p;
}
function gPeerStart(g, mid, initiator) {
  if (g.peers.has(mid) || g.peers.size >= GROUP_MAX - 1) return;
  const p = gNewPeer(g, mid, initiator);
  gsend(g, { t: "g-signal", to: mid, data: { kx: p.chat.myPublic(), name: g.name, hide: hideIpOn() } });
}
async function gOnSignal(g, from, d) {
  if (!d || typeof d !== "object" || typeof from !== "string") return;
  let p = g.peers.get(from);
  if (typeof d.kx === "string") {
    if (!p) { if (g.peers.size >= GROUP_MAX - 1) return; p = gNewPeer(g, from, false); }
    if (p.code) return;
    p.name = cleanName(d.name).slice(0, 24) || "Someone";
    try { p.code = p.chat.complete(d.kx, p.initiator); } catch { return; }
    if (!p.initiator) gsend(g, { t: "g-signal", to: from, data: { kx: p.chat.myPublic(), name: g.name, hide: hideIpOn() } });
    if (d.hide || hideIpOn()) gUseRelay(g, p);
    else gStartP2P(g, p).catch(() => gUseRelay(g, p));
    return;
  }
  if (!p) return;
  if (d.fallback) { if (!p.transport) gUseRelay(g, p); return; }
  if (!p.pc) { p.pending.push(d); return; }
  try {
    if (d.sdp) {
      await p.pc.setRemoteDescription(d.sdp);
      if (d.sdp.type === "offer") {
        await p.pc.setLocalDescription(await p.pc.createAnswer());
        gsend(g, { t: "g-signal", to: from, data: { sdp: p.pc.localDescription.toJSON() } });
      }
      for (const c of p.pending.splice(0)) await gOnSignal(g, from, c);
    } else if (d.cand) {
      if (!p.pc.remoteDescription) { p.pending.push(d); return; }
      await p.pc.addIceCandidate(d.cand).catch(() => {});
    }
  } catch { gUseRelay(g, p, true); }
}
async function gStartP2P(g, p) {
  if (typeof RTCPeerConnection === "undefined") throw new Error("no webrtc");
  const pc = new RTCPeerConnection({ iceServers: await iceServers() });
  if (G !== g || !g.peers.has(p.mid)) { pc.close(); return; }
  p.pc = pc;
  pc.onicecandidate = (e) => { if (e.candidate) gsend(g, { t: "g-signal", to: p.mid, data: { cand: e.candidate.toJSON() } }); };
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" && !p.transport) gUseRelay(g, p, true); };
  const attach = (dc) => {
    dc.binaryType = "arraybuffer";
    dc.onopen = () => { if (p.transport) return; clearTimeout(p.timer); p.dc = dc; p.transport = "p2p"; gReady(g, p); };
    dc.onmessage = (e) => gOnCipher(g, p.mid, new Uint8Array(e.data));
  };
  if (p.initiator) {
    attach(pc.createDataChannel("g", { ordered: true }));
    await pc.setLocalDescription(await pc.createOffer());
    gsend(g, { t: "g-signal", to: p.mid, data: { sdp: pc.localDescription.toJSON() } });
  } else pc.ondatachannel = (e) => attach(e.channel);
  p.timer = setTimeout(() => { if (!p.transport) gUseRelay(g, p, true); }, 9000);
  for (const c of p.pending.splice(0)) await gOnSignal(g, p.mid, c);
}
function gUseRelay(g, p, tell = false) {
  if (p.transport) return;
  clearTimeout(p.timer);
  if (tell) gsend(g, { t: "g-signal", to: p.mid, data: { fallback: true } });
  try { p.pc?.close(); } catch {}
  p.pc = null; p.dc = null;
  p.transport = "relay";
  gReady(g, p);
}
function gReady(g, p) {
  gsys(p.transport === "p2p" ? tr("🔒 {0} connected · direct", p.name) : tr("🔒 {0} connected · relayed, still encrypted", p.name));
  gStatus();
}
function gPeerClose(p) {
  clearTimeout(p.timer);
  try { p.dc?.close(); } catch {}
  try { p.pc?.close(); } catch {}
  try { p.chat.close(); p.chat.free(); } catch {}
  p.transport = null;
}
function gOnCipher(g, from, bytes) {
  const p = g.peers.get(from);
  if (!p?.code || G !== g) return;
  let f;
  try { f = JSON.parse(p.chat.decrypt(bytes)); } catch { return; }
  if (f.t !== "msg" || typeof f.body !== "string" || checkText(f.body)) return;
  if (chatProblem(f.body)) return gsys(`A message from ${p.name} was hidden because it may be offensive.`);
  gMsg(f.body, "them", p.name);
}
function gSendText(text) {
  const g = G;
  if (!g) return false;
  const problem = checkText(text) || chatProblem(text);
  if (problem) { if (text.trim()) toast(problem); return false; }
  const live = [...g.peers.values()].filter((p) => p.transport);
  if (!live.length) { toast("Nobody else is connected yet"); return false; }
  const body = JSON.stringify({ t: "msg", body: text });
  for (const p of live) {
    let ct;
    try { ct = p.chat.encrypt(body); } catch { continue; }
    try {
      if (p.transport === "p2p" && p.dc?.readyState === "open") p.dc.send(ct);
      else gsend(g, { t: "g-relay", to: p.mid, data: b64.enc(ct) });
    } catch {}
  }
  gMsg(text, "me", g.name);
  return true;
}
function gAppend(li) {
  const log = $("[data-glog]");
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.append(li);
  if (stick) log.scrollTop = log.scrollHeight;
  // Reading something else: count it and show a dot on the Groups tab.
  if (G && current !== "group" && (li.classList.contains("them") || li.classList.contains("warn"))) {
    G.unseen = (G.unseen || 0) + 1;
    renderHomeDots();
    toast(li.classList.contains("warn") ? "Someone wants to join your group" : tr("New message in {0}", G.title || "your group"));
  }
}
function gsys(text) { const li = document.createElement("li"); li.className = "sys"; li.textContent = text; gAppend(li); }
function gMsg(text, who, name) {
  const li = document.createElement("li");
  li.className = "msg " + who;
  if (who === "them") { const n = document.createElement("span"); n.className = "from"; n.textContent = name; li.append(n); }
  const t = document.createElement("span"); t.textContent = text; li.append(t);
  gAppend(li);
  if (G) G.count++;
}
// Header and note: the group's name, who can find it and how people get in.
function gInfo(g) {
  if (G !== g) return;
  $("[data-group-title]").textContent = g.title || "Group chat";
  $("[data-action=group-settings]").hidden = !g.host;
  const vis = g.public ? "Public: anyone can find it by searching." : "Private: only people with the code can find it.";
  const how = { approve: "The host lets each person in.", password: "People need the group password.", auto: "Anyone who finds it can join straight away." }[g.join] || "";
  $("[data-group-note]").textContent = `${tr(vis)} ${tr(how)}`;
}
function gStatus() {
  const g = G;
  if (!g) return;
  const live = [...g.peers.values()].filter((p) => p.transport).length;
  $("[data-group-count]").textContent = !g.me ? "Connecting…" : `${live + 1} connected${g.host ? " · you're the host" : ""}`;
}
function leaveGroup() {
  const g = G;
  if (!g) return;
  g.ended = true;
  G = null;
  clearInterval(g.ping);
  gsend(g, { t: "g-leave" });
  for (const p of g.peers.values()) gPeerClose(p);
  g.peers.clear();
  setTimeout(() => { try { g.ws.close(1000); } catch {} }, 150);
}
{
  const form = $("[data-gcomposer]"), input = $("[data-ginput]");
  form.addEventListener("submit", (e) => { e.preventDefault(); const t = input.value.replace(/\s+$/, ""); if (t && gSendText(t)) input.value = ""; });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });
  $("[data-join-group]").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = e.currentTarget.code.value.toUpperCase().replace(/[^0-9A-Z]/g, "");
    if (!GROUP_RE.test(code)) return toast("Enter a group code like K7Q2M-9DXPA");
    e.currentTarget.code.value = "";
    openGroupSheet("join", { code });
  });
}

// Chat filter (App Store rule for user content): refuse slurs, threats and
// requests for money before they are sent, and hide them if they arrive.
const CHAT_BLOCK = ["nigger", "nigga", "faggot", "retard", "kys", "kill yourself", "rape", "cashapp", "venmo", "send money", "gift card", "bitcoin", "onlyfans"];
function chatProblem(text) {
  const t = " " + text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ") + " ";
  return CHAT_BLOCK.some((w) => t.includes(" " + w + " ")) ? "That message can't be sent. Please keep it kind, and never ask for money." : "";
}
