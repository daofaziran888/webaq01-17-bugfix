#!/usr/bin/env python3
"""截取异常台账关键页面用于人工视觉核对。"""
import asyncio
from pathlib import Path
from playwright.async_api import async_playwright

BASE = "http://127.0.0.1:4173"
KEY = "enviro-monitor-desk:entries"
HERE = Path(__file__).resolve().parent
SHOTS = HERE / "artifacts" / "shots"
SHOTS.mkdir(parents=True, exist_ok=True)


async def main():
    corrupt = (HERE / "fixture-corrupt.json").read_text(encoding="utf-8")
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True, executable_path="/usr/bin/chromium",
                                          args=["--no-sandbox", "--disable-dev-shm-usage"])
        ctx = await browser.new_context(viewport={"width": 1440, "height": 1000})
        page = await ctx.new_page()

        # 异常台账：样品流转
        await page.goto(f"{BASE}/transfer", wait_until="networkidle")
        await page.evaluate("([k, v]) => localStorage.setItem(k, v)", [KEY, corrupt])
        await page.goto(f"{BASE}/transfer", wait_until="networkidle")
        await page.wait_for_selector('[data-testid="recovery-panel"]')
        await page.wait_for_timeout(800)
        await page.screenshot(path=str(SHOTS / "01-transfer-recovered.png"), full_page=True)

        # 标样核查页
        await page.goto(f"{BASE}/calibration", wait_until="networkidle")
        await page.wait_for_selector('[data-testid="row-4"]')
        await page.wait_for_timeout(500)
        await page.screenshot(path=str(SHOTS / "02-calibration-recovered.png"), full_page=True)

        # 补办弹窗
        await page.click('[data-testid="action-supplement-4"]')
        await page.wait_for_selector('[data-testid="supplement-modal"]')
        await page.fill('[data-testid="supplement-result"]', "异常-偏差超限，实测108mg/L")
        await page.wait_for_timeout(300)
        await page.screenshot(path=str(SHOTS / "03-supplement-modal.png"), full_page=False)
        await page.click('[data-testid="supplement-cancel"]')

        # 完整恢复中心
        await page.goto(f"{BASE}/recovery", wait_until="networkidle")
        await page.wait_for_selector('[data-testid="recovery-center-page"]')
        await page.wait_for_timeout(800)
        await page.screenshot(path=str(SHOTS / "04-recovery-center.png"), full_page=True)

        # 展开原始证据
        await page.click('[data-testid="recovery-show-raw"]')
        await page.wait_for_timeout(300)
        await page.screenshot(path=str(SHOTS / "05-recovery-raw-evidence.png"), full_page=True)

        # 健康台账的恢复中心空态（新上下文）
        ctx2 = await browser.new_context(viewport={"width": 1440, "height": 900})
        page2 = await ctx2.new_page()
        await page2.goto(f"{BASE}/recovery", wait_until="networkidle")
        await page2.wait_for_selector('[data-testid="recovery-healthy"]')
        await page2.screenshot(path=str(SHOTS / "06-recovery-healthy.png"), full_page=True)

        await browser.close()
        print("screenshots written to", SHOTS)


asyncio.run(main())
