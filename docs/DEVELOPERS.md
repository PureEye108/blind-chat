# Blind Chat for developers

Live: https://blindchat.org · Design, legal check and roadmap: [PLAN.md](../PLAN.md)

## Folder map

| Folder | What's inside | Language |
|---|---|---|
| `crates/blind-core` | All cryptography and message rules: password → login key (Argon2id + Ed25519), per-chat encryption (X25519 + HKDF + ChaCha20-Poly1305), safety code, text-only rules, coarse location, encrypted contacts vault | Rust (native + WebAssembly) |
| `server` | Cloudflare Worker: sign-up, login, reports, blocks, vault; `Lobby` Durable Object that matches people and passes WebRTC signals; D1 database schema | Rust (workers-rs) |
| `web` | The app people use (all screens, avatars, policy pages). Calls `blind-core` compiled to WASM | HTML / CSS / JS |
| `apps/tauri` | Desktop app (Windows, macOS, Linux) around `web/dist`. Built by `.github/workflows/desktop.yml` | Rust (Tauri 2) |
| `apps/android` | Android app (Trusted Web Activity opening blindchat.org); see its README and the Play publishing kit | Gradle |
| `apps/webos` | LG TV app (.ipk) opening blindchat.org | webOS |
| `store` | Play Store screenshots, feature graphic and the scripts that make them | Python |
| `tests/e2e.py` | Browser test: people sign up, match, chat P2P and via relay, report, date mode, private line, contacts, avatars | Python + Playwright |

## Run the tests

```sh
cargo test -p blind-core -p blind-chat-server     # crypto + server unit tests
python3 tests/e2e.py http://127.0.0.1:8787        # full browser test against a local server
```

## Run locally

Needs: Rust (with `rustup target add wasm32-unknown-unknown`), `cargo install worker-build wasm-pack`, Node.js.

```sh
bash web/build.sh                                 # builds web/dist (and the WASM crypto)
cd server
echo 'SERVER_SECRET="any-long-random-string"' > .dev.vars
npx wrangler d1 migrations apply blind-chat --local
npx wrangler dev                                  # http://127.0.0.1:8787
```

## Deploy (Cloudflare free plan)

```sh
bash web/build.sh
cd server
npx wrangler login
npx wrangler d1 migrations apply blind-chat --remote
openssl rand -hex 32 | npx wrangler secret put SERVER_SECRET   # once; changing it logs everyone out
npx wrangler deploy
```

Free plan: Workers 100k requests/day, Durable Objects (hibernating WebSockets, no cost while idle), D1 5 GB, STUN free.
A direct P2P chat costs only the few requests needed to introduce two people; relay mode costs one request per message.

Optional Cloudflare TURN (hide IPs while staying peer-to-peer; first 1,000 GB/month free): set `TURN_KEY_ID` in
`wrangler.toml` and `npx wrangler secret put TURN_KEY_TOKEN`.

## Desktop apps

Pushing changes to `web/`, `crates/` or `apps/tauri/` builds Windows, macOS and Linux apps on GitHub Actions and
publishes them on the Releases page. Raise `version` in `apps/tauri/src-tauri/tauri.conf.json` for a new release.
To build on your own computer: `bash web/build.sh`, then `cd apps/tauri && npx @tauri-apps/cli build`.

## Find by Chat ID: how it stays private

- Each account gets a random Chat ID (8 characters, no look-alike letters), separate from the username, which nobody else sees.
- Wrong ID, offline, requests turned off, or blocked all give the caller the same answer ("Not available"), so nobody can probe who exists.
- 10 requests per 10 minutes per person. Change your ID at any time; turn requests off in Settings.

## Moderation

Reports are in the D1 database (Cloudflare dashboard → D1 → blind-chat → Console):

```sql
SELECT reported, reason, note, datetime(created_at,'unixepoch') FROM reports WHERE reviewed = 0 ORDER BY created_at DESC;
UPDATE users SET banned = 1 WHERE username = 'someone';     -- ban
UPDATE reports SET reviewed = 1 WHERE reported = 'someone';
```

Automatic bans: any "may be under 18" or "child safety" report, or 3 different people reporting the same account within 7 days.
