"""Raw phone screenshots for the Play listing (1080x1920)."""
import time, random, string, sys
from playwright.sync_api import sync_playwright, expect
BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8787"
OUT = "/home/claude/blind-chat/store/raw"
PW = "abc"
def u(p): return p + "_" + "".join(random.choices(string.ascii_lowercase, k=5))
def go(pg):
    pg.goto(BASE); pg.wait_for_selector("html[data-ready='1']", timeout=20000)
def signup(pg, name):
    go(pg); pg.click("text=Create an account"); f = pg.locator("#f-signup")
    f.locator("[name=username]").fill(name); f.locator("[name=password]").fill(PW); f.locator("[name=password2]").fill(PW)
    f.locator("[name=birth]").fill("1994"); f.locator("[name=agree]").check(); f.locator("button[type=submit]").click()
    expect(pg.locator("#s-home")).to_be_visible(timeout=20000)
def send(pg, t):
    pg.fill("[data-input]", t); pg.click(".send"); time.sleep(0.5)
with sync_playwright() as p:
    br = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
    mk = lambda: br.new_context(viewport={"width": 360, "height": 640}, device_scale_factor=3).new_page()
    a, b = mk(), mk()
    go(a); time.sleep(1.5); a.screenshot(path=f"{OUT}/1-welcome.png")
    signup(a, u("river")); signup(b, u("maple"))
    # avatars
    a.click("[data-my-avatar]"); a.click("[data-av-tab=custom]")
    for lab in ("Long", "Beanie", "Round", "Smile"): a.locator(".part .opts button", has_text=lab).first.click()
    a.evaluate("window.scrollTo(0,0); document.querySelectorAll('*').forEach(e=>{if(e.scrollTop)e.scrollTop=0})"); time.sleep(4.5); a.screenshot(path=f"{OUT}/4-avatar.png"); a.click("[data-action=av-save]")
    b.click("[data-my-avatar]"); b.click("[data-av-tab=preset]"); b.locator(".preset-grid button", has_text="Fox").click(); b.click("[data-action=av-save]")
    time.sleep(4.5); a.screenshot(path=f"{OUT}/2-home.png")
    # chat
    a.click("[data-start=talk]"); time.sleep(1.2)
    b.reload(); b.wait_for_selector("html[data-ready='1']")
    b.locator("[data-around] .person").first.click()
    expect(a.locator("[data-input]")).to_be_enabled(timeout=20000)
    time.sleep(2.5)
    send(b, "long day. can I just say something out loud?")
    send(a, "of course. I'm listening")
    send(b, "I feel like I'm pretending to be fine at work")
    send(a, "that sounds tiring. what would help right now?")
    send(b, "honestly? this. saying it to someone who doesn't know me")
    time.sleep(1); b.screenshot(path=f"{OUT}/3-chat.png")
    b.click("[aria-label='Leave chat']") if b.locator("[aria-label='Leave chat']").count() else None
    # date search with heart
    c = mk(); signup(c, u("cedar")); c.click("[data-start=date]"); time.sleep(1.5)
    if c.locator("#s-search").is_visible(): c.screenshot(path=f"{OUT}/5-date.png")
    else: c.screenshot(path=f"{OUT}/5-date-profile.png")
    br.close()
print("done")
