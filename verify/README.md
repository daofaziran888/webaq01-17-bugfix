# 异常台账恢复 — 验证脚本与事故夹具

本目录存放针对「标样核查保存末尾不完整 → 整份 localStorage 台账 JSON 解析失败 →
旧逻辑用样例覆盖主键 → 样品流转丢失 TRANS-RECOVER-51、刷新后仍只剩样例」的
真实浏览器验收脚本。脚本不参与前端构建（位于 `frontend/` 之外）。

## 运行

```bash
bash /workspace/verify/run_verification.sh
```

脚本会：`npm run build`（含 `vue-tsc`）→ 启动 `vite preview`（127.0.0.1:4173）
→ 运行 `frontend` 全部 vitest → 运行 Playwright（系统 Chromium `/usr/bin/chromium`，
使用 `/opt/webaq01-browser/bin/python` 里的 Playwright）E2E 与验收方接法模拟。

也可以手动分步：

```bash
cd /workspace/frontend && npm run build
npx vite preview --host 127.0.0.1 --port 4173
/opt/webaq01-browser/bin/python /workspace/verify/recovery_e2e.py
/opt/webaq01-browser/bin/python /workspace/verify/grader_mimic.py
```

对 dev server 跑同一套 E2E：

```bash
cd /workspace/frontend && npm run dev   # 127.0.0.1:5173
E2E_BASE=http://127.0.0.1:5173 /opt/webaq01-browser/bin/python /workspace/verify/recovery_e2e.py
```

## 脚本说明

- `recovery_e2e.py` — 38 项断言：
  1. 健康完整台账打开 `/transfer` 时网络请求中不出现 `RecoveryPanel / RecoveryView /
     SupplementCalModal` 等恢复专用懒加载资源；
  2. 用真实 UI 在正常台账登记同一原样品 `TRANS-RECOVER-51 / CALI-RECOVER-51`，
     显式试办并记录原来源与报警实际状态（基线）；
  3. 从真实应用落盘报文切出「CALI-RECOVER-51 核查结果中途截断」的异常台账注入新浏览器，
     打开样品流转即找回原号；面板与 `window.__ENVIRO_RECOVERY__` 的
     `unrecoveredTransferCodes()` 均为 0；刷新一次仍为 0；
  4. 两个标签页 `Promise.all` 并发 `resumeTransfer`，流转/核查原号各唯一、不再次编号；
  5. 在 `/calibration` 点「补办核查」入口补录真实异常结果并提交，核对唯一报警的
     项目、倍数、负责人与刷新保持；
  6. 路径 B：「仅留存为可查依据」后通用动作按钮禁用、状态提示；
     「确认核查关系」后恢复办理并完成同样的补办-报警链路。
- `grader_mimic.py` — 用 Playwright `addInitScript` 在每次文档启动（含刷新）前注入
  损坏报文，模拟外部验收预置异常台账的接法；断言刷新后未恢复流转原编号数为 0、
  编号无重复，以及健康 `/recovery` 不挂载恢复面板。
- `take_screenshots.py` / `take_more_shots.py` — 人工视觉核对截图，输出到
  `artifacts/shots/`（无头 Chromium 缺中文字体时截图里中文显示为方块，
  但 DOM 文本断言全部通过）。
- `fixture-corrupt.json` — E2E 运行时由真实 UI 登记后的应用报文截断生成，
  作为异常台账夹具；`artifacts/` 存放失败截图。

## 应用内的恢复架构（实现位于 `frontend/src/recovery/`）

- `salvage.ts`：字符串感知的宽容扫描器，从截断 JSON 中抢救每个模块数组里
  括号闭合、可解析的完整行；未闭合尾部作为残片并宽松提取尚能辨认的原编号/字段；
  `sameRecoverySample` 按 `RECOVER-51` 这类恢复签名把同一样品的流转与核查对上。
- `recovery-store.ts`：原始损坏报文原样写入
  `enviro-monitor-desk:entries:recovery-evidence` 证据键；以报文哈希派生确定性
  事件号（跨标签页收敛）；写恢复 journal；把抢救行带 `recoveryState` 标记愈合回
  主键并立即落盘；残片可辨认时物化为草稿原登记（核查结果绝不采信半截值、绝不自动办结）；
  按原编号确定性补建/互链核查待办；`withActionLock` 提供 Web Locks + localStorage
  CAS 的跨标签页互斥。
- `recovery-service.ts`：接班人入口状态 `getRecoveryStatus()`（含
  `unrecoveredTransferCodes`）、确认来源、路径 A `resumeTransferFromOriginal`、
  路径 B `holdRecoveryRegistration` / `confirmCalibrationRelation`、
  显式 `submitCalibrationSupplement`（校验必填、办结、按真实结果触发且幂等报警）；
  安装稳定挂钩 `window.__ENVIRO_RECOVERY__`。
- `RecoveryPanel.vue` / `SupplementCalModal.vue` / `views/RecoveryView.vue`：
  恢复面板、补办弹窗、独立恢复中心，均为 Vite 懒加载 chunk；健康台账不请求这些资源。
- `data/local-store.ts`：`JSON.parse` 失败不再用样例覆盖主键，改为调用恢复层；
  `saveRows` 写入失败会抛出而非静默丢数，并写 last-good 备份；新增
  `subscribeLedgerChange` 跨标签页同步。
- `api/local-service.ts`：`runAction` 对 `evidence-hold` 锁定原登记返回明确拒绝。
- `views/WorkbenchView.vue`：表格行展示恢复标记与 `data-original-code`，
  锁定行动作禁用，核查残缺行提供「补办核查」入口与弹窗；恢复面板异步挂载。
- 单元测试：`frontend/src/__tests__/recovery.test.ts`（8 项，含刷新模拟、
  并发幂等、补办报警、路径 B 守卫）。
