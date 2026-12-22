"""Attack tests: things that must NOT work. Run: python3 tests/attack.py http://127.0.0.1:8787"""
import base64, random, string, sys, json
import requests
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8787"
ok = []
def check(name, cond, extra=""):
    if not cond:
        print("FAIL", name, extra); sys.exit(1)
    ok.append(name); print("PASS", name)

def uname(): return "atk_" + "".join(random.choices(string.ascii_lowercase, k=8))
def pub(k): return base64.b64encode(k.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode()
def post(path, body, token=None, **kw):
    h = {"Content-Type": "application/json"}
    if token: h["Authorization"] = "Bearer " + token
    return requests.post(BASE + path, data=json.dumps(body), headers=h, timeout=20, **kw)
def get(path, token): return requests.get(BASE + path, headers={"Authorization": "Bearer " + token}, timeout=20)
def sign(k, user, ch): return base64.b64encode(k.sign(f"blindchat/v1/login/{user}/{ch}".encode())).decode()
def login(k, user):
    ch = post("/api/challenge", {"username": user}).json()["challenge"]
    return ch, post("/api/login", {"username": user, "challenge": ch, "signature": sign(k, user, ch)})

k = Ed25519PrivateKey.generate(); user = uname()
r = post("/api/register", {"username": user, "publicKey": pub(k), "birthYear": 1990, "agree": True})
check("sign-up works", r.status_code == 201, r.text)
t0 = r.json()["token"]

# under-18 refused
r = post("/api/register", {"username": uname(), "publicKey": pub(k), "birthYear": 2012, "agree": True})
check("under-18 sign-up refused", r.status_code == 403)

# login + replay of the same signed challenge
ch, r = login(k, user); check("login works", r.status_code == 200, r.text); t1 = r.json()["token"]
r = post("/api/login", {"username": user, "challenge": ch, "signature": sign(k, user, ch)})
check("a captured login can't be replayed", r.status_code == 401, r.text)

# wrong key
bad = Ed25519PrivateKey.generate()
_, r = login(bad, user); check("wrong password refused", r.status_code == 401)

# forged / tampered token
check("forged token refused", get("/api/me", t1[:-3] + "abc").status_code == 401)
body, tag = t1.split(".")
fake = base64.urlsafe_b64encode(f"admin|9999999999|0".encode()).decode().rstrip("=") + "." + tag
check("edited token refused", get("/api/me", fake).status_code == 401)
check("no token refused", requests.get(BASE + "/api/matches", timeout=20).status_code == 401)

# log out everywhere cancels old tokens
check("token works before", get("/api/me", t1).status_code == 200)
check("logout-all ok", post("/api/logout-all", {}, t1).status_code == 200)
check("old tokens dead after 'log out everywhere'", get("/api/me", t1).status_code == 401 and get("/api/me", t0).status_code == 401)
_, r = login(k, user); t2 = r.json()["token"]
check("fresh login works after", get("/api/me", t2).status_code == 200)

# oversized body
r = requests.post(BASE + "/api/profile", data="x" * 200_000, headers={"Authorization": "Bearer " + t2, "Content-Type": "application/json"}, timeout=20)
check("oversized request refused", r.status_code == 413, str(r.status_code))

# SQL injection / script in profile text is stored as plain text and never executed
prof = {"name": "Rob'); DROP TABLE users;--", "gender": "man", "seek": ["woman"], "age": 30, "ageMin": 18, "ageMax": 99, "goal": "serious",
        "interests": ["books", "tea", "art"], "values": ["honesty"], "langs": ["en"], "avatar": "", "area": "", "visible": True,
        "bio": "<img src=x onerror=alert(1)> I like quiet walks and long talks about what matters most in life, truly.",
        "seekText": "Someone '; DELETE FROM profiles; -- who is honest and warm and curious about life."}
DATING = get("/api/profile", t2).status_code != 404
if DATING:
    r = post("/api/profile", prof, t2)
    check("odd profile text handled safely", r.status_code in (200, 400), r.text)
    check("database intact after injection attempt", get("/api/me", t2).status_code == 200)
    r = post("/api/profile", dict(prof, age=15), t2); check("under-18 profile refused", r.status_code == 400)
    r = post("/api/profile", dict(prof, bio=prof["bio"] + " http://evil.example"), t2); check("link in profile refused", r.status_code == 400)

    # someone else's / made-up ticket
    check("made-up like ticket refused", post("/api/like", {"id": "AAAA" * 20}, t2).status_code == 400)
    check("made-up report ticket refused", post("/api/report", {"ticket": "AAAA" * 20, "reason": "scam"}, t2).status_code == 400)

# websocket from another website
h = {"Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13",
     "Sec-WebSocket-Protocol": "blindchat, " + t2}
r = requests.get(BASE + "/ws/direct", headers=dict(h, Origin="https://evil.example"), timeout=20)
check("chat socket from another website refused", r.status_code == 403, str(r.status_code))
r = requests.get(BASE + "/ws/direct", headers=dict(h, **{"Sec-WebSocket-Protocol": "blindchat, nope"}), timeout=20)
check("chat socket without a valid token refused", r.status_code == 401, str(r.status_code))

# deleted account: token dies at once
ch = post("/api/challenge", {"username": user}).json()["challenge"]
r = post("/api/delete", {"username": user, "challenge": ch, "signature": sign(k, user, ch)}, t2); check("delete works", r.status_code == 200, r.text)
check("token of a deleted account is dead", get("/api/me", t2).status_code == 401 and get("/api/vault", t2).status_code == 401)

# password guessing gets throttled
k2 = Ed25519PrivateKey.generate(); u2 = uname()
post("/api/register", {"username": u2, "publicKey": pub(k2), "birthYear": 1990, "agree": True})
codes = [login(Ed25519PrivateKey.generate(), u2)[1].status_code for _ in range(16)]
check("password guessing is throttled", 429 in codes and codes[0] == 401, str(codes))


# ---- offline messages and Who's online ----
def new_user():
    kk = Ed25519PrivateKey.generate(); uu = uname()
    rr = post("/api/register", {"username": uu, "publicKey": pub(kk), "birthYear": 1990, "agree": True})
    return uu, rr.json()["token"]
ux, tx = new_user(); uy, ty = new_user()
fake_pub = base64.b64encode(bytes(range(32))).decode()
check("mailbox can be turned on", post("/api/mailbox", {"on": True, "days": 99, "daily": 999, "pub": fake_pub}, ty).json().get("days") == 15)
check("mailbox limits capped at 15 days / 100 a day", get("/api/me", ty).json()["mailbox"] == {"on": True, "days": 15, "daily": 100})
check("mailbox needs a real key", post("/api/mailbox", {"on": True, "days": 3, "daily": 3, "pub": "x';--"}, ty).status_code == 400)
blob = base64.b64encode(b"\x00" * 300).decode()
check("oversized offline message refused", post("/api/mail", {"to": uy, "blob": "A" * 7000}, tx).status_code == 400)
check("non-base64 offline message refused", post("/api/mail", {"to": uy, "blob": "<script>" * 20}, tx).status_code == 400)
check("can't message yourself", post("/api/mail", {"to": ux, "blob": blob}, tx).status_code == 404)
check("odd recipient handled safely", post("/api/mail", {"to": "x' OR 1=1 --", "blob": blob}, tx).status_code == 404)
r = post("/api/mail", {"to": uy, "blob": blob}, tx); check("offline message stored", r.status_code == 200, r.text)
check("others can't read someone's inbox", get("/api/inbox", tx).json()["messages"] == [])
mid = get("/api/inbox", ty).json()["messages"][0]["id"]
post("/api/mail/ack", {"ids": [mid]}, tx)
check("others can't delete someone's messages", len(get("/api/inbox", ty).json()["messages"]) == 1)
check("bad ids refused", post("/api/mail/ack", {"ids": ["1) OR (1=1"]}, ty).status_code == 400)
post("/api/block", {"ticket": "x"}, ty)
post("/api/mailbox", {"on": False}, ty)
check("turning mailbox off deletes waiting messages", get("/api/inbox", ty).json()["messages"] == [])
check("not accepting: same answer as unknown", post("/api/mail", {"to": uy, "blob": blob}, tx).status_code == 404 and get("/api/mail/key?to=nobody_zz9", tx).status_code == 404)
o = get("/api/online", tx).json()
check("online list hidden unless you're in it", o.get("visible") is False and o.get("people") == [])
check("group search needs a login", requests.get(BASE + "/api/groups?q=a", timeout=20).status_code == 401)
g = get("/api/groups?q=%27%20OR%201%3D1%20--", tx).json()
check("odd group search handled safely", isinstance(g.get("groups"), list))

# security headers
r = requests.get(BASE + "/", timeout=20)
csp = r.headers.get("Content-Security-Policy", "")
check("strict page policy", "default-src 'none'" in csp and "frame-ancestors 'none'" in csp and "unsafe-inline" not in csp)
check("HTTPS-only header", "max-age=31536000" in r.headers.get("Strict-Transport-Security", ""))
check("API never cached", "no-store" in get("/api/me", "x").headers.get("Cache-Control", ""))
print(f"\n{len(ok)} attack checks passed")
