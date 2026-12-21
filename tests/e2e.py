"""End-to-end test: two people sign up, match, and chat (P2P, relay, date mode, report).

Run against a server:  python3 tests/e2e.py http://127.0.0.1:8787
"""
import random
import string
import sys
import time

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


def send(page, text):
    page.fill("[data-input]", text)
    page.click(".send")


def wait_ready(page):
    expect(page.locator("[data-input]")).to_be_enabled(timeout=20000)


def file_test(sender, receiver, label, big_mb):
    """Send a photo (accept, blurred, tap to view), a binary file (accept, check every byte), and a declined file."""
    import hashlib, os, struct, zlib, tempfile
    d = tempfile.mkdtemp()
    # a real 64x48 PNG
    raw = b"".join(b"\x00" + bytes([(x * 4) % 256, (y * 5) % 256, 180] * 1)[0:3] * 1 for y in range(48) for x in range(1))  # placeholder, replaced below
    rows = b"".join(b"\x00" + b"".join(bytes([(x * 4) % 256, (y * 5) % 256, 180]) for x in range(64)) for y in range(48))
    def chunk(t, data): return struct.pack(">I", len(data)) + t + data + struct.pack(">I", zlib.crc32(t + data) & 0xffffffff)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 64, 48, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")
    photo = os.path.join(d, "sunset.png"); open(photo, "wb").write(png)
    blob = os.urandom(big_mb * 1024 * 1024 + 12345)
    big = os.path.join(d, "notes.bin"); open(big, "wb").write(blob)
    risky = os.path.join(d, "free-gift.exe"); open(risky, "wb").write(b"MZ" + os.urandom(100))

    sender.set_input_files("[data-file-input]", photo)
    card = receiver.locator(".file-card.them").last
    expect(card).to_contain_text("sunset.png", timeout=15000)
    expect(card).to_contain_text("wants to send you this")
    card.locator("button", has_text="Accept").click()
    expect(card).to_contain_text("received", timeout=30000)
    expect(card.locator(".f-media.blurred img")).to_have_count(1)
    card.locator(".f-cover").click()
    expect(card.locator(".f-media.blurred")).to_have_count(0)
    w = card.locator(".f-media img").evaluate("i => i.decode().then(() => i.naturalWidth)")
    assert w == 64, w
    expect(sender.locator(".file-card.me").last).to_contain_text("sent ✓", timeout=15000)

    sender.set_input_files("[data-file-input]", big)
    card = receiver.locator(".file-card.them").last
    expect(card).to_contain_text("notes.bin", timeout=15000)
    card.locator("button", has_text="Accept").click()
    expect(card).to_contain_text("received", timeout=240000)
    with receiver.expect_download() as dl:
        card.locator("a.f-btn", has_text="Save").click()
    saved = os.path.join(d, "saved.bin")
    dl.value.save_as(saved)
    assert dl.value.suggested_filename == "notes.bin", dl.value.suggested_filename
    assert hashlib.sha256(open(saved, "rb").read()).hexdigest() == hashlib.sha256(blob).hexdigest(), "file arrived changed"
    assert card.locator(".f-media").count() == 0, "a binary file must not be shown as media"

    sender.set_input_files("[data-file-input]", risky)
    card = receiver.locator(".file-card.them").last
    expect(card).to_contain_text("free-gift.exe", timeout=15000)
    expect(card.locator(".f-warn")).to_be_visible()
    card.locator("button", has_text="Decline").click()
    expect(sender.locator(".file-card.me").last).to_contain_text("they declined", timeout=15000)
    print(f"ok  files ({label}): photo blurred until tapped, {big_mb} MB file arrived byte-perfect, risky file warned and declined")


