"""Who's online, several chats at once, people-you-talked-to list, offline messages.

Run against a server:  python3 tests/multi.py http://127.0.0.1:8787
"""
import random
import string
import sys

from playwright.sync_api import sync_playwright, expect

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8787"
SHOTS = sys.argv[2] if len(sys.argv) > 2 else "/home/claude/blind-chat/tests/shots"
PW = "abc"


def uname(p):
    return p + "_" + "".join(random.choices(string.ascii_lowercase + string.digits, k=6))


def goto(page):
    page.goto(BASE)
    page.wait_for_selector("html[data-ready='1']", timeout=20000)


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


def login(page, user):
    page.click("text=I have an account")
    page.fill("#f-login [name=username]", user)
    page.fill("#f-login [name=password]", PW)
    page.click("#f-login button[type=submit]")
    expect(page.locator("#s-home")).to_be_visible(timeout=20000)


def logout(page):
    if not page.locator("#s-settings").is_visible():
        page.click("#s-home [aria-label=Settings]")
    page.once("dialog", lambda d: d.accept())
    page.click("[data-action=logout]")
    expect(page.locator("#s-welcome")).to_be_visible(timeout=10000)


def send(page, text):
    page.fill("[data-input]", text)
    page.click(".send")


def log(page):
    return page.locator("#s-chat .log:not([hidden])")


def go_online(page):
    page.once("dialog", lambda d: d.accept())
    page.locator("label:has(#opt-online) > span").click()
    expect(page.locator("[data-listen]")).to_contain_text("Who's online", timeout=15000)


