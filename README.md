# Blind Chat

Confidential, text-only chat — **Talk** (a random stranger), **Date** (matched by who you are and who you want to meet) and **Private line** (reach a specific person by their shareable Chat ID, e.g. `K7Q2-9DXM`; they must accept). Username + password only. End-to-end encrypted, peer-to-peer. Runs on Cloudflare's free plan.

**Live test version:** https://blind-chat.pureeye.workers.dev

See **PLAN.md** for the legal check, architecture, security design and the roadmap.

## Folder map

| Folder | What's inside | Language |
|---|---|---|
| `crates/blind-core` | All cryptography and message rules: password → login key (Argon2id + Ed25519), per-chat encryption (X25519 + HKDF + ChaCha20-Poly1305), safety code, text-only rules, coarse location | Rust (native + WebAssembly) |
| `server` | Cloudflare Worker: sign-up, login, reports, blocks; `Lobby` Durable Object that matches people and passes WebRTC signals; D1 database schema | Rust (workers-rs) |
| `web` | The app people use (all screens). Calls `blind-core` compiled to WASM | HTML / CSS / JS |
| `apps/tauri` | Desktop + mobile app shell (Windows, macOS, Linux, Android, iOS) around `web/dist` | Rust (Tauri 2) |
| `tests/e2e.py` | Browser test: two/three people sign up, match, chat P2P and via relay, report, date mode | Python + Playwright |
| `docs/` | Drafts for store/legal requirements | Markdown |

## Run the tests

```sh
cargo test -p blind-core -p blind-chat-server     # crypto + server unit tests
python3 tests/e2e.py http://127.0.0.1:8787        # full browser test against a local server
```

## Run locally

Needs: Rust (with `rustup target add wasm32-unknown-unknown`), `cargo install worker-build wasm-pack`, Node.js.

```sh
./web/build.sh                                    # builds web/dist (and the WASM crypto)
cd server
echo 'SERVER_SECRET="any-long-random-string"' > .dev.vars
npx wrangler d1 migrations apply blind-chat --local
npx wrangler dev                                  # http://127.0.0.1:8787
```

## Deploy (Cloudflare free plan)

```sh
./web/build.sh
cd server
npx wrangler login
npx wrangler d1 create blind-chat                 # put the id in wrangler.toml (already done for the live one)
npx wrangler d1 migrations apply blind-chat --remote
openssl rand -hex 32 | npx wrangler secret put SERVER_SECRET   # once; changing it logs everyone out
npx wrangler deploy
```

What it costs on the free plan: Workers 100k requests/day, Durable Objects (hibernating WebSockets, no cost while idle), D1 5 GB, STUN free. A direct P2P chat costs the server only the handful of requests needed to introduce two people. Relay mode costs one request per message.

### Optional: Cloudflare TURN (hide IPs while staying peer-to-peer)
First 1,000 GB/month free. Create a TURN key in the dashboard (Realtime → TURN), then:
```sh
# wrangler.toml → [vars] TURN_KEY_ID = "<key id>"
npx wrangler secret put TURN_KEY_TOKEN
npx wrangler deploy
```

## Desktop and phone apps (Tauri 2)

On your PC, after `./web/build.sh`:
```sh
cargo install tauri-cli --version "^2"
cd apps/tauri
cargo tauri dev                 # try it on the desktop
cargo tauri build               # Windows .msi/.exe, macOS .dmg, Linux .deb/.AppImage
cargo tauri android init && cargo tauri android build   # needs Android Studio + SDK + NDK
cargo tauri ios init && cargo tauri ios build           # needs a Mac with Xcode
```
Android: after `android init`, add `window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)` in `MainActivity.onCreate` to block screenshots, and turn on **Restrict Minor Access** in Play Console.
iPhone: Apple's Guideline 1.2 currently rejects random/anonymous chat apps — use the web app (Safari → Share → Add to Home Screen).
LG webOS TV: open the web address in the TV's browser.

## Find by Chat ID — how it stays private

- Each account gets a random Chat ID (8 characters, no look-alike letters). It is separate from the username, which nobody else ever sees.
- While the app is open on Home, it listens for requests (a sleeping WebSocket: free while idle). Requests show as a card with Accept / Decline and a 30-second timer.
- Wrong ID, offline, requests turned off, or blocked all give the caller the same answer ("Not available"), so nobody can probe who exists or who blocked them.
- 10 requests per 10 minutes per person. Change your ID at any time to cut everyone off; turn requests off in Settings.

## Moderation (until there's an admin page)

Reports are in the D1 database. In the Cloudflare dashboard → D1 → blind-chat → Console:
```sql
SELECT reported, reason, note, datetime(created_at,'unixepoch') FROM reports WHERE reviewed = 0 ORDER BY created_at DESC;
UPDATE users SET banned = 1 WHERE username = 'someone';     -- ban
UPDATE users SET banned = 0 WHERE username = 'someone';     -- unban
UPDATE reports SET reviewed = 1 WHERE reported = 'someone';
```
Automatic bans: any "may be under 18" report, or 3 different people reporting the same account within 7 days.
