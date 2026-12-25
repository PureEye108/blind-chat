"""Builds the static info pages of blindchat.org (about, how it works, safety,
compare, pricing, FAQ, teams, developers, 404) from one template.
Run:  python3 tools/make_pages.py   (writes web/*.html)"""
import pathlib, html

WEB = pathlib.Path(__file__).resolve().parent.parent / "web"
SITE = "https://blindchat.org"
UPDATED = "24 December 2026"
EMAIL = "hung108phung@gmail.com"
REPO = "https://github.com/PureEye108/blind-chat"

NAV = [("/how-it-works", "How it works"), ("/safety", "Safety"), ("/compare", "Compare"),
       ("/pricing", "Pricing"), ("/faq", "FAQ"), ("/about", "About")]
FOOT = [("/", "Open Blind Chat"), ("/how-it-works", "How it works"), ("/safety", "Safety"),
        ("/compare", "Compare"), ("/pricing", "Pricing"), ("/faq", "FAQ"), ("/about", "About"),
        ("/teams", "For teams"), ("/developers", "Developers"), ("/terms", "Terms"),
        ("/privacy", "Privacy"), ("/child-safety", "Child safety"), ("/delete-account", "Delete account")]


def page(slug, title, desc, body, h1=None, noindex=False):
    nav = "".join(f'<a href="{u}"{" aria-current=page" if u == "/" + slug else ""}>{t}</a>' for u, t in NAV)
    foot = "".join(f'<a href="{u}">{t}</a>' for u, t in FOOT)
    url = SITE + ("/" + slug if slug else "/")
    robots = '<meta name="robots" content="noindex">' if noindex else ""
    t = html.escape(title); d = html.escape(desc)
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{t} · Blind Chat</title><meta name="description" content="{d}">{robots}
<link rel="canonical" href="{url}"><meta property="og:type" content="website"><meta property="og:site_name" content="Blind Chat">
<meta property="og:title" content="{t} · Blind Chat"><meta property="og:description" content="{d}"><meta property="og:url" content="{url}">
<meta property="og:image" content="{SITE}/og.png"><meta name="twitter:card" content="summary_large_image">
<link rel="stylesheet" href="/pages.css"><link rel="icon" href="/icon.svg"></head>
<body><header class="site"><a class="top" href="/"><img src="/icon-192.png" alt="">Blind Chat</a><nav class="menu">{nav}</nav></header>
<main>
<h1>{html.escape(h1 or title)}</h1><p class="muted">Last updated {UPDATED}</p>
{body}
<p class="cta"><a class="btn" href="/">Open Blind Chat</a> <span class="muted">Free · no phone or email · adults 18+</span></p>
<nav class="links">{foot}</nav>
</main></body></html>
"""


PAGES = {}

PAGES["about"] = ("About", "Who makes Blind Chat, why it exists, and how to get in touch.", f"""
<p class="lead">Some things are easier to say to a stranger. Blind Chat lets you say them without giving away your phone number, your face or your data.</p>
<h2>What it is</h2>
<p>Blind Chat is a free chat app for adults. You can talk with a random stranger, chat privately with someone who has your Chat ID, or join a small group of up to 8 people. Every chat is end-to-end encrypted, and nothing you say is saved on our servers.</p>
<h2>Who makes it</h2>
<p>Blind Chat started as a cybersecurity project by a second-year IT student, built with what they had learned so far plus some help from AI coding tools. The goal was to put real cryptography (Rust compiled to WebAssembly, end-to-end encryption, device-to-device connections) into a tool people can actually use. It is not run by an advertising or data company, and it shows no ads. It runs on Cloudflare's network.</p>
<p>Honest feedback and tips on how to make it better are very welcome.</p>
<h2>Why</h2>
<p>Most apps ask for a phone number, keep your messages for years and know who your friends are. Blind Chat asks for a nickname and a password, keeps no messages, and forgets each chat when it ends.</p>
<h2>Open code</h2>
<p>The full source code is public on <a href="{REPO}">GitHub</a>, so anyone can read it and check that it does what these pages say. See <a href="/how-it-works">How it works</a> for the details.</p>
<h2>Contact</h2>
<ul><li>Questions, ideas and bugs: <a href="mailto:{EMAIL}">{EMAIL}</a></li>
<li>Safety reports: <a href="mailto:{EMAIL}?subject=Safety">{EMAIL}</a> with "Safety" in the subject</li>
<li>Security problems: <a href="mailto:{EMAIL}?subject=Security">{EMAIL}</a> with "Security" in the subject. Please tell us before posting details publicly.</li>
<li>Custom software for your team or company: see <a href="/teams">For teams</a>.</li></ul>
""")

PAGES["how-it-works"] = ("How it works", "How Blind Chat keeps your messages private: keys made on your device, end-to-end encryption, nothing stored, and the honest limits.", f"""
<p class="lead">Your messages are locked on your device with a key only you and the other person have. Our server never gets the key, so it can't read them, and it doesn't save them.</p>
<h2>In plain words</h2>
<ol class="steps">
<li><b>You sign up with a nickname and a password.</b> Your password never leaves your device. It's turned into a key on your device, and the server only keeps a public key that can check your login but can't reveal your password.</li>
<li><b>Each chat gets brand-new keys.</b> When a chat starts, both devices make one-time keys and agree on a shared secret that never travels over the internet.</li>
<li><b>Every message is locked before it leaves.</b> Only the other person's device can unlock it. If anyone changes a message on the way, it's rejected.</li>
<li><b>Messages go straight to the other person</b> when the network allows. Otherwise, or if you turn on "Hide my IP", they pass through our relay still locked.</li>
<li><b>When the chat ends, the keys are wiped.</b> Nothing is saved on our side. On your device, chats stay readable until you close them or log out.</li>
</ol>
<h2>Check who you're talking to</h2>
<p>Every chat shows a 24-digit safety code. If both of you see the same code, nobody is secretly in the middle. The app also remembers each private contact's security key and warns you if it ever changes.</p>
<h2>Groups</h2>
<p>Groups have up to 8 people. Everyone connects to everyone else, and every pair has its own encryption keys. Our server only sees a random member number for each person.</p>
<h2>Offline messages</h2>
<p>Off unless you turn them on. A message to you is locked on the sender's device with your public key, kept by our server for at most the number of days you chose (1–15), and deleted as soon as your device fetches it.</p>
<h2>Technical details</h2>
<table><tr><th>Part</th><th>What is used</th></tr>
<tr><td>Password to key</td><td>Argon2id (32 MiB, 3 passes), on the device</td></tr>
<tr><td>Login</td><td>Signature over a one-time server challenge</td></tr>
<tr><td>Key agreement</td><td>X25519 one-time keys per chat, HKDF-SHA256</td></tr>
<tr><td>Message encryption</td><td>ChaCha20-Poly1305, with counters against replay; frames padded to 256 bytes</td></tr>
<tr><td>Identity check</td><td>Ed25519 security key per account; 24-digit safety code</td></tr>
<tr><td>Transport</td><td>WebRTC device to device, or a relay that only passes sealed messages</td></tr>
<tr><td>Code</td><td>Rust compiled to WebAssembly; source on <a href="{REPO}">GitHub</a></td></tr></table>
<h2>What the server can still see</h2>
<p>Like any internet service, our provider Cloudflare sees your internet address to deliver the site. Our server knows your username, when you're connected, and which accounts are in a chat while it's being set up. It never sees message text, photos or files. Details are in the <a href="/privacy">privacy policy</a>.</p>
<h2>Honest limits</h2>
<ul><li><b>No independent audit yet.</b> The design and code have been tested by us, including automated attack tests, but no outside security firm has reviewed them. We'll publish the report here if that happens.</li>
<li>The other person can always take a screenshot. Share feelings, not your name, address or bank details.</li>
<li>The first time you chat with someone, only the safety code can prove nobody is in the middle.</li>
<li>Like every web app, the website trusts the server that delivers its code. The desktop and Android apps reduce this.</li>
<li>Anyone with your unlocked device can read the chats still open on it. Log out on shared devices.</li></ul>
<p>Found a problem? Email <a href="mailto:{EMAIL}?subject=Security">{EMAIL}</a> with "Security" in the subject.</p>
""")

PAGES["safety"] = ("Safety", "How Blind Chat keeps stranger chat safer: adults only, consent before any file, report and block, and how reports are handled.", f"""
<p class="lead">Talking to strangers can be good for you, and it can go wrong. Here is what Blind Chat does about it, and what you can do.</p>
<h2>Built in</h2>
<ul><li><b>Adults only.</b> Everyone confirms they are 18 or older and accepts the rules before chatting.</li>
<li><b>Nothing arrives without your OK.</b> Photos, videos and files must be accepted one by one, and pictures stay blurred until you tap them.</li>
<li><b>Report and block in one tap.</b> The ⚑ button ends the chat, blocks the person and sends a report.</li>
<li><b>Random names.</b> You get a new random name in every stranger chat. Your username stays private unless you choose Who's online.</li>
<li><b>You decide who can reach you.</b> Who's online and offline messages are off until you turn them on. You can change your Chat ID at any time to cut everyone off.</li></ul>
<h2>How reports are handled</h2>
<ul><li>A single report about a minor or about child safety pauses the reported account at once until a person reviews it.</li>
<li>Reports from 3 established accounts within a week also pause an account.</li>
<li>Paused accounts are reviewed by a person. Nobody is banned for good by reports alone.</li>
<li>Where the law requires it, child sexual abuse material is reported to the authorities. See our <a href="/child-safety">child safety standards</a>.</li></ul>
<h2>What we can't do</h2>
<p>Because chats are end-to-end encrypted, we can't read messages or scan files. That protects you, and it means reports from people in the chat matter.</p>
<h2>Stay safe</h2>
<ul><li>Don't share your real name, address, school, workplace or bank details.</li>
<li>Check the 24-digit safety code if you're sharing anything personal.</li>
<li>Leave any chat that makes you uncomfortable. You owe a stranger nothing.</li>
<li>Never send money to someone you met in a chat.</li></ul>
<h2>Need help now?</h2>
<p>If you or someone else is in danger, call your local emergency number. If you're struggling, talk to someone you trust or a local support line.</p>
<p>Safety reports by email: <a href="mailto:{EMAIL}?subject=Safety">{EMAIL}</a> with "Safety" in the subject.</p>
""")

PAGES["compare"] = ("Compare", "How Blind Chat differs from Signal, Telegram and Omegle-style random chat sites on phone numbers, encryption and what is kept.", f"""
<p class="lead">Blind Chat is not trying to replace your everyday messenger. It's for talking to people you don't know, or don't want to give your number to, without leaving a trail.</p>
<table class="cmp"><tr><th></th><th>Blind Chat</th><th>Signal</th><th>Telegram</th></tr>
<tr><td>Phone number to sign up</td><td>No. Nickname and password only.</td><td>Yes. A paid option without a number was in beta testing on Android in late 2026.</td><td>Yes (or a number bought on its Fragment platform).</td></tr>
<tr><td>End-to-end encrypted by default</td><td>Yes, every chat and group</td><td>Yes</td><td>Only "secret chats", which you start on purpose</td></tr>
<tr><td>Group chats end-to-end encrypted</td><td>Yes (up to 8 people)</td><td>Yes</td><td>No. Groups are not end-to-end encrypted.</td></tr>
<tr><td>Where messages live</td><td>Nowhere after the chat ends</td><td>On your devices</td><td>Regular chats are stored in Telegram's cloud; secret chats stay on one device</td></tr>
<tr><td>Chat with a random stranger</td><td>Yes</td><td>No</td><td>No</td></tr>
<tr><td>Price</td><td>Free, no ads</td><td>Free, donation-funded</td><td>Free, with a paid Premium tier</td></tr></table>
<p class="muted">Facts about other apps were checked in December 2026 from their own help pages and news reports, and can change. Tell us if something is out of date.</p>
<h2>Compared with Omegle-style random chat</h2>
<p>Omegle, the best-known "talk to strangers" site, shut down on 8 November 2023 after 14 years, with its founder citing misuse and the cost of fighting it. Many sites now copy the idea. Before you use any of them, ask:</p>
<ul><li>Do I need to give a phone number, email or social account?</li>
<li>Are chats end-to-end encrypted, or can the site read them?</li>
<li>Are chats or video recorded or kept? For how long?</li>
<li>Can someone send me pictures without asking?</li>
<li>Is there a way to report and block, and is it adults only?</li></ul>
<p>Blind Chat's answers: no phone or email; yes, end-to-end encrypted; nothing kept; every file needs your OK and pictures stay blurred; report and block in one tap; adults only. Blind Chat is text and files only, with no video chat with strangers.</p>
<h2>When to use something else</h2>
<p>For your family and close friends, a full messenger like Signal is a better home: it keeps your history and works with calls. Use Blind Chat when you want to talk without being known.</p>
""", "How Blind Chat compares")

PAGES["pricing"] = ("Pricing", "Blind Chat is free: every feature, no ads, no paid tier, and no selling of data. Custom private software is available for teams.", f"""
<p class="lead">Blind Chat is free. Every feature, for everyone. There is no paid tier, no ads, and no selling of data.</p>
<table class="cmp"><tr><th>Plan</th><th>Price</th><th>What you get</th></tr>
<tr><td><b>Blind Chat</b></td><td><b>Free</b></td><td>Stranger chat, Who's online, private line by Chat ID, groups up to 8, photos and files, offline messages (1–15 days, up to 100 a day), 47 languages, apps for Android, Windows, Mac, Linux and LG TV</td></tr>
<tr><td><b>Custom software</b></td><td>Quote</td><td>A private chat or tool built for your team or company. See <a href="/teams">For teams</a>.</td></tr></table>
<h2>How is it free?</h2>
<p>Blind Chat stores almost nothing, so it costs very little to run. It runs on Cloudflare's network and is paid for by its developer. If that ever changes, the core chat will stay free and we will say so here first.</p>
<h2>What we will never do</h2>
<ul><li>Show ads or use trackers</li><li>Sell or share your data</li><li>Charge for safety features like report, block or the safety code</li></ul>
""")

PAGES["faq"] = ("FAQ", "Answers to common questions about Blind Chat: privacy, accounts, safety, groups, files and apps.", f"""
<h2>Is it really free?</h2><p>Yes. No ads, no paid tier. See <a href="/pricing">Pricing</a>.</p>
<h2>Can I use it without an account?</h2><p>Yes. Choose <b>Chat as a guest</b>, pick a name or take a random one, and confirm you're 18 or over. You can talk to strangers, use Who's online and join groups. Your guest name and chats disappear when you close Blind Chat. Saved contacts, a Chat ID and offline messages need a free account.</p>
<h2>Why don't you ask for my email or phone?</h2><p>Because then we'd have it. A nickname and password are enough to log in.</p>
<h2>I forgot my password. Can you reset it?</h2><p>No. We don't keep an email or phone number, so there's no way to prove the account is yours. Write your password down somewhere safe.</p>
<h2>Can you read my messages?</h2><p>No. They're locked on your device with keys we never get, and they aren't saved. See <a href="/how-it-works">How it works</a>.</p>
<h2>Can the other person save what I say?</h2><p>Yes, they can take a screenshot. Share feelings, not details that identify you.</p>
<h2>What is the 24-digit code at the top of a chat?</h2><p>The safety code. If both of you see the same digits, nobody is in the middle.</p>
<h2>How do groups work?</h2><p>Up to 8 people. The person who starts a group decides if it's private (code only) or public (findable by search), and how people get in: ask the owner, a password, or open.</p>
<h2>Can I get messages while I'm offline?</h2><p>Only if you turn it on in Settings. You choose how long they wait (1–15 days) and how many you accept a day (up to 100). They're deleted when you read them.</p>
<h2>Is it for teenagers?</h2><p>No. Blind Chat is for adults 18 and over only.</p>
<h2>Which devices does it work on?</h2><p>Any modern browser, plus apps for Android, Windows, Mac, Linux and LG TV. On iPhone, open blindchat.org in Safari, tap Share, then Add to Home Screen.</p>
<h2>Which languages?</h2><p>47. The app opens in your browser's language and remembers your choice.</p>
<h2>How do I delete my account?</h2><p>In Settings, or see <a href="/delete-account">delete account</a>. Everything tied to it is removed at once.</p>
<h2>Something else?</h2><p>Email <a href="mailto:{EMAIL}">{EMAIL}</a>.</p>
""", "Frequently asked questions")

PAGES["teams"] = ("For teams", "Private, secure software built to measure for teams and companies: team chat, internal tools, websites and apps.", f"""
<p class="lead">Need something like Blind Chat for your team or company? The same developer builds secure, private software made to measure.</p>
<h2>What can be built</h2>
<ul><li>Private team chat that keeps no messages on a server</li><li>Internal tools and dashboards</li><li>Websites, and web and mobile apps</li></ul>
<h2>A private chat like Blind Chat, for your team</h2>
<ul><li>Your own domain and branding</li><li>Hosted on your own Cloudflare or server account</li><li>Group sizes, message retention and moderation rules set for your needs</li><li>Help with setup and upkeep</li></ul>
<h2>How it works</h2>
<ol class="steps"><li>Email a few lines about what you need.</li><li>You get a plan and a quote.</li><li>The software is built, tested and handed over to you.</li></ol>
<p>Email <a href="mailto:{EMAIL}?subject=Custom%20software">{EMAIL}</a> with "Custom software" in the subject.</p>
<p class="muted">Blind Chat itself is free for everyone, including teams. See <a href="/pricing">Pricing</a>.</p>
""", "Custom software for teams")

PAGES["developers"] = ("Developers", "Blind Chat's source code, architecture and how to report security issues. There is no public API.", f"""
<p class="lead">Blind Chat has no public API. Its full source code is public, so you can read it, check it and learn from it.</p>
<h2>Source code</h2><p><a href="{REPO}">{REPO.replace("https://", "")}</a></p>
<h2>How it's built</h2>
<ul><li>Encryption core in Rust, compiled to WebAssembly for the browser</li>
<li>Server: a Cloudflare Worker in Rust, Durable Objects to connect people, and a D1 database for accounts</li>
<li>Chats: WebRTC device to device, or a relay that only passes sealed messages</li></ul>
<p>The crypto details are on <a href="/how-it-works">How it works</a>.</p>
<h2>Security reports</h2><p>Email <a href="mailto:{EMAIL}?subject=Security">{EMAIL}</a> with "Security" in the subject. Please don't post details publicly before we've had a chance to fix them.</p>
""")

PAGES["404"] = ("Page not found", "This page doesn't exist on Blind Chat.", """
<p class="lead">There's nothing at this address.</p>
<p>Try <a href="/">opening Blind Chat</a>, or one of the pages below.</p>
""", None)

for slug, (title, desc, body, *rest) in PAGES.items():
    h1 = rest[0] if rest else None
    (WEB / f"{slug}.html").write_text(page("" if slug == "404" else slug, title, desc, body, h1, noindex=(slug == "404")))
print("wrote", len(PAGES), "pages")
