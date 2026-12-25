"""Guest mode: chat without an account, name disappears when the guest leaves.

Run against a server:  python3 tests/guest.py http://127.0.0.1:8787
"""
import json
import time
import random
import string
import sys
import urllib.request

from playwright.sync_api import sync_playwright, expect

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8787"
SHOTS = sys.argv[2] if len(sys.argv) > 2 else "/home/claude/blind-chat/tests/shots"
PW = "abc"
UA = "Mozilla/5.0 (X11; Linux x86_64) BlindChatTest"


def rnd(n=6):
    return "".join(random.choices(string.ascii_lowercase + string.digits, k=n))


def goto(page):
    page.goto(BASE)
    page.wait_for_selector("html[data-ready='1']", timeout=20000)


def post(path, body, token=None):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"User-Agent": UA, "Content-Type": "application/json", **({"Authorization": "Bearer " + token} if token else {})})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def get(path, token):
    req = urllib.request.Request(BASE + path, headers={"User-Agent": UA, "Authorization": "Bearer " + token})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def signup(page, user):
    goto(page)
    page.click("text=Create an account")
    f = page.locator("#f-signup")
    f.locator("[name=username]").fill(user)
    f.locator("[name=password]").fill(PW)
    f.locator("[name=password2]").fill(PW)
    f.locator("[name=birth]").fill("1995")
    f.locator("[name=agree]").check()
    f.locator("button[type=submit]").click()
    expect(page.locator("#s-home")).to_be_visible(timeout=20000)


def guest(page, name=""):
    goto(page)
    page.click("[data-go=guest]")
    f = page.locator("#f-guest")
    f.locator("[name=name]").fill(name)
    f.locator("[name=birth]").fill("1994")
    f.locator("[name=agree]").check()
    f.locator("button[type=submit]").click()
    expect(page.locator("#s-home")).to_be_visible(timeout=20000)


def go_online(page):
    page.once("dialog", lambda d: d.accept())
    page.locator("label:has(#opt-online) > span").click()
    expect(page.locator("[data-listen]")).to_contain_text("Who's online", timeout=15000)


