"""Language matching: people without a shared language match only if both allow translation."""
import sys, time
sys.path.insert(0, "tests")
from e2e import signup, uname, wait_ready, BASE, send
from playwright.sync_api import sync_playwright, expect

def set_langs(pg, langs, translate):
    pg.click("[aria-label=Settings]")
    for cb in pg.locator("#f-langs [name=lang]").all():
        v = cb.get_attribute("value")
        if cb.is_checked() != (v in langs):
            if v not in langs and len([x for x in pg.locator("#f-langs [name=lang]").all() if x.is_checked()]) == 1:
                continue
            pg.locator(f"#f-langs [name=lang][value={v}] + span").click()
    # make sure only wanted langs remain (first add, then remove)
    for v in langs:
        if not pg.locator(f"#f-langs [name=lang][value={v}]").is_checked():
            pg.locator(f"#f-langs [name=lang][value={v}] + span").click()
    for cb in pg.locator("#f-langs [name=lang]").all():
        if cb.is_checked() and cb.get_attribute("value") not in langs:
            pg.locator(f"#f-langs [name=lang][value={cb.get_attribute('value')}] + span").click()
    if pg.locator("#opt-translate").is_checked() != translate:
        pg.locator("label.switch:has(#opt-translate)").click()
    pg.click("#s-settings [data-go=home]")

with sync_playwright() as p:
    br = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
    d = br.new_context(viewport={"width": 390, "height": 800}).new_page()
    e = br.new_context(viewport={"width": 390, "height": 800}).new_page()
    signup(d, uname("dao")); signup(e, uname("emma"))
    set_langs(d, ["vi"], False); set_langs(e, ["en"], False)
    expect(d.locator("[data-my-langs]")).to_have_text("VI")
    d.click("[data-start=talk]"); time.sleep(0.5); e.click("[data-start=talk]"); time.sleep(3)
    assert d.locator("#s-search").is_visible() and e.locator("#s-search").is_visible(), "matched without a shared language!"
    print("ok  no shared language + no translation -> not matched")
    d.click("[data-action=cancel-search]"); e.click("[data-action=cancel-search]")
    set_langs(d, ["vi"], True); set_langs(e, ["en"], True)
    d.click("[data-start=talk]"); time.sleep(0.5); e.click("[data-start=talk]")
    wait_ready(d); wait_ready(e)
    expect(e.locator("[data-log]")).to_contain_text("chats in Vietnamese")
    expect(e.locator("[data-log]")).to_contain_text("Vietnamese → English")
    send(d, "Xin chào, bạn khỏe không?")
    expect(e.locator(".msg.them")).to_have_text("Xin chào, bạn khỏe không?", timeout=10000)
    time.sleep(1)
    e.screenshot(path="tests/shots/15-translation-note.png")
    print("ok  both allow translation -> matched; translation notice shown:", e.locator(".sys").nth(3).inner_text()[:110])
    br.close()
