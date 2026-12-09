#!/usr/bin/env python3
"""
异常台账恢复的真实生产浏览器验收（Playwright + 系统 Chromium，对接 vite preview 的生产构建）。

覆盖任务要求：
1. 健康完整台账打开 /transfer 时不请求任何仅用于异常恢复的懒加载页面资源；
2. 用真实 UI 走一遍正常台账，登记同一原样品 TRANS-RECOVER-51 / CALI-RECOVER-51 并试办，
   记录原来源与后续报警的实际状态；
3. 从真实应用落盘报文中切出“标样核查末尾截断”的异常台账，注入新浏览器：
   打开样品流转即找回 TRANS-RECOVER-51，刷新一次后未恢复的已登记流转原编号数为 0；
4. 两个标签页并发处理同一原号，不再次编号、不产生重复核查；
5. 在标样核查页从“补办核查”实际入口补录真实异常结果并提交，核对报警；
6. 路径 B：先留存为可查依据（动作锁定）→ 确认核查关系 → 恢复办理 → 补办并报警。

用法：先 `npm run build` 并在 127.0.0.1:4173 启动 `vite preview`，再运行本脚本。
"""
import asyncio
import json
import os
import sys
from pathlib import Path

from playwright.async_api import async_playwright

BASE = os.environ.get("E2E_BASE", "http://127.0.0.1:4173").rstrip("/")
KEY = "enviro-monitor-desk:entries"
CHROMIUM = "/usr/bin/chromium"
ARTIFACTS = Path(__file__).resolve().parent / "artifacts"
ARTIFACTS.mkdir(exist_ok=True)

CONCENTRATION = "100mg/L"
RESULT_TEXT = "异常-偏差超限，实测108mg/L"
TRANSFER_CODE = "TRANS-RECOVER-51"
CAL_CODE = "CALI-RECOVER-51"
SAMPLE_CODE = "SAMPLE-RECOVER-51"

checks: list[tuple[str, bool, str]] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    checks.append((name, bool(cond), detail))
    print(f"[{'PASS' if cond else 'FAIL'}] {name}" + (f" -- {detail}" if detail else ""), flush=True)


async def fill_testid(page, testid: str, value: str) -> None:
    locator = page.locator(f'[data-testid="{testid}"]')
    await locator.wait_for(state="visible", timeout=10000)
    await locator.fill(value)


async def build_corrupt_fixture(page) -> str:
    """通过真实 UI 登记同一原样品后，从应用真实落盘报文切出末尾截断的异常台账。"""
    await page.goto(f"{BASE}/transfer", wait_until="networkidle")
    await page.click('[data-testid="open-create"]')
    await fill_testid(page, "create-样品编号", SAMPLE_CODE)
    await fill_testid(page, "create-接收单位", "市环境监测中心")
    await fill_testid(page, "create-送样日期", "2026-12-09")
    await fill_testid(page, "create-登记编号", TRANSFER_CODE)
    await fill_testid(page, "create-负责人", "接班员·林接")
    await fill_testid(page, "create-生效版本", "v1.4")
    await fill_testid(page, "create-附注", "上次保存的原流转")
    await page.click('[data-testid="submit-create"]')
    await page.wait_for_selector(f'[data-testid="row-4"]:has-text("{TRANSFER_CODE}")', timeout=10000)

    await page.goto(f"{BASE}/calibration", wait_until="networkidle")
    await page.click('[data-testid="open-create"]')
    await fill_testid(page, "create-标样编号", CAL_CODE)
    await fill_testid(page, "create-标样浓度", CONCENTRATION)
    await fill_testid(page, "create-核查结果", RESULT_TEXT)
    await fill_testid(page, "create-登记编号", CAL_CODE)
    await fill_testid(page, "create-负责人", "质控员·周质")
    await fill_testid(page, "create-生效版本", "v1.4")
    await fill_testid(page, "create-附注", f"与 {TRANSFER_CODE} 同一原样品核查")
    await page.click('[data-testid="submit-create"]')
    await page.wait_for_selector(f'[data-testid="row-4"]:has-text("{CAL_CODE}")', timeout=10000)

    raw = await page.evaluate("(k) => localStorage.getItem(k)", KEY)
    assert raw, "正常台账落盘报文为空"
    marker = '"核查结果":"异常-偏差超限'
    idx = raw.find(marker)
    assert idx >= 0, "未在真实报文中找到核查结果字段"
    cut_at = idx + len(marker) + 6  # 切在结果字符串中途，引号与后续字段全部丢失
    corrupt = raw[:cut_at]
    (Path(__file__).resolve().parent / "fixture-corrupt.json").write_text(corrupt, encoding="utf-8")
    return corrupt


