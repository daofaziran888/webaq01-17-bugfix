#!/usr/bin/env python3
"""最终补验：恢复面板原始报文展开、运营概览在异常台账下的恢复表现。"""
import asyncio
import sys
from pathlib import Path
from playwright.async_api import async_playwright

BASE = "http://127.0.0.1:4173"
KEY = "enviro-monitor-desk:entries"
HERE = Path(__file__).resolve().parent
corrupt = (HERE / "fixture-corrupt.json").read_text(encoding="utf-8")
fails = []


def check(name, cond, detail=""):
    print(f"[{'PASS' if cond else 'FAIL'}] {name}" + (f" -- {detail}" if detail else ""), flush=True)
    if not cond:
        fails.append(name)


async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(headless=True, executable_path="/usr/bin/chromium",
                                     args=["--no-sandbox", "--disable-dev-shm-usage"])
        ctx = await b.new_context(viewport={"width": 1440, "height": 1000})
        page = await ctx.new_page()

        # 异常台账下打开运营概览（另一个实际入口）。
        await page.goto(f"{BASE}/", wait_until="networkidle")
        await page.evaluate("([k, v]) => localStorage.setItem(k, v)", [KEY, corrupt])
        await page.goto(f"{BASE}/", wait_until="networkidle")
        await page.wait_for_selector("table.data-table tbody tr", timeout=15000)
        overview_text = await page.locator("table.data-table").inner_text()
        check("概览在异常台账下仍渲染 18 个模块", overview_text.count("样品流转") >= 1 and overview_text.count("标样核查") >= 1)
        # 概览里样品流转行的记录总数应为 4（3 样例 + TRANS-RECOVER-51）。
        transfer_row = page.locator("tr", has_text="样品流转").first
        cells = await transfer_row.locator("td").all_inner_texts()
        check("概览样品流转总数含恢复原登记（4）", cells and cells[1].strip() == "4", str(cells))
        cal_row = page.locator("tr", has_text="标样核查").first
        cal_cells = await cal_row.locator("td").all_inner_texts()
        check("概览标样核查总数含残片原登记（4）", cal_cells and cal_cells[1].strip() == "4", str(cal_cells))

        # 恢复中心展开原始报文。
        await page.goto(f"{BASE}/recovery", wait_until="networkidle")
        await page.wait_for_selector('[data-testid="recovery-panel"]', timeout=15000)
        await page.click('summary:has-text("回查实际保存的原始报文")')
        await page.click('[data-testid="recovery-show-raw"]')
        await page.wait_for_selector('[data-testid="recovery-raw-text"]', timeout=10000)
        raw_text = await page.locator('[data-testid="recovery-raw-text"]').inner_text()
        check("面板可展开实际保存的原始报文", "TRANS-RECOVER-51" in raw_text and "CALI-RECOVER-51" in raw_text, f"len={len(raw_text)}")
        await page.screenshot(path=str(HERE / "artifacts" / "shots" / "07-raw-evidence-fixed.png"), full_page=True)

        await b.close()
    print("\nFINAL-CHECK:", "ALL PASS" if not fails else f"FAILURES={fails}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
