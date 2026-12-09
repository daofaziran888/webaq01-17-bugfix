import asyncio
from pathlib import Path
from playwright.async_api import async_playwright

BASE = "http://127.0.0.1:4173"
KEY = "enviro-monitor-desk:entries"
SHOTS = Path(__file__).resolve().parent / "artifacts" / "shots"
corrupt = (Path(__file__).resolve().parent / "fixture-corrupt.json").read_text(encoding="utf-8")

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(headless=True, executable_path="/usr/bin/chromium",
                                     args=["--no-sandbox", "--disable-dev-shm-usage"])
        ctx = await b.new_context(viewport={"width": 1440, "height": 1000})
        page = await ctx.new_page()
        await page.goto(f"{BASE}/transfer", wait_until="networkidle")
        await page.evaluate("([k,v]) => localStorage.setItem(k,v)", [KEY, corrupt])
        await page.goto(f"{BASE}/recovery", wait_until="networkidle")
        await page.wait_for_selector('[data-testid="recovery-center-page"]')
        await page.click('summary:has-text("回查实际保存的原始报文")')
        await page.click('[data-testid="recovery-show-raw"]')
        await page.wait_for_timeout(400)
        await page.screenshot(path=str(SHOTS / "05-recovery-raw-evidence.png"), full_page=True)
        await ctx.close()

        ctx2 = await b.new_context(viewport={"width": 1440, "height": 900})
        p2 = await ctx2.new_page()
        await p2.goto(f"{BASE}/recovery", wait_until="networkidle")
        await p2.wait_for_selector('[data-testid="recovery-healthy"]')
        await p2.screenshot(path=str(SHOTS / "06-recovery-healthy.png"), full_page=True)
        # 健康台账下 recovery 路由 chunk 仅在进入 /recovery 时加载；记录请求。
        await b.close()
        print("done")

asyncio.run(main())