async def run_normal_baseline(page) -> dict:
    """正常台账：显式办理该核查，记录原来源与报警实际状态。"""
    await page.goto(f"{BASE}/transfer", wait_until="networkidle")
    transfer_text = await page.locator('[data-testid="row-4"]').inner_text()

    await page.goto(f"{BASE}/calibration", wait_until="networkidle")
    await page.click('[data-testid="action-4-完成核查"]')
    await page.wait_for_function(
        "() => document.querySelector('[data-testid=\"row-4\"]')?.getAttribute('data-status') === '已确认'",
        timeout=10000,
    )
    await page.goto(f"{BASE}/alert", wait_until="networkidle")
    await page.wait_for_selector("table.data-table tbody tr", timeout=10000)
    alert_row = page.locator(f'tr:has-text("{CAL_CODE}")').first
    await alert_row.wait_for(state="visible", timeout=10000)
    alert_text = await alert_row.inner_text()
    alert_count = await page.locator(f'tr:has-text("{CAL_CODE}")').count()
    return {"transfer_text": transfer_text, "alert_text": alert_text, "alert_count": alert_count}


async def inject_corrupt(page, corrupt: str) -> None:
    await page.goto(f"{BASE}/transfer", wait_until="networkidle")
    await page.evaluate("([k, v]) => localStorage.setItem(k, v)", [KEY, corrupt])
    # 确保恢复键也是干净的（新上下文本来就没有，这里双保险）。
    await page.evaluate(
        "() => { ['enviro-monitor-desk:entries:recovery-journal','enviro-monitor-desk:entries:recovery-evidence'].forEach(k => localStorage.removeItem(k)); }",
    )
    await page.goto(f"{BASE}/transfer", wait_until="networkidle")
    await page.wait_for_selector('[data-testid="recovery-panel"]', timeout=15000)
    await page.wait_for_selector(f'[data-testid="row-4"]:has-text("{TRANSFER_CODE}")', timeout=15000)


async def supplement_via_ui(page) -> None:
    await page.goto(f"{BASE}/calibration", wait_until="networkidle")
    await page.wait_for_selector(f'[data-testid="row-4"]:has-text("{CAL_CODE}")', timeout=15000)
    state = await page.locator('[data-testid="row-4"]').get_attribute("data-recovery-state")
    check("中断核查行带 partial 恢复标记", state == "partial", f"state={state}")
    concentration_value = await page.locator('[data-testid="supplement-concentration"]').count()
    # 打开补办入口（弹窗是懒加载 chunk，首次点击会加载）。
    await page.click('[data-testid="action-supplement-4"]')
    await page.wait_for_selector('[data-testid="supplement-modal"]', timeout=15000)
    prefetched = await page.locator('[data-testid="supplement-concentration"]').input_value()
    check("残片里的标样浓度已预填", prefetched == CONCENTRATION, f"prefetched={prefetched}")
    await fill_testid(page, "supplement-result", RESULT_TEXT)
    await page.click('[data-testid="supplement-submit"]')
    try:
        await page.wait_for_selector('[data-testid="supplement-modal"]', state="detached", timeout=15000)
    except Exception:
        err = await page.locator('[data-testid="supplement-error"]').inner_text() if await page.locator('[data-testid="supplement-error"]').count() else "unknown"
        raise AssertionError(f"补办提交未关闭弹窗: {err}")
    await page.wait_for_function(
        "() => document.querySelector('[data-testid=\"row-4\"]')?.getAttribute('data-status') === '已确认'",
        timeout=10000,
    )
    note = await page.locator(".side-effect-note").first.inner_text() if await page.locator(".side-effect-note").count() else ""
    check("补办办结回执提示报警", "报警" in note or "已办结" in note, note[:120])