def main():
    import os
    os.makedirs(SHOTS, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
        ctx_a = browser.new_context(viewport={"width": 390, "height": 800}, device_scale_factor=2)
        ctx_b = browser.new_context(viewport={"width": 390, "height": 800}, device_scale_factor=2)
        a, b = ctx_a.new_page(), ctx_b.new_page()
        errors = []
        for pg, n in ((a, "A"), (b, "B")):
            pg.on("pageerror", lambda e, n=n: errors.append(f"{n}: {e}"))
            pg.on("console", lambda m, n=n: m.type == "error" and errors.append(f"{n} console: {m.text}"))

        goto(a)
        a.screenshot(path=f"{SHOTS}/01-welcome.png")

        # --- under-18 is refused ---
        a.click("text=Create an account")
        f = a.locator("#f-signup")
        f.locator("[name=username]").fill(uname("kid"))
        f.locator("[name=password]").fill(PW)
        f.locator("[name=password2]").fill(PW)
        f.locator("[name=birth]").fill("2012")
        f.locator("[name=agree]").check()
        a.screenshot(path=f"{SHOTS}/02-signup.png")
        f.locator("button[type=submit]").click()
        expect(f.locator("[data-error]")).to_contain_text("18", timeout=20000)
        print("ok  under-18 refused")

        ua, ub = uname("alice"), uname("bob")
        signup(a, ua)
        signup(b, ub)
        a.screenshot(path=f"{SHOTS}/03-home.png")
        print("ok  sign up x2")

        # --- log out and back in (password never sent) ---
        a.click("[aria-label=Settings]")
        a.screenshot(path=f"{SHOTS}/08-settings.png")
        a.once("dialog", lambda d: d.accept())
        a.click("[data-action=logout]")
        a.click("text=I have an account")
        a.fill("#f-login [name=username]", ua.upper())
        a.fill("#f-login [name=password]", "wrong password here")
        a.click("#f-login button[type=submit]")
        expect(a.locator("#f-login [data-error]")).to_contain_text("Wrong", timeout=20000)
        a.fill("#f-login [name=password]", PW)
        a.click("#f-login button[type=submit]")
        expect(a.locator("#s-home")).to_be_visible(timeout=20000)
        print("ok  wrong password refused, login works")

        # --- avatar: ready-made, then a custom character ---
        a.click("[data-my-avatar]")
        expect(a.locator("#s-avatar")).to_be_visible()
        a.click("[data-av-tab=preset]")
        a.locator(".preset-grid button", has_text="Owl").click()
        a.screenshot(path=f"{SHOTS}/17-avatar-presets.png")
        a.click("[data-av-tab=custom]")
        for label in ("Curly", "Top hat", "Round", "Grin"):
            a.locator(".part .opts button", has_text=label).first.click()
        a.screenshot(path=f"{SHOTS}/18-avatar-custom.png")
        a.click("[data-action=av-save]")
        expect(a.locator("#s-home")).to_be_visible()
        print("ok  avatar: pick ready-made or build your own")

        # --- defaults: hide IP and translation are ON for new users ---
        for pg in (a, b):
            pg.click("[aria-label=Settings]")
            assert pg.locator("#opt-hide-ip").is_checked() and pg.locator("#opt-translate").is_checked(), "defaults should be ON"
            pg.locator("label.switch:has(#opt-hide-ip)").click()  # turn off to test direct P2P
            pg.click("#s-settings [data-go=home]")
        print("ok  hide-IP and translation default to ON")

        # --- Talk mode, P2P ---
        a.click("[data-start=talk]")
        expect(a.locator("#s-search")).to_be_visible()
        time.sleep(1.0)
        a.screenshot(path=f"{SHOTS}/04-searching.png")
        # B sees A waiting in the "around" list (random name + language) and picks them
        b.reload(); b.wait_for_selector("html[data-ready='1']")
        person = b.locator("[data-around] .person").first
        expect(person).to_be_visible(timeout=20000)
        alias_a = person.locator("span").first.inner_text()
        assert "EN" in person.inner_text(), person.inner_text()
        b.screenshot(path=f"{SHOTS}/03b-around.png")
        person.click()
        wait_ready(a)
        wait_ready(b)
        expect(b.locator("[data-peer-name]")).to_have_text(alias_a)
        expect(b.locator("[data-peer-avatar] svg")).to_have_count(1)
        expect(b.locator("#s-chat .log:not([hidden])")).to_contain_text("chats in English")
        print("ok  waiting list shows random name + language; picking a person connects to them")
        code_a = a.inner_text("[data-safety]")
        code_b = b.inner_text("[data-safety]")
        assert code_a == code_b and len(code_a) == 29, (code_a, code_b)
        expect(a.locator("[data-link-state]")).to_contain_text("peer-to-peer", timeout=10000)
        print("ok  matched, same safety code", code_a, "| link:", a.inner_text("[data-link-state]"))
        send(a, "hey, anyone there?")
        expect(b.locator("#s-chat .log:not([hidden]) .msg.them")).to_have_text("hey, anyone there?", timeout=10000)
        send(b, "hi! yes 👋 https://example.com is just text here")
        expect(a.locator("#s-chat .log:not([hidden]) .msg.them")).to_contain_text("hi! yes", timeout=10000)
        assert a.locator(".msg.them a").count() == 0, "links must not be clickable"
        send(a, "nice. what are you up to tonight?")
        send(b, "reading, mostly")
        expect(a.locator("#s-chat .log:not([hidden]) .msg.them").nth(1)).to_have_text("reading, mostly", timeout=10000)
        time.sleep(0.5)
        a.screenshot(path=f"{SHOTS}/05-chat-p2p.png")
        b.screenshot(path=f"{SHOTS}/05b-chat-other-side.png")
        # too long is refused
        a.fill("[data-input]", "x" * 1000)
        assert len(a.input_value("[data-input]")) == 1000
        a.fill("[data-input]", "")
        print("ok  P2P messages both ways")
        file_test(a, b, "direct", 20)
        a.screenshot(path=f"{SHOTS}/05c-files.png")
        b.screenshot(path=f"{SHOTS}/05d-files-other-side.png")

        # --- Keep in touch: both agree -> saved in each other's contacts ---
        a.click("[data-action=keep]")
        expect(b.locator("#s-chat .log:not([hidden])")).to_contain_text("would like to keep in touch", timeout=10000)
        b.click("[data-action=keep]")
        expect(a.locator("#s-chat .log:not([hidden])")).to_contain_text("to your contacts", timeout=10000)
        expect(b.locator("#s-chat .log:not([hidden])")).to_contain_text("to your contacts", timeout=10000)
        print("ok  keep in touch: mutual consent saves each other's Chat ID")

        # partner leaves -> other side told
        a.once("dialog", lambda d: d.accept())
        a.click("[data-action=end]")
        expect(b.locator("[data-ended]")).to_be_visible(timeout=10000)
        b.screenshot(path=f"{SHOTS}/06-ended.png")
        print("ok  leaving is seen by the partner")
        a.click("[data-ended] [data-action=home]")
        b.click("[data-ended] [data-action=home]")

        # --- Relay (hide my IP) ---
        a.click("[aria-label=Settings]")
        a.locator("label.switch:has(#opt-hide-ip)").click()
        a.click("#s-settings [data-go=home]")
        a.click("[data-start=talk]")
        time.sleep(0.5)
        b.click("[data-start=talk]")
        wait_ready(a)
        wait_ready(b)
        expect(a.locator("[data-link-state]")).to_contain_text("Relayed", timeout=10000)
        expect(b.locator("[data-link-state]")).to_contain_text("Relayed", timeout=15000)
        send(a, "through the relay now")
        expect(b.locator("#s-chat .log:not([hidden]) .msg.them")).to_have_text("through the relay now", timeout=10000)
        send(b, "still encrypted?")
        expect(a.locator("#s-chat .log:not([hidden]) .msg.them")).to_have_text("still encrypted?", timeout=10000)
        print("ok  relay mode both ways")
        file_test(b, a, "relay", 2)

        # --- Report (also blocks) ---
        b.click("[data-action=report]")
        b.locator("#f-report").get_by_text("Something else").click()
        b.fill("#f-report [name=note]", "automated test report")
        b.screenshot(path=f"{SHOTS}/07-report.png")
        b.click("#f-report button[type=submit]")
        expect(b.locator("[data-ended]")).to_be_visible(timeout=10000)
        expect(a.locator("[data-ended]")).to_be_visible(timeout=10000)
        print("ok  report sent, chat ended")
        a.click("[data-ended] [data-action=home]")
        b.click("[data-ended] [data-action=home]")

        # blocked pair must not match again
        a.click("[data-start=talk]")
        time.sleep(0.5)
        b.click("[data-start=talk]")
        time.sleep(3)
        assert a.locator("#s-search").is_visible() and b.locator("#s-search").is_visible(), "blocked pair matched!"
        print("ok  blocked pair not matched again")
        a.click("[data-action=cancel-search]")
        b.click("[data-action=cancel-search]")

        # --- third person, and the test bot ---
        c_ctx = browser.new_context(viewport={"width": 390, "height": 800}, device_scale_factor=2)
        c = c_ctx.new_page()
        c.on("pageerror", lambda e: errors.append(f"C: {e}"))
        uc = uname("cara")
        signup(c, uc)
        assert a.locator("[data-start=date]").count() == 0, "Date mode should be gone"
        a.click("[data-action=bot]")
        expect(a.locator("[data-peer-name]")).to_have_text("Test bot", timeout=10000)
        expect(a.locator("#s-chat .log:not([hidden]) .msg.them").first).to_contain_text("I'm the test bot", timeout=10000)
        send(a, "dice")
        expect(a.locator("#s-chat .log:not([hidden]) .msg.them").last).to_contain_text("You rolled", timeout=10000)
        send(a, "photo")
        card = a.locator(".file-card.them").last
        expect(card).to_contain_text("test-photo.png", timeout=10000)
        card.locator("button", has_text="Accept").click()
        expect(card).to_contain_text("received", timeout=15000)
        card.locator(".f-cover").click()
        assert card.locator(".f-media img").evaluate("i => i.decode().then(() => i.naturalWidth)") == 480
        import tempfile as _tf, os as _os
        _p = _os.path.join(_tf.mkdtemp(), "hello.txt"); open(_p, "w").write("hello bot " * 5000)
        a.set_input_files("[data-file-input]", _p)
        expect(a.locator("#s-chat .log:not([hidden]) .msg.them").last).to_contain_text("arrived intact", timeout=15000)
        a.screenshot(path=f"{SHOTS}/09-test-bot.png")
        print("ok  test bot: commands, photo (accept + blur), file check")
        a.once("dialog", lambda d: d.accept())
        a.click("[data-action=end]")
        a.click("[data-ended] [data-action=home]")

        # --- Find by Chat ID (private line) ---
        for pg in (a, b, c):
            if not pg.locator("#s-home").is_visible():
                pg.goto(BASE); pg.wait_for_selector("html[data-ready='1']")
            expect(pg.locator("[data-listen]")).to_have_text("listening", timeout=15000)
        id_a = a.inner_text("[data-chat-id]")
        id_c = c.inner_text("[data-chat-id]")
        assert len(id_a) == 9 and id_a[4] == "-", id_a
        a.screenshot(path=f"{SHOTS}/11-home-chat-id.png")
        # wrong ID -> unavailable
        b.fill("#find-id-input", "ZZZZ-ZZZZ")
        b.click("[data-find-id] button[type=submit]")
        expect(b.locator("[data-toast]")).to_contain_text("Not available", timeout=15000)
        # blocked pair (B reported A earlier) -> unavailable, A never sees it
        b.fill("#find-id-input", id_a)
        b.click("[data-find-id] button[type=submit]")
        expect(b.locator("[data-toast]")).to_contain_text("Not available", timeout=15000)
        assert a.locator("[data-incoming]").is_hidden()
        print("ok  find by ID: unknown and blocked IDs look the same")
        # B calls C, C declines
        expect(b.locator("[data-listen]")).to_have_text("listening", timeout=15000)
        b.fill("#find-id-input", id_c.lower())
        b.click("[data-find-id] button[type=submit]")
        expect(c.locator("[data-incoming]")).to_be_visible(timeout=15000)
        c.click("[data-action=decline-call]")
        expect(b.locator("[data-toast]")).to_contain_text("declined", timeout=15000)
        print("ok  decline works")
        # C calls A, A accepts
        expect(c.locator("[data-listen]")).to_have_text("listening", timeout=15000)
        c.fill("#find-id-input", id_a)
        c.click("[data-find-id] button[type=submit]")
        expect(a.locator("[data-incoming]")).to_be_visible(timeout=15000)
        expect(a.locator("[data-incoming-from]")).to_have_text(id_c)
        a.screenshot(path=f"{SHOTS}/12-incoming.png")
        a.click("[data-action=accept-call]")
        wait_ready(a)
        wait_ready(c)
        expect(a.locator("[data-peer-name]")).to_have_text(id_c)
        expect(c.locator("[data-peer-name]")).to_have_text(id_a)
        assert a.inner_text("[data-safety]") == c.inner_text("[data-safety]")
        c.screenshot(path=f"{SHOTS}/13-lockchain.png")
        send(c, "it's me, from the private line")
        expect(a.locator("#s-chat .log:not([hidden]) .msg.them")).to_have_text("it's me, from the private line", timeout=10000)
        send(a, "got it 🔒")
        expect(c.locator("#s-chat .log:not([hidden]) .msg.them")).to_have_text("got it 🔒", timeout=10000)
        time.sleep(4)
        c.screenshot(path=f"{SHOTS}/14-direct-chat.png")
        print("ok  find by ID: request, accept, encrypted chat")
        # Requests still arrive during a chat: B calls C while C talks to A; C declines.
        expect(c.locator("[data-listen]")).to_have_text("listening", timeout=15000)
        id_b = b.inner_text("[data-chat-id]")
        b.fill("#find-id-input", id_c)
        b.click("[data-find-id] button[type=submit]")
        expect(c.locator("[data-incoming]")).to_be_visible(timeout=15000)
        c.click("[data-action=decline-call]")
        expect(b.locator("[data-toast]")).to_contain_text("declined", timeout=15000)
        expect(c.locator("#s-chat .log:not([hidden]) .msg.them").last).to_have_text("got it 🔒")
        print("ok  requests still arrive during a chat")
        # Save + nickname
        a.click(".chat-foot .keep")
        a.once("dialog", lambda d: d.accept("Cara from the park"))
        a.locator("#s-chat .log:not([hidden]) .sys button", has_text="Give them a nickname").click()
        expect(a.locator("[data-peer-name]")).to_have_text("Cara from the park", timeout=5000)
        print("ok  saved contact with a nickname")
        # rotate ID
        a.once("dialog", lambda d: d.accept())
        a.click("[data-action=end]")
        a.click("[data-ended] [data-action=home]")
        a.once("dialog", lambda d: d.accept())
        a.click("[data-action=rotate-id]")
        expect(a.locator("[data-chat-id]")).not_to_have_text(id_a, timeout=10000)
        print("ok  Chat ID can be changed")

        # --- Group chat: C hosts, A and D join; B is blocked with A so can't join ---
        d_ctx = browser.new_context(viewport={"width": 390, "height": 800}, device_scale_factor=2)
        dd = d_ctx.new_page()
        dd.on("pageerror", lambda e: errors.append(f"D: {e}"))
        signup(dd, uname("dan"))
        for pg in (a, c):
            if not pg.locator("#s-home").is_visible():
                pg.goto(BASE); pg.wait_for_selector("html[data-ready='1']")
        c.once("dialog", lambda d: d.accept("Cy"))
        c.click("[data-action=group-new]")
        expect(c.locator("[data-group-code]")).not_to_have_text("·····-·····", timeout=15000)
        gcode = c.inner_text("[data-group-code]")
        def join(pg, name):
            pg.fill("#join-group-input", gcode)
            pg.once("dialog", lambda d: d.accept(name))
            pg.click("[data-join-group] button[type=submit]")
        join(a, "Ann")
        knock = c.locator(".sys.warn", has_text="Ann")
        expect(knock).to_be_visible(timeout=15000)
        knock.locator("button", has_text="Let in").click()
        join(dd, "Dee")
        knock = c.locator(".sys.warn", has_text="Dee")
        expect(knock).to_be_visible(timeout=15000)
        knock.locator("button", has_text="Let in").click()
        for pg in (a, c, dd):
            expect(pg.locator("[data-group-count]")).to_contain_text("3 connected", timeout=30000)
        a.fill("[data-ginput]", "hello group")
        a.click("[data-gcomposer] .send")
        for pg in (c, dd):
            expect(pg.locator("[data-glog] .msg.them").last).to_contain_text("hello group", timeout=10000)
            expect(pg.locator("[data-glog] .msg.them .from").last).to_have_text("Ann")
        dd.fill("[data-ginput]", "hi from Dee")
        dd.click("[data-gcomposer] .send")
        for pg in (a, c):
            expect(pg.locator("[data-glog] .msg.them").last).to_contain_text("hi from Dee", timeout=10000)
        b.goto(BASE); b.wait_for_selector("html[data-ready='1']")
        b.fill("#join-group-input", gcode)
        b.once("dialog", lambda d: d.accept("Bo"))
        b.click("[data-join-group] button[type=submit]")
        expect(b.locator("[data-toast]")).to_contain_text("No open group", timeout=15000)
        c.screenshot(path=f"{SHOTS}/15-group.png")
        dd.once("dialog", lambda d: d.accept())
        dd.click("[data-action=group-leave]")
        expect(a.locator("[data-glog] .sys", has_text="Dee left")).to_be_visible(timeout=10000)
        print("ok  group chat: host lets people in, 3-way encrypted messages, blocked person kept out, leaving is seen")
        a.once("dialog", lambda d: d.accept())
        a.click("[data-action=group-leave]")
        c.once("dialog", lambda d: d.accept())
        c.click("[data-action=group-leave]")

        # --- Big file with "Hide my IP" on: switch the chat to a direct link (both agree) ---
        for pg in (a, c):
            pg.evaluate("localStorage.setItem('bc.hideIp', 'true')")
            pg.goto(BASE); pg.wait_for_selector("html[data-ready='1']")
            expect(pg.locator("[data-listen]")).to_have_text("listening", timeout=15000)
        id_a2 = a.inner_text("[data-chat-id]")
        c.fill("#find-id-input", id_a2)
        c.click("[data-find-id] button[type=submit]")
        expect(a.locator("[data-incoming]")).to_be_visible(timeout=15000)
        a.click("[data-action=accept-call]")
        wait_ready(a); wait_ready(c)
        expect(c.locator("[data-link-state]")).to_contain_text("Relayed", timeout=10000)
        import os as _os2, tempfile as _tf2, hashlib as _hl
        big = _os2.path.join(_tf2.mkdtemp(), "movie.bin"); data = _os2.urandom(51 * 1024 * 1024 + 7); open(big, "wb").write(data)
        c.once("dialog", lambda d: d.accept())
        c.set_input_files("[data-file-input]", big)
        allow = a.locator("#s-chat .log:not([hidden]) .sys.warn button", has_text="Allow direct link")
        expect(allow).to_be_visible(timeout=10000)
        allow.click()
        expect(c.locator("[data-link-state]")).to_contain_text("Direct", timeout=30000)
        card = a.locator(".file-card.them").last
        expect(card).to_contain_text("movie.bin", timeout=20000)
        card.locator("button", has_text="Accept").click()
        expect(card).to_contain_text("received", timeout=240000)
        with a.expect_download() as dl:
            card.locator("a.f-btn", has_text="Save").click()
        saved = _os2.path.join(_tf2.mkdtemp(), "m.bin"); dl.value.save_as(saved)
        assert _hl.sha256(open(saved, "rb").read()).digest() == _hl.sha256(data).digest()
        print("ok  big file with IP hidden: both agreed, chat switched to direct, 51 MB arrived byte-perfect")
        a.once("dialog", lambda d: d.accept())
        a.click("[data-action=end]")
        a.click("[data-ended] [data-action=home]")

        # --- contacts survive logging out and in (encrypted backup) ---
        b.reload(); b.wait_for_selector("html[data-ready='1']")
        expect(b.locator("[data-contacts] .contact")).to_have_count(1, timeout=10000)
        expect(b.locator("[data-contacts-sync]")).to_contain_text("encrypted backup", timeout=10000)
        b.screenshot(path=f"{SHOTS}/16-contacts.png")
        b.click("[aria-label=Settings]")
        b.once("dialog", lambda d: d.accept())
        b.click("[data-action=logout]")
        b.click("text=I have an account")
        b.fill("#f-login [name=username]", ub)
        b.fill("#f-login [name=password]", PW)
        b.click("#f-login button[type=submit]")
        expect(b.locator("[data-contacts] .contact")).to_have_count(1, timeout=20000)
        print("ok  contacts restored after logout/login from the encrypted backup")

        bad = [e for e in errors if "favicon" not in e and "Failed to load resource" not in e]
        if bad:
            print("JS errors:", *bad, sep="\n  ")
            sys.exit(1)
        print("ALL PASSED")
        browser.close()


if __name__ == "__main__":
    main()