def main():
    errors = []
    # --- API checks ---
    s, r = post("/api/guest", {"name": "", "birthYear": 1990, "agree": True})
    assert s == 201 and r["guest"] and r["username"].startswith("~"), (s, r)
    tok, nm = r["token"], r["name"]
    assert get("/api/me", tok)[1]["guest"] is True
    for path in ("/api/vault", "/api/inbox", "/api/mailbox"):
        assert get(path, tok)[0] == 403, path
    assert post("/api/chat-id/rotate", {}, tok)[0] == 403
    assert post("/api/delete", {}, tok)[0] == 403
    assert post("/api/guest", {"name": "x", "birthYear": 2016, "agree": True})[0] == 403
    assert post("/api/guest", {"name": "bad name", "birthYear": 1990, "agree": True})[0] == 400
    assert post("/api/guest", {"name": "", "birthYear": 1990})[0] == 400
    assert post("/api/guest", {"name": nm, "birthYear": 1990, "agree": True})[0] == 409
    s, _ = post("/api/register", {"username": nm, "publicKey": "x", "birthYear": 1990, "agree": True})
    assert s in (400, 409), s
    assert post("/api/guest/end", {"token": tok})[0] == 200
    assert get("/api/me", tok)[0] == 401
    assert post("/api/guest", {"name": nm, "birthYear": 1990, "agree": True})[0] == 201
    print("ok  guest API: start, blocked account features, age, names, end")

    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
        ctxs = [browser.new_context(viewport={"width": 390, "height": 820}, device_scale_factor=2) for _ in range(2)]
        g, a = [c.new_page() for c in ctxs]
        for w, pg in (("guest", g), ("ana", a)):
            pg.on("pageerror", lambda e, w=w: errors.append(f"{w}: {e}"))

        # Random name button, then start
        goto(g)
        g.click("[data-go=guest]")
        g.click("[data-guest-random]")
        rand = g.input_value("#f-guest [name=name]")
        assert len(rand) >= 3, rand
        gname = "g_" + rnd()
        guest(g, gname)
        expect(g.locator("[data-username]")).to_have_text(gname)
        expect(g.locator(".guest-note")).to_be_visible()
        expect(g.locator("[data-chat-id]")).to_be_hidden()
        assert g.evaluate("localStorage.getItem('bc.token')") is None
        assert g.evaluate("sessionStorage.getItem('bc.token')") is not None
        g.screenshot(path=f"{SHOTS}/40-guest-home.png")
        print("ok  guest starts with a chosen name, nothing in localStorage, account cards hidden")

        ua = "ana_" + rnd()
        signup(a, ua)
        go_online(g)
        go_online(a)
        expect(a.locator("[data-online] .person", has_text=gname + " (guest)")).to_be_visible(timeout=40000)
        expect(g.locator("[data-online] .person", has_text="@" + ua)).to_be_visible(timeout=40000)
        a.locator("[data-online] .person", has_text=gname).click()
        expect(g.locator("[data-incoming]")).to_be_visible(timeout=15000)
        g.click("[data-action=accept-call]")
        expect(a.locator("[data-input]")).to_be_enabled(timeout=20000)
        expect(g.locator("[data-input]")).to_be_enabled(timeout=20000)
        expect(a.locator("#s-chat [data-peer-name]")).to_contain_text(gname + " (guest)")
        a.fill("[data-input]", "hello guest")
        a.click(".send")
        expect(g.locator("#s-chat .log:not([hidden]) .msg.them")).to_have_text("hello guest", timeout=10000)
        g.fill("[data-input]", "hi from a guest")
        g.click(".send")
        expect(a.locator("#s-chat .log:not([hidden]) .msg.them")).to_have_text("hi from a guest", timeout=10000)
        g.screenshot(path=f"{SHOTS}/41-guest-chat.png")
        print("ok  account user picks the guest from Who's online, encrypted chat both ways")

        # Reload keeps the same guest name
        g.reload()
        g.wait_for_selector("html[data-ready='1']", timeout=20000)
        expect(g.locator("#s-home")).to_be_visible(timeout=20000)
        expect(g.locator("[data-username]")).to_have_text(gname, timeout=20000)
        me = None
        for _ in range(30):
            tok = json.loads(g.evaluate("sessionStorage.getItem('bc.token')"))
            me = get("/api/me", tok)
            if me[0] == 200:
                break
            time.sleep(0.5)
        assert me[1].get("username") == "~" + gname, me
        print("ok  reload resumes the same guest name")

        # Closing the tab ends the guest session on the server
        g.close()
        for _ in range(20):
            if get("/api/me", tok)[0] == 401:
                break
            time.sleep(0.5)
        assert get("/api/me", tok)[0] == 401
        s, _ = post("/api/guest", {"name": gname, "birthYear": 1990, "agree": True})
        assert s == 201, s
        print("ok  closing Blind Chat ends the guest session and frees the name")

        # Reports about a guest end the session and pause guests from that network
        ctx = browser.new_context(viewport={"width": 390, "height": 820})
        g2 = ctx.new_page()
        g2.on("pageerror", lambda e: errors.append(f"guest2: {e}"))
        g2name = "bad_" + rnd()
        guest(g2, g2name)
        go_online(g2)
        a.click("[data-action=chats-home]") if a.locator("[data-action=chats-home]").is_visible() else None
        if not a.locator("#s-home").is_visible():
            a.click("[data-action=home]")
        expect(a.locator("[data-online] .person", has_text=g2name)).to_be_visible(timeout=40000)
        a.locator("[data-online] .person", has_text=g2name).click()
        expect(g2.locator("[data-incoming]")).to_be_visible(timeout=15000)
        g2.click("[data-action=accept-call]")
        expect(a.locator("[data-input]")).to_be_enabled(timeout=20000)
        tok2 = json.loads(g2.evaluate("sessionStorage.getItem('bc.token')"))
        a.click("[data-action=report]")
        a.locator("#f-report").get_by_text("Something else").click()
        a.click("#f-report button[type=submit]")
        for _ in range(20):
            if get("/api/me", tok2)[0] == 401:
                break
            time.sleep(0.5)
        assert get("/api/me", tok2)[0] == 401
        s, r = post("/api/guest", {"name": "", "birthYear": 1990, "agree": True})
        assert s == 403, (s, r)
        print("ok  a report ends the guest session and pauses guest chat for that network")

        browser.close()
    if errors:
        print("page errors:", errors)
        sys.exit(1)
    print("GUEST ALL PASSED")


if __name__ == "__main__":
    main()