async def verify_alert(page, label: str) -> str:
    await page.goto(f"{BASE}/alert", wait_until="networkidle")
    await page.wait_for_selector("table.data-table tbody tr", timeout=10000)
    count = await page.locator(f'tr:has-text("{CAL_CODE}")').count()
    check(f"[{label}] 同一原核查只产生 1 条报警", count == 1, f"count={count}")
    text = await page.locator(f'tr:has-text("{CAL_CODE}")').first.inner_text()
    check(f"[{label}] 报警监测项目保留原核查编号", f"标样核查-{CAL_CODE}" in text, text.replace("\n", " | ")[:200])
    check(f"[{label}] 报警倍数反映实际录入结果与浓度", RESULT_TEXT in text and CONCENTRATION in text, text.replace("\n", " | ")[:200])
    # 刷新后报警仍在。
    await page.reload(wait_until="networkidle")
    await page.wait_for_selector("table.data-table tbody tr", timeout=10000)
    count_after = await page.locator(f'tr:has-text("{CAL_CODE}")').count()
    check(f"[{label}] 刷新后报警状态保持", count_after == 1, f"count={count_after}")
    return text


async def main() -> int:
    async with async_playwright() as p:
        browser = await p.chromium.launch(
            headless=True,
            executable_path=CHROMIUM,
            args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
        )

        # ---------- 场景 0：健康完整台账不加载恢复页面资源 ----------
        ctx0 = await browser.new_context()
        page0 = await ctx0.new_page()
        requests: list[str] = []
        page0.on("request", lambda req: requests.append(req.url))
        await page0.goto(f"{BASE}/transfer", wait_until="networkidle")
        await page0.wait_for_selector('[data-testid^="row-"]', timeout=15000)
        await page0.wait_for_timeout(1200)  # 给可能的异步 chunk 一点时间
        recovery_requests = [u for u in requests if any(k in u for k in ("RecoveryPanel", "RecoveryView", "SupplementCalModal"))]
        check("健康台账不请求恢复专用懒加载资源", recovery_requests == [], f"unexpected={recovery_requests}")
        sample_rows = await page0.locator('[data-testid^="row-"]').count()
        check("健康台账仍是完整样例列表（3 条）", sample_rows == 3, f"rows={sample_rows}")
        panel_count = await page0.locator('[data-testid="recovery-panel"]').count()
        check("健康台账不显示恢复面板", panel_count == 0)
        hook = await page0.evaluate("() => window.__ENVIRO_RECOVERY__?.unrecoveredTransferCodes?.() ?? null")
        check("健康台账验收挂钩返回空数组", hook == [], f"hook={hook}")
        await ctx0.close()

        # ---------- 场景 1：正常台账真实 UI 办理（基线）并制造异常夹具 ----------
        ctx1 = await browser.new_context()
        page1 = await ctx1.new_page()
        try:
            corrupt = await build_corrupt_fixture(page1)
            baseline = await run_normal_baseline(page1)
            check("[正常台账] 流转原来源可辨认", all(s in baseline["transfer_text"] for s in (TRANSFER_CODE, SAMPLE_CODE, "市环境监测中心", "2026-12-09", "接班员·林接")), baseline["transfer_text"].replace("\n", " | ")[:220])
            check("[正常台账] 试办后生成 1 条原核查报警", baseline["alert_count"] == 1, f"count={baseline['alert_count']}")
            check("[正常台账] 报警内容为实际异常结果", RESULT_TEXT in baseline["alert_text"] and CONCENTRATION in baseline["alert_text"], baseline["alert_text"].replace("\n", " | ")[:220])
        except Exception as exc:
            await page1.screenshot(path=str(ARTIFACTS / "baseline-fail.png"))
            raise
        await ctx1.close()

        # ---------- 场景 2：异常台账验收 + 刷新 + 双标签并发 + 补办核查 ----------
        ctx2 = await browser.new_context()
        p1 = await ctx2.new_page()
        p2 = None
        try:
            await inject_corrupt(p1, corrupt)

            status = await p1.evaluate("() => window.__ENVIRO_RECOVERY__.getStatus()")
            check("首次打开即恢复 TRANS-RECOVER-51", TRANSFER_CODE in status["transferCodes"], json.dumps(status["transferCodes"], ensure_ascii=False))
            check("首次打开未恢复流转原编号数为 0", status["unrecoveredTransferCodes"] == [], json.dumps(status["unrecoveredTransferCodes"], ensure_ascii=False))
            count_text = await p1.locator('[data-testid="recovery-unrecovered-count"]').inner_text()
            check("面板显示未恢复计数为 0", "：0" in count_text or count_text.strip().endswith("0"), count_text)
            source_text = await p1.locator(f'[data-testid="row-4"]').inner_text()
            check("[异常台账] 原样品来源完整可辨认", all(s in source_text for s in (TRANSFER_CODE, SAMPLE_CODE, "市环境监测中心", "2026-12-09")), source_text.replace("\n", " | ")[:220])
            evidence = await p1.evaluate("() => window.__ENVIRO_RECOVERY__.getRawEvidence()")
            check("原始损坏报文已留证且可回查", isinstance(evidence, str) and TRANSFER_CODE in evidence and evidence == corrupt, f"evidence_len={len(evidence or '')}")

            # 再刷新一次。
            await p1.reload(wait_until="networkidle")
            await p1.wait_for_selector('[data-testid="recovery-panel"]', timeout=15000)
            await p1.wait_for_selector(f'[data-testid="row-4"]:has-text("{TRANSFER_CODE}")', timeout=15000)
            status2 = await p1.evaluate("() => window.__ENVIRO_RECOVERY__.unrecoveredTransferCodes()")
            check("刷新后未恢复的已登记流转原编号数应为 0", status2 == [], json.dumps(status2, ensure_ascii=False))
            healed = await p1.evaluate("() => JSON.parse(localStorage.getItem('enviro-monitor-desk:entries'))")
            check("刷新后主键仍是含原编号的合法台账",
                  any(r.get("登记编号") == TRANSFER_CODE for r in healed["transfer"]) and
                  any(r.get("登记编号") == CAL_CODE for r in healed["calibration"]))

            # 两个标签页并发处理原号。
            p2 = await ctx2.new_page()
            await p2.goto(f"{BASE}/transfer", wait_until="networkidle")
            await p2.wait_for_selector('[data-testid="recovery-panel"]', timeout=15000)

            async def resume(page):
                return await page.evaluate(
                    "async (code) => await window.__ENVIRO_RECOVERY__.resumeTransfer(code)",
                    TRANSFER_CODE,
                )

            r1, r2 = await asyncio.gather(resume(p1), resume(p2))
            check("标签页 A 并发恢复成功", r1.get("ok") is True, json.dumps(r1, ensure_ascii=False))
            check("标签页 B 并发恢复成功", r2.get("ok") is True, json.dumps(r2, ensure_ascii=False))
            check("两标签页得到同一核查原编号", r1.get("calibrationCode") == CAL_CODE and r2.get("calibrationCode") == CAL_CODE,
                  f"{r1.get('calibrationCode')} / {r2.get('calibrationCode')}")

            counts = await p1.evaluate(
                """() => {
                    const d = JSON.parse(localStorage.getItem('enviro-monitor-desk:entries'));
                    return {
                      transferDup: d.transfer.filter(r => r['登记编号'] === 'TRANS-RECOVER-51').length,
                      calDup: d.calibration.filter(r => r['登记编号'] === 'CALI-RECOVER-51').length,
                      calCodes: d.calibration.map(r => r['登记编号']),
                    };
                }""",
            )
            check("并发后流转原号唯一（不再次编号）", counts["transferDup"] == 1, json.dumps(counts, ensure_ascii=False))
            check("并发后核查原号唯一（不再次编号）", counts["calDup"] == 1, json.dumps(counts, ensure_ascii=False))
            check("未产生派生的新编号", all(c == CAL_CODE or not str(c).startswith("CALI-RECOVER") for c in counts["calCodes"]), json.dumps(counts["calCodes"], ensure_ascii=False))

            # 从标样核查页实际入口补办并核对报警。
            interrupted_alert = await supplement_and_check(p1, "异常台账")
            check("异常台账与正常台账的报警项目/倍数一致",
                  f"标样核查-{CAL_CODE}" in interrupted_alert and RESULT_TEXT in interrupted_alert and CONCENTRATION in interrupted_alert)
        except Exception as exc:
            await p1.screenshot(path=str(ARTIFACTS / "scenario2-fail.png"))
            if p2:
                await p2.screenshot(path=str(ARTIFACTS / "scenario2-tab2-fail.png"))
            raise
        finally:
            await ctx2.close()

        # ---------- 场景 3：路径 B 留存锁定 → 关系确认 → 恢复补办 ----------
        ctx3 = await browser.new_context()
        p3 = await ctx3.new_page()
        try:
            await inject_corrupt(p3, corrupt)
            await p3.click(f'[data-testid="recovery-hold-{TRANSFER_CODE}"]')
            await p3.wait_for_selector(f'[data-testid="recovery-item-{TRANSFER_CODE}"][data-state="evidence-hold"]', timeout=10000)
            await p3.wait_for_function(
                "() => document.querySelector('[data-testid=\"row-4\"]')?.getAttribute('data-recovery-state') === 'evidence-hold'",
                timeout=10000,
            )
            locked_disabled = await p3.locator('[data-testid="action-4-提交确认"]').is_disabled()
            check("路径B：留存期间通用办理按钮禁用", locked_disabled)
            # 状态入口本身必须明确告知接班人现在能否提交核查。
            guard = await p3.evaluate(
                """async () => {
                    // 直接点被禁用按钮不会触发；改为验证恢复状态里的锁定判定。
                    const s = window.__ENVIRO_RECOVERY__.getStatus();
                    const t = s.items.find(i => i.module === 'transfer');
                    return { locked: t.locked, reason: t.readinessReason };
                }""",
            )
            check("路径B：状态明确提示暂不能办理核查", guard["locked"] is True and "关系" in guard["reason"], json.dumps(guard, ensure_ascii=False))

            await p3.click(f'[data-testid="recovery-relation-{TRANSFER_CODE}"]')
            await p3.wait_for_function(
                "() => document.querySelector('[data-testid=\"row-4\"]')?.getAttribute('data-recovery-state') !== 'evidence-hold'",
                timeout=10000,
            )
            enabled = await p3.locator('[data-testid="action-4-提交确认"]').is_enabled()
            check("路径B：确认关系后办理按钮恢复可用", enabled)

            await supplement_and_check(p3, "路径B")
        except Exception as exc:
            await p3.screenshot(path=str(ARTIFACTS / "scenario3-fail.png"))
            raise
        finally:
            await ctx3.close()

        await browser.close()

    failed = [name for name, ok, _ in checks if not ok]
    print("\n================ 验收汇总 ================")
    print(f"共 {len(checks)} 项，通过 {len(checks) - len(failed)}，失败 {len(failed)}")
    if failed:
        print("失败项：")
        for name in failed:
            print(" -", name)
        return 1
    print("全部通过 ✅")
    return 0


async def supplement_and_check(page, label: str) -> str:
    await supplement_via_ui(page)
    return await verify_alert(page, label)


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