def main():
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
        pages = []
        for who in ("ana", "ben", "kid"):
            ctx = browser.new_context(viewport={"width": 390, "height": 820}, device_scale_factor=2)
            pg = ctx.new_page()
            pg.on("pageerror", lambda e, w=who: errors.append(f"{w}: {e}"))
            pages.append(pg)
        a, b, c = pages
        ua, ub, uc = uname("ana"), uname("ben"), uname("kid")
        signup(a, ua); signup(b, ub); signup(c, uc)

        # --- Who's online: only people who opted in, and only they can see the list ---
        expect(a.locator("[data-online-wrap]")).to_be_hidden()
        go_online(a)
        go_online(b)
        expect(a.locator("[data-online] .person", has_text="@" + ub)).to_be_visible(timeout=40000)
        expect(b.locator("[data-online] .person", has_text="@" + ua)).to_be_visible(timeout=40000)
        assert a.locator("[data-online] .person", has_text="@" + uc).count() == 0
        r = c.evaluate("fetch('/api/online',{headers:{Authorization:'Bearer '+JSON.parse(localStorage.getItem('bc.token'))}}).then(r=>r.json())")
        assert r["visible"] is False and r["people"] == [], r
        a.screenshot(path=f"{SHOTS}/20-online.png")
        print("ok  who's online: opt-in only, and only listed people see the list")

        # --- Ana picks Ben from the list ---
        a.locator("[data-online] .person", has_text="@" + ub).click()
        expect(b.locator("[data-incoming]")).to_be_visible(timeout=15000)
        expect(b.locator("[data-incoming-from]")).to_contain_text("@" + ua)
        b.click("[data-action=accept-call]")
        expect(a.locator("[data-input]")).to_be_enabled(timeout=20000)
        expect(b.locator("[data-input]")).to_be_enabled(timeout=20000)
        expect(a.locator("#s-chat [data-peer-name]")).to_have_text("@" + ub)
        expect(b.locator("#s-chat [data-peer-name]")).to_have_text("@" + ua)
        send(a, "hi ben, picked you from the list")
        expect(log(b).locator(".msg.them")).to_have_text("hi ben, picked you from the list", timeout=10000)
        print("ok  picked from the list: usernames shown, encrypted chat")

        # --- Kid calls Ana by Chat ID while she chats with Ben: a second chat opens ---
        a.click("[data-action=chats-home]")
        expect(a.locator("[data-chat-wrap]")).to_be_visible()
        id_a = a.inner_text("[data-chat-id]")
        id_c = c.inner_text("[data-chat-id]")
        expect(c.locator("[data-listen]")).to_have_text("listening", timeout=15000)
        c.fill("#find-id-input", id_a)
        c.click("[data-find-id] button[type=submit]")
        expect(a.locator("[data-incoming]")).to_be_visible(timeout=15000)
        a.click("[data-action=accept-call]")
        expect(c.locator("[data-input]")).to_be_enabled(timeout=20000)
        expect(a.locator("[data-input]")).to_be_enabled(timeout=20000)
        expect(a.locator("[data-chat-tabs=chat] .chat-tab")).to_have_count(2)
        send(c, "hello from kid")
        expect(log(a).locator(".msg.them")).to_have_text("hello from kid", timeout=10000)
        # Ben writes to the chat in the background: unread badge, and it lands in Ben's chat only
        send(b, "are you still there?")
        tab_b = a.locator("[data-chat-tabs=chat] .chat-tab", has_text="@" + ub)
        expect(tab_b.locator(".unread")).to_have_text("1", timeout=10000)
        assert "are you still there?" not in log(a).inner_text()
        a.screenshot(path=f"{SHOTS}/21-two-chats.png")
        tab_b.click()
        expect(log(a).locator(".msg.them").last).to_have_text("are you still there?")
        assert "hello from kid" not in log(a).inner_text()
        send(a, "yes! talking to two people")
        expect(log(b).locator(".msg.them").last).to_have_text("yes! talking to two people", timeout=10000)
        a.locator("[data-chat-tabs=chat] .chat-tab", has_text=id_c).click()
        send(a, "back to you, kid")
        expect(log(c).locator(".msg.them").last).to_have_text("back to you, kid", timeout=10000)
        assert "back to you, kid" not in log(b).inner_text()
        print("ok  two chats at once: separate logs, unread badge, switching")

        # Ben leaves; Ana's chat with him stays readable as ended; closing removes it
        b.once("dialog", lambda d: d.accept())
        b.click("[data-action=end]")
        tab_b.click()
        expect(a.locator("[data-ended]")).to_be_visible(timeout=10000)
        expect(log(a)).to_contain_text("are you still there?")
        a.once("dialog", lambda d: d.accept())
        a.click("[data-ended] [data-action=close-chat]")
        expect(a.locator("[data-chat-tabs=chat] .chat-tab")).to_have_count(1)
        expect(log(a).locator(".msg.them").last).to_have_text("hello from kid")
        print("ok  ended chat stays readable until closed")

        # People you talked to: Ben (username), not Kid (Chat ID)
        a.click("[data-action=chats-home]")
        expect(a.locator("[data-talked] .contact", has_text="@" + ub)).to_have_count(1)
        assert a.locator("[data-talked] .contact").count() == 1

        # --- Offline messages: Ben accepts up to 2 a day for 3 days ---
        b.click("[data-ended] [data-action=home]") if b.locator("[data-ended]").is_visible() else None
        b.click("[aria-label=Settings]")
        f = b.locator("#f-mailbox")
        f.locator("label:has([name=on]) > span").click()
        expect(f.locator("[data-mailbox-opts]")).to_be_visible(timeout=10000)
        f.locator("[name=days]").fill("3"); f.locator("[name=days]").dispatch_event("change")
        expect(b.locator("[data-toast]")).to_contain_text("3 days", timeout=10000)
        f.locator("[name=daily]").fill("2"); f.locator("[name=daily]").dispatch_event("change")
        expect(b.locator("[data-toast]")).to_contain_text("up to 2", timeout=10000)
        logout(b)
        # Kid isn't accepting: nobody can leave him messages
        a.locator("[data-talked] .contact button", has_text="✉").click()
        expect(a.locator("[data-compose]")).to_be_visible()
        a.fill("#f-compose [name=body]", "message one while you're away")
        a.click("#f-compose button[type=submit]")
        expect(a.locator("[data-toast]")).to_contain_text("3 days", timeout=15000)
        a.locator("[data-talked] .contact button", has_text="✉").click()
        a.fill("#f-compose [name=body]", "message two")
        a.click("#f-compose button[type=submit]")
        expect(a.locator("[data-compose]")).to_be_hidden(timeout=15000)
        a.locator("[data-talked] .contact button", has_text="✉").click()
        a.fill("#f-compose [name=body]", "message three")
        a.click("#f-compose button[type=submit]")
        expect(a.locator("#f-compose [data-error]")).to_contain_text("full for today", timeout=15000)
        a.fill("#f-compose [name=to]", uc)
        a.click("#f-compose button[type=submit]")
        expect(a.locator("#f-compose [data-error]")).to_contain_text("don't accept", timeout=15000)
        a.click("[data-compose-close]")
        print("ok  offline messages: sent, daily limit enforced, not-accepting refused")
        login(b, ub)
        inbox = b.locator("[data-inbox] .mail")
        expect(inbox).to_have_count(2, timeout=20000)
        expect(inbox.first).to_contain_text("@" + ua)
        expect(b.locator("[data-inbox]")).to_contain_text("message one while you're away")
        b.screenshot(path=f"{SHOTS}/22-inbox.png")
        left = b.evaluate("fetch('/api/inbox',{headers:{Authorization:'Bearer '+JSON.parse(localStorage.getItem('bc.token'))}}).then(r=>r.json())")
        assert left["messages"] == [], left
        raw = b.evaluate("localStorage.getItem('bc.inbox')")
        assert "message two" in raw
        print("ok  offline messages arrive after login, verified, and the server copy is deleted")

        # --- Keep the talked-to list across logins only if chosen ---
        a.locator("label:has(#opt-keep-talked) > span").click()
        expect(a.locator("[data-contacts-sync]")).to_contain_text("encrypted backup", timeout=10000)
        logout(a)
        assert a.evaluate("localStorage.getItem('bc.talked')") is None
        login(a, ua)
        expect(a.locator("[data-talked] .contact", has_text="@" + ub)).to_have_count(1, timeout=20000)
        expect(a.locator("[data-chat-wrap]")).to_be_hidden()
        a.locator("label:has(#opt-keep-talked) > span").click()
        expect(a.locator("[data-toast]")).to_contain_text("deleted when you log out", timeout=5000)
        a.wait_for_timeout(1500)
        logout(a)
        login(a, ua)
        a.wait_for_timeout(3000)
        assert a.locator("[data-talked] .contact").count() == 0
        assert not a.locator("#opt-online").is_checked()
        print("ok  talked-to list kept only when chosen; chats and online setting cleared at logout")


        # --- Groups: public/private, search, password / open / ask-to-join ---
        for pg in (a, b, c):
            if not pg.locator("#s-home").is_visible():
                pg.goto(BASE); pg.wait_for_selector("html[data-ready='1']")
        tag = "".join(random.choices(string.ascii_lowercase, k=5))
        def make_group(pg, title, vis, join, pw=""):
            pg.click("[data-home-tab=group]")
            pg.click("[data-action=group-new]")
            pg.fill("#f-group [name=name]", "Host")
            pg.fill("#f-group [name=title]", title)
            pg.check(f"#f-group [name=vis][value={vis}]")
            pg.check(f"#f-group [name=join][value={join}]")
            if pw:
                pg.fill("#f-group [name=pass]", pw)
            if vis == "public" and join == "auto":
                pg.once("dialog", lambda d: d.accept())
            pg.click("#f-group [data-gsheet-go]")
            expect(pg.locator("[data-group-code]")).not_to_have_text("·····-·····", timeout=15000)
            expect(pg.locator("[data-group-title]")).to_have_text(title)
        def leave_group(pg):
            h = lambda d: d.accept()
            pg.on("dialog", h)
            pg.click("[data-action=group-leave]")
            pg.wait_for_timeout(300)
            pg.remove_listener("dialog", h)
        def search(pg, q):
            pg.click("[data-home-tab=group]")
            pg.fill("#group-search-input", q)
            pg.click("[data-group-search] button[type=submit]")
            pg.wait_for_timeout(1500)
            return pg.locator("[data-group-results] .group-hit")
        make_group(a, f"Night owls {tag}", "public", "password", "moon123")
        hits = search(b, tag)
        expect(hits).to_have_count(1, timeout=10000)
        expect(hits.first).to_contain_text("Password")
        hits.first.click()
        b.fill("#f-group [name=name]", "Ben")
        b.fill("#f-group [name=pass]", "wrong")
        b.click("#f-group [data-gsheet-go]")
        expect(b.locator("[data-toast]")).to_contain_text("Wrong group password", timeout=15000)
        expect(b.locator("[data-gsheet]")).to_be_visible()
        b.fill("#f-group [name=pass]", "moon123")
        b.click("#f-group [data-gsheet-go]")
        for pg in (a, b):
            expect(pg.locator("[data-group-count]")).to_contain_text("2 connected", timeout=30000)
        print("ok  public group found by search; wrong password refused; right password gets in")
        # Host switches it to private + ask-to-join: no longer found; joining by code needs approval
        a.click("[data-action=group-settings]")
        a.check("#f-group [name=vis][value=private]")
        a.check("#f-group [name=join][value=approve]")
        a.click("#f-group [data-gsheet-go]")
        expect(a.locator("[data-toast]")).to_contain_text("settings saved", timeout=10000)
        expect(b.locator("[data-group-note]")).to_contain_text("host lets each person in", timeout=10000)
        expect(search(c, tag)).to_have_count(0)
        gcode = a.inner_text("[data-group-code]")
        c.click("[data-home-tab=group]")
        c.fill("#join-group-input", gcode)
        c.click("[data-join-group] button[type=submit]")
        c.fill("#f-group [name=name]", "Kit")
        c.click("#f-group [data-gsheet-go]")
        knock = a.locator(".sys.warn", has_text="Kit")
        expect(knock).to_be_visible(timeout=15000)
        knock.locator("button", has_text="Let in").click()
        for pg in (a, b, c):
            expect(pg.locator("[data-group-count]")).to_contain_text("3 connected", timeout=30000)
        print("ok  host changed settings: private groups hidden from search, joining asks the host")
        for pg in (a, b, c):
            leave_group(pg)
        # Open public group: straight in, no host action
        make_group(c, f"Open room {tag}", "public", "auto")
        hits = search(b, f"open room {tag}")
        expect(hits).to_have_count(1, timeout=10000)
        hits.first.click()
        b.fill("#f-group [name=name]", "Ben")
        b.click("#f-group [data-gsheet-go]")
        for pg in (b, c):
            expect(pg.locator("[data-group-count]")).to_contain_text("2 connected", timeout=30000)
        expect(c.locator("[data-glog]")).to_contain_text("joined", timeout=5000)
        c.screenshot(path=f"{SHOTS}/23-open-group.png")
        for pg in (b, c):
            leave_group(pg)
        print("ok  open public group: joined straight away")

        bad = [e for e in errors if "favicon" not in e and "Failed to load resource" not in e]
        if bad:
            print("JS errors:", *bad, sep="\n  ")
            sys.exit(1)
        print("ALL PASSED")
        browser.close()


if __name__ == "__main__":
    main()
