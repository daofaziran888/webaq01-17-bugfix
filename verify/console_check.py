import asyncio
from pathlib import Path
from playwright.async_api import async_playwright
BASE="http://127.0.0.1:4173"; KEY="enviro-monitor-desk:entries"
corrupt=(Path(__file__).resolve().parent/"fixture-corrupt.json").read_text(encoding="utf-8")
async def main():
    errors=[]; console_errors=[]
    async with async_playwright() as p:
        b=await p.chromium.launch(headless=True, executable_path="/usr/bin/chromium", args=["--no-sandbox","--disable-dev-shm-usage"])
        ctx=await b.new_context(); page=await ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: console_errors.append(m.text) if m.type=="error" else None)
        await page.goto(f"{BASE}/transfer", wait_until="networkidle")
        await page.evaluate("([k,v])=>localStorage.setItem(k,v)",[KEY,corrupt])
        await page.goto(f"{BASE}/transfer", wait_until="networkidle")
        await page.wait_for_selector('[data-testid="recovery-panel"]')
        await page.reload(wait_until="networkidle")
        await page.wait_for_selector('[data-testid="recovery-panel"]')
        await page.goto(f"{BASE}/calibration", wait_until="networkidle")
        await page.wait_for_selector('[data-testid="action-supplement-4"]')
        await page.click('[data-testid="action-supplement-4"]')
        await page.wait_for_selector('[data-testid="supplement-modal"]')
        await page.fill('[data-testid="supplement-result"]',"异常-偏差超限，实测108mg/L")
        await page.click('[data-testid="supplement-submit"]')
        await page.wait_for_selector('[data-testid="supplement-modal"]', state="detached")
        await page.goto(f"{BASE}/recovery", wait_until="networkidle")
        await page.wait_for_selector('[data-testid="recovery-center-page"]')
        await b.close()
    print("PAGE_ERRORS:", errors)
    print("CONSOLE_ERRORS:", [e for e in console_errors if "favicon" not in e][:10])
asyncio.run(main())
