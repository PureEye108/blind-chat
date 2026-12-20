# Blind Chat — Plan

Confidential, text-only chat with strangers. Two modes:

- **Talk** — random chat with anyone, about anything.
- **Date** — random chat with people who match what you're looking for.

Users sign up with a **username and password only**. No email, no phone, no photos, no video, no files. Messages go **end-to-end encrypted, peer-to-peer**. The server only introduces two people to each other and then gets out of the way.

Everything runs on **Cloudflare's free plan**.

---

## 1. Legal and store rules (checked Dec 2026)

| Rule | What it means for us |
|---|---|
| **Apple App Store**, Guideline 1.2 (updated Feb 2026) now lists "random or anonymous chat" among apps that can be removed without notice. | No App Store app for now. iPhone users use the **web app** (open in Safari → Share → *Add to Home Screen*). The Tauri iOS build is ready for later, if Apple's position changes or the app is reshaped (e.g. verified, interest-based matching). |
| **Google Play**: from 26 Aug 2026, anonymous and random chat apps fall under the *Age-Restricted Content* and *Child Safety Standards* policies. Dating apps already had to use *Restrict Minor Access*. | Android app is allowed if we: block under-18s, use Play's *Restrict Minor Access*, publish a public **Child Safety (CSAE) standards page**, have in-app reporting, and name a contact person. |
| **Omegle** (random stranger chat) shut down in Nov 2023 after a lawsuit over child abuse on the platform. | The whole app is **18+**, not just Date mode. Safety features (report, block, ban) are core, not extras. |
| **UK Online Safety Act / Ofcom**: self-declared age is **not** "highly effective age assurance". Dating services must keep under-18s out. | Self-declared 18+ is fine for a private test. **Before opening to the UK public**, add a real age check (facial age estimation, digital ID, or the phone OS age signal APIs), or block UK sign-ups. |
| **Vietnam Decree 147/2024** (in force 25 Dec 2024): social networks must verify users by **Vietnamese phone number or ID number**; onshore operators need a licence or notification certificate. | Username-only sign-up conflicts with this. Launching publicly *in Vietnam* needs local legal advice first, and would mean phone verification for Vietnamese users. |
| **Australia**: under-16 social media minimum age (Dec 2025); eSafety has pushed random-chat apps (OmeTV) off the stores. | 18+ rule covers this; expect scrutiny. |
| **GDPR / general privacy** | We store almost nothing (see §3), which makes compliance much easier. Still need a privacy policy and terms. |

> This is a summary to plan the build, not legal advice. Talk to a lawyer before a public launch in any country.

**Decision:** 18+ only, everywhere. Start as a private test (invite the link to friends), then add proper age assurance before any public launch.

---

## 2. Architecture

```
 Phone / PC / TV browser                     Cloudflare (free plan)
┌──────────────────────┐   HTTPS + WSS   ┌────────────────────────────────┐
│ Blind Chat client    │ ──────────────▶ │ Worker (Rust → WASM)           │
│  • UI (HTML/CSS/JS)  │                 │  • /api/register, /api/login   │
│  • blind-core (Rust  │                 │  • /api/report                 │
│    → WASM): keys,    │                 │  • serves the web app          │
│    E2EE, safety code │                 │ D1 database: accounts, reports │
│  • WebRTC data chan. │                 │ Durable Object "Lobby" per mode│
└─────────┬────────────┘                 │  • matchmaking (+ coarse area) │
          │                              │  • passes WebRTC "signals"     │
          │  P2P, encrypted twice        │  • optional encrypted relay    │
          ▼  (DTLS + our own E2EE)       └────────────────────────────────┘
 ┌──────────────────────┐
 │ The other person     │   STUN: stun.cloudflare.com (free, unlimited)
 └──────────────────────┘
```

### How a chat happens

1. You log in (your password never leaves your device — see §3).
2. You pick **Talk** or **Date** and press *Find someone*. The app opens a WebSocket to the Lobby.
3. The Lobby pairs you with someone waiting (same area first if both shared location, then anyone).
4. Through the Lobby, the two apps swap **WebRTC signals** and **signed one-time public keys**.
5. A **direct peer-to-peer data channel** opens. The app closes the Lobby connection. **From here the server is out of the loop.**
6. Messages are encrypted with a key only the two devices know. When either person leaves, the keys are thrown away.

### Hide-my-IP option

