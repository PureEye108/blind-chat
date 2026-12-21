# Security

How Blind Chat protects people, what was checked, and what is still a known limit.
Last review: 20 December 2026.

## What protects a chat

| Layer | What it does |
|---|---|
| One-time keys (X25519) | Each chat makes fresh keys on both devices. They are wiped when the chat ends, so old chats can't be decrypted later. |
| ChaCha20-Poly1305 | Every message is encrypted and tamper-proof. Counters stop replays and re-ordering. |
| Padding | Every encrypted frame is padded to a multiple of 256 bytes, so message length and "typing" signals look alike on the network. |
| 24-digit safety code | Both people see the same code if nobody is in the middle. 24 digits makes it impractical for a server in the middle to search for look-alike keys while the chat is being set up. |
| Security keys (identity) | Each account has an Ed25519 identity key made from the password on the device (separate from the login key). Inside the encrypted chat each side signs a value only that chat's two ends can compute. The app remembers a fingerprint per Chat ID and shows a blocking warning if it ever changes. |
| Photos, videos and files | Sent in 32 KB pieces inside the same encrypted channel as messages, device to device. Never uploaded or stored on the server. The receiver must accept each file; photos and videos stay blurred until tapped; what a file is gets decided from its first bytes, not from what the sender claims; files that can run programs get a warning. Very large files on computers are written straight to disk. |
| Relay option | With "Hide my IP" on, sealed messages go through the server relay, which can't read them. |

## What protects an account

- The password never leaves the device. Argon2id (32 MiB, 3 passes) turns it into the login key; the server stores only a public key.
- Login is a signature over a server challenge. Each challenge works once and for two minutes.
- Password guessing is throttled per account and per network address.
- Session tokens last 12 hours and are checked against the account on every request: deleting the account, a ban, or "Log out on every device" cancels them at once.
- The saved-contacts backup is encrypted on the device with a key the server never sees.

## What protects the service

- Limits on sign-ups, logins, likes, passes, Discover, profile edits, reports, calls and connections. Counters are keyed hashes: no IP address or username is stored in them.
- Reports only count toward an automatic ban when the reporter's own account is at least a day old.
- Chat sockets are refused from other websites. Requests over 64 KB are refused.
- All database queries use bound parameters. Text from other people is always shown as plain text, never as HTML.
- Strict page policy (CSP `default-src 'none'`, no inline scripts, no framing), HSTS, no referrers, no third-party scripts, fonts, analytics or trackers.

## Tests

- `cargo test` : cryptography and server unit tests.
- `python3 tests/e2e.py <url>` : two real browsers go through the whole app.
- `python3 tests/attack.py <url>` : things that must fail (replayed login, forged token, cancelled session, foreign-site socket, oversized request, injection text, password guessing).
- `cargo audit` : known vulnerabilities in dependencies.

## Known limits (honest list)

1. **First contact is trust-on-first-use.** The first time two people chat, only the safety code can rule out someone in the middle. From the second chat on, the security key check does it automatically.
2. **The web app trusts the server that delivers it.** Like every web app, a compromised server could serve changed code. The desktop and Android builds reduce this; signed releases would reduce it further.
3. **Keys on the device.** The session token, vault key and identity key are kept in the browser's storage until log-out. Someone with the unlocked device and browser has them. Log out on shared devices.
4. **Any password is accepted** (owner's choice). A short password can be guessed by someone who steals the database of public keys, despite Argon2id. The sign-up form shows a strength hint.
5. **Reports pause, people decide.** A single child-safety or under-age report, or reports from 3 established accounts within a week, pauses the reported account at once. Nobody is banned for good by reports alone: the owner reviews (see below).
6. **Screenshots can't be blocked** on every device, and anything a person accepts and saves is theirs to keep.
8. **Files can't be scanned.** Because files are end-to-end encrypted, nobody, including us, can check them for illegal material. Protection relies on consent before receiving, blur until tapped, reporting, and the pause-on-report rule. With "Hide my IP" on, files pass through the relay (still encrypted) and are limited to 50 MB per file and about 128 MB of relay traffic per chat; direct connections have no size limit.
7. `cargo audit` reports RUSTSEC-2026-0620 in curve25519-dalek 4.1.3. It affects only the AVX-512 backend, which is not compiled for WebAssembly, where all of this code runs. Move to the 5.x line when the dalek 3.x crates are adopted.

## Reviewing a paused account

In the Cloudflare dashboard, open Storage & Databases → D1 → the app's database → Console, then:

```sql
-- Who is paused, and why
SELECT u.username, r.reason, r.note, datetime(r.created_at, 'unixepoch') AS reported
FROM users u JOIN reports r ON r.reported = u.username
WHERE u.banned = 2 ORDER BY r.created_at DESC;

-- Lift the pause (the report was wrong)
UPDATE users SET banned = 0 WHERE username = 'name';

-- Confirm a permanent ban
UPDATE users SET banned = 1 WHERE username = 'name';
```

Paused people see a message asking them to email hung108phung@gmail.com with their username.

## Reporting a problem

Email hung108phung@gmail.com with "security" in the subject. Please don't post details publicly first.
