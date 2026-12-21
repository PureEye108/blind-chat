import asyncio
from playwright.async_api import async_playwright
async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(executable_path="/usr/bin/google-chrome")
        ctx=await b.new_context(locale="vi-VN")
        pg=await ctx.new_page()
        errs=[]; pg.on("pageerror",lambda e:errs.append(str(e)))
        await pg.goto("http://127.0.0.1:8787/"); await pg.wait_for_selector("html[data-ready]",state="attached",timeout=15000)
        await pg.wait_for_timeout(500)
        print("lang", await pg.evaluate("document.documentElement.lang"))
        print(await pg.inner_text("#s-welcome") if await pg.query_selector("#s-welcome") else (await pg.inner_text("body"))[:500])
        # switch to English via picker
        sel=pg.locator("[data-ui-lang]").first
        await sel.select_option("en"); await pg.wait_for_timeout(300)
        print("--EN--", (await pg.inner_text("body"))[60:400])
        await pg.reload(); await pg.wait_for_selector("html[data-ready]",state="attached",timeout=15000); await pg.wait_for_timeout(300)
        print("--remembered--", await pg.evaluate("document.documentElement.lang"), (await pg.inner_text("body"))[:80])
        await sel.select_option("vi"); await pg.wait_for_timeout(300)
        print("--VI again--", (await pg.inner_text("body"))[60:400])
        print("errors",errs)
        await b.close()
asyncio.run(main())