A direct P2P connection lets each phone see the other's IP address (which can reveal a rough location). That's a real risk with strangers. So Settings has **"Hide my IP address"**: messages are then passed through the Lobby instead — still end-to-end encrypted, the server only sees unreadable bytes. It's also the automatic fallback when P2P can't connect (strict networks).

Later upgrade: Cloudflare **TURN** relay (first 1,000 GB/month free) gives the same IP hiding while staying WebRTC. Needs a TURN key on the account.

### Platforms

| Platform | How | Status |
|---|---|---|
| Any browser (Windows, Mac, Linux, Android, iPhone, LG webOS TV) | Web app served by the Worker; installable (PWA) | **Built now** |
| Windows / macOS / Linux desktop | **Tauri 2** (Rust shell around the same web app) | Config ready, build on your PC |
| Android | Tauri 2 Android build → Google Play (with Restrict Minor Access) | Config ready, needs Android SDK on your PC |
| iPhone / iPad | Web app now; Tauri iOS build kept ready | App Store blocked by Guideline 1.2 |
| LG webOS TV | Open the web address in the TV browser, or package as a webOS web app | Works via browser |

### Why this stack

- **Rust everywhere it counts**: the server (Cloudflare `workers-rs`), and all crypto + protocol (`blind-core`, compiled to WASM for the browser and native for Tauri).
- **UI in HTML/CSS/JS**: every platform's app shell (Tauri, browsers, webOS) renders web UI, so one UI runs everywhere. It can be moved to a Rust UI framework (Leptos) later without touching the crypto.
- **Cloudflare free plan**: Workers (100k requests/day), Durable Objects with WebSocket hibernation (no cost while idle), D1 (5 GB), STUN free. Enough for a small group; upgrade is $5/month when it grows.

---

## 3. Security design

| Threat | Protection |
|---|---|
| Server reads messages | Messages never pass through the server in P2P mode. In relay mode they're end-to-end encrypted (X25519 + ChaCha20-Poly1305); the server only forwards ciphertext. |
| Server/database leak exposes passwords | **Password never sent.** The app stretches it with **Argon2id** on your device and turns it into a signing key. The server stores only the *public* key and checks a signature on each login. |
| Someone in the middle swaps keys | Each chat shows a **safety code** (same 6 words on both screens). If they match, nobody is in the middle. |
| Old chats get stolen later | New keys for every chat, deleted when it ends (**forward secrecy**). Nothing is saved on the device by default. |
| Sending photos / files / links to trick people | Protocol carries **text only**, max 1,000 characters. Paste and drop of files are blocked. Links are not clickable. |
| Exact location leaks | Location is optional and turned into a **coarse area (~150 km square)** on the device before it's sent. It's used only for matching, kept in memory while searching, and never shown to the other person. |
| Abuse, harassment, scams | Report button, block, end chat instantly. Reports carry a server-sealed "match ticket" so we can act on the right account without storing who talked to whom. Banned accounts can't log in. |
| Screenshots | Android build sets FLAG_SECURE (blocks screenshots). Web/iOS can't block them — the app says so. |
| Bot sign-ups | Rate limits; add Cloudflare **Turnstile** (free) before public launch. |

### What the server stores

- `users`: username, public login key, created date, adult-confirmed flag, banned flag. **No** password, email, phone, birth date, photo, IP or messages.
- `reports`: reason, reported username, time.
- In memory only (Lobby): who is waiting right now, their mode and coarse area.

No recovery: if you forget your password, the account can't be recovered. That's the price of not keeping email or phone.

---

## 4. Build phases

| Phase | What | Status |
|---|---|---|
| 0 | Plan, legal check, UI design | ✅ |
| 1 | `blind-core` Rust crate: login keys, E2EE, safety code, tests | ✅ this session |
| 2 | Rust Worker: accounts, login, Lobby matching + signaling + relay, reports | ✅ this session |
| 3 | Web app: Talk + Date, P2P chat, hide-IP relay, report/block | ✅ this session |
| 4 | Deploy on Cloudflare free plan, test two users | ✅ this session |
| 5 | Tauri shells for desktop + Android (build on your PC) | config ready |
| 6 | Before public launch: Turnstile, real age check, CSAE page, terms + privacy policy, admin page for reports | todo |
| 7 | Date extras: "Keep in touch" (both agree → can find each other again), interests, TURN relay | todo |
| 8 | Store releases: Google Play (Restrict Minor Access), Microsoft Store, Linux packages | todo |
