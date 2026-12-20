<p align="center">
  <img src="store/play/feature-graphic.png" alt="Blind Chat: talk to a stranger, then it disappears" width="720">
</p>

<h3 align="center">Talk to a stranger. Say how you really feel. Then it disappears.</h3>

<p align="center">
  <a href="https://blindchat.org"><b>Open Blind Chat</b></a> ·
  <a href="https://github.com/PureEye108/blind-chat/releases/latest">Download for Windows, Mac &amp; Linux</a> ·
  <a href="https://blindchat.org/privacy">Privacy</a> ·
  <a href="https://blindchat.org/child-safety">Child safety</a>
</p>

---

Some things are easier to say to someone who doesn't know you. **Blind Chat** is a free, text-only chat
for adults where you can talk honestly with a stranger and let it go. No phone number, no email,
no photos, and nothing kept.

<p align="center">
  <img src="store/play/screenshot-1.png" width="200" alt="Welcome screen">
  <img src="store/play/screenshot-2.png" width="200" alt="A private conversation">
  <img src="store/play/screenshot-3.png" width="200" alt="Home: Talk, Date and Private line">
  <img src="store/play/screenshot-4.png" width="200" alt="Build your own avatar">
</p>

## Private by design

| | |
|---|---|
| 🔑 **No phone, no email** | Sign up with just a nickname and a password. Your password never leaves your device. |
| 🔒 **End-to-end encrypted** | Every message is locked on your device with keys made for that one chat. Not even we can read it. |
| 🕊️ **Nothing is kept** | Messages are never stored on any server. When the chat ends, it's gone. |
| 🖼️ **Words only** | No photos, no videos, no files, no faces. Nothing to leak. |
| 🙈 **Hide your IP** | Keep your internet address hidden from the person you're talking to. |
| 🎭 **A new name every time** | A random name for each chat, plus a drawn avatar you can design yourself. |

## Three ways to talk

- **Talk:** meet a random stranger and talk about anything. See who's waiting and which languages they speak.
- **Date:** words first, faces never. Matched by who you are and who you'd like to meet.
- **Private line:** share a Chat ID with people you choose, and change it any time to cut everyone off.

Click with someone? Tap **Keep in touch**: if you *both* agree, you're saved in each other's contacts,
in a list only you can read.

## Safe and respectful

Blind Chat is for adults only (18+). Anyone can be reported or blocked in one tap, and reports of anyone
under 18 close the account at once. Read the [rules](https://blindchat.org/terms),
[privacy policy](https://blindchat.org/privacy) and [child safety standards](https://blindchat.org/child-safety).

## Get it

| Device | How |
|---|---|
| Any phone, tablet or computer | Open **[blindchat.org](https://blindchat.org)** and add it to your home screen |
| Windows | `.msi` or `-setup.exe` from [Releases](https://github.com/PureEye108/blind-chat/releases/latest) |
| Mac (Apple Silicon or Intel) | `.dmg` from [Releases](https://github.com/PureEye108/blind-chat/releases/latest) |
| Linux | `.AppImage`, `.deb` or `.rpm` from [Releases](https://github.com/PureEye108/blind-chat/releases/latest) |
| Android | Google Play (coming soon) |
| LG TV (webOS) | LG Content Store (coming soon) |

The desktop apps aren't signed yet, so the first time you open one:
on **Windows**, click *More info → Run anyway*; on **Mac**, right-click the app and choose *Open*.

## How it works

- The encryption is written in **Rust** and runs in your browser or app as WebAssembly: X25519 key exchange,
  ChaCha20-Poly1305 encryption, and a 12-digit safety code you can compare to be sure no one is in the middle.
- Messages travel **directly between devices** (WebRTC) when possible. Otherwise a relay passes on sealed
  messages it cannot open.
- Accounts use Argon2id and Ed25519, so the server checks your login without ever seeing your password.
- It runs on **Cloudflare's free plan**: a Rust Worker, a Durable Object that introduces people, and a tiny
  database that stores no messages.

Developers: see **[docs/DEVELOPERS.md](docs/DEVELOPERS.md)** to build, test and deploy, and
[PLAN.md](PLAN.md) for the design.

## Contact

Questions, ideas, bugs or a safety report: **hung108phung@gmail.com**

**Need secure, private software for your team or company?** I build custom team chat, internal tools,
websites and web & mobile apps. [Email me about a project](mailto:hung108phung@gmail.com?subject=Custom%20software%20request).
