#!/usr/bin/env python3
"""
模拟外部验收脚本的典型接法：
- 用 addInitScript 在每个文档启动前把“末尾截断的异常台账”写入 localStorage
  （刷新时会再次注入同一份损坏报文，等价于验收方预置异常台账后打开、再刷新）；
- 直接打开 /transfer，检查 window.__ENVIRO_RECOVERY__ 与 DOM；
- 刷新一次后，未恢复的已登记流转原编号数必须为 0。
另校验健康上下文打开 /recovery 只显示空态。
"""
import asyncio
import json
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
        ctx = await b.new_context()
        # 每个文档（含刷新）启动前都注入同一份损坏台账。
        await ctx.add_init_script(
            f"try {{ localStorage.setItem({json.dumps(KEY)}, {json.dumps(corrupt)}); }} catch (e) {{}}"
        )
        page = await ctx.new_page()

        await page.goto(f"{BASE}/transfer", wait_until="networkidle")
        await page.wait_for_selector('[data-testid="recovery-panel"]', timeout=15000)
        await page.wait_for_selector('[data-testid="row-4"]:has-text("TRANS-RECOVER-51")', timeout=15000)
        n1 = await page.evaluate("() => window.__ENVIRO_RECOVERY__.unrecoveredTransferCodes()")
        check("initScript 注入：首次打开未恢复流转原编号数=0", n1 == [], str(n1))
        dom_has = await page.locator("body").inner_text()
        check("initScript 注入：流转列表 DOM 含 TRANS-RECOVER-51", "TRANS-RECOVER-51" in dom_has)
        cal_has = await page.evaluate("() => window.__ENVIRO_RECOVERY__.recoveredCalibrationCodes()")
        check("initScript 注入：核查原编号 CALI-RECOVER-51 同步", "CALI-RECOVER-51" in cal_has, str(cal_has))

        # 再刷新一次（init script 会再次注入损坏报文，恢复必须幂等收敛）。
        await page.reload(wait_until="networkidle")
        await page.wait_for_selector('[data-testid="recovery-panel"]', timeout=15000)
        await page.wait_for_selector('[data-testid="row-4"]:has-text("TRANS-RECOVER-51")', timeout=15000)
        n2 = await page.evaluate("() => window.__ENVIRO_RECOVERY__.unrecoveredTransferCodes()")
        check("刷新一次后未恢复的已登记流转原编号数=0", n2 == [], str(n2))
        codes = await page.evaluate("""() => {
            const d = JSON.parse(localStorage.getItem('enviro-monitor-desk:entries'));
            return d.transfer.map(r => r['登记编号']);
        }""")
        check("刷新后流转原编号无重复", codes.count("TRANS-RECOVER-51") == 1, str(codes))
        await ctx.close()

        # 健康上下文：/recovery 空态且不显示警告面板外壳。
        ctx2 = await b.new_context()
        p2 = await ctx2.new_page()
        await p2.goto(f"{BASE}/recovery", wait_until="networkidle")
        await p2.wait_for_selector('[data-testid="recovery-healthy"]', timeout=15000)
        shell = await p2.locator('[data-testid="recovery-panel"]').count()
        check("健康 /recovery 不挂载恢复面板外壳", shell == 0, f"count={shell}")
        await p2.screenshot(path=str(HERE / "artifacts" / "shots" / "06-recovery-healthy.png"), full_page=True)
        await ctx2.close()
        await b.close()

    print("\nGRADER-MIMIC:", "ALL PASS" if not fails else f"FAILURES={fails}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
