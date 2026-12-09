# 环境监测记录

登记流域监测点位与水质分析数据，管理样品流转与超标报警，生成监测月报。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 监测站点 | `station` | 监测站点 | 站点编号、所属流域、监测类型 |
| 水质记录 | `water` | 水质记录 | 采样点位、溶解氧值、浊度读数 |
| 噪声监测 | `noise` | 噪声监测 | 监测点位、分贝读数、监测时段 |
| 气体分析 | `air` | 气体分析 | 监测点位、二氧化硫、氮氧化物 |
| 土壤检测 | `soil` | 土壤检测 | 采样编号、有机质、重金属 |
| 巡查路径 | `patrol` | 巡查路径 | 起点编号、终点编号、路径长度 |
| 监测设备 | `device` | 监测设备 | 设备编号、校准日期、下次维护 |
| 分析报告 | `lab` | 分析报告 | 样本编号、检测指标、分析方法 |
| 现场照片 | `photo` | 现场照片 | 拍摄对象、拍摄时段、照片序号 |
| 流量测定 | `flow` | 流量测定 | 断面编号、流速读数、过流面积 |
| 浮游生物 | `plankton` | 浮游生物 | 采样编号、优势种群、密度计数 |
| 底泥记录 | `sediment` | 底泥记录 | 断面编号、泥层厚度、有机质值 |
| 超标报警 | `alert` | 超标报警 | 监测项目、超标倍数、通知对象 |
| 样品流转 | `transfer` | 样品流转 | 样品编号、接收单位、送样日期 |
| 标样核查 | `calibration` | 标样核查 | 标样编号、标样浓度、核查结果 |
| 监测月报 | `monthly` | 监测月报 | 统计月份、流域名称、达标率 |
| 班次交班 | `handover` | 班次交班 | 交班人员、接班人员、待办事项 |
| 数据审核 | `audit` | 数据审核 | 审核编号、审核结论、审核日期 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `enviro-monitor-desk:entries` 这一项，或调用 `resetModule(模块)`。

## 保存中断后的台账恢复

主台账是 `enviro-monitor-desk:entries` 这一个 JSON 地图。若某次保存（典型场景：
标样核查写入到报文末尾被截断）导致整段 JSON 无法解析，旧逻辑会用示例数据覆盖主键，
使截断点之前已完整落盘的样品流转（如 `TRANS-RECOVER-51`）一并丢失、刷新后仍只剩样例。

现在的恢复链路（`frontend/src/recovery/`）：

1. `data/local-store.ts` 解析失败时不再覆盖主键，而是调用宽容抢救扫描器
   （`recovery/salvage.ts`），按字符串感知方式取出各模块数组中完整的原登记行，
   未闭合尾部作为残片保留。
2. `recovery/recovery-store.ts` 把**原始损坏报文**原样存入
   `enviro-monitor-desk:entries:recovery-evidence` 证据键（可回查实际保存的原流转），
   以报文哈希生成确定性事件号并写 `...:recovery-journal`；愈合后的合法台账立即回写主键，
   刷新后保持恢复结果。同一报文在两个标签页同时恢复也收敛到同一份台账。
3. 恢复出的流转与核查按原编号（如 `TRANS-RECOVER-51` ↔ `CALI-RECOVER-51`、
   样品 `SAMPLE-RECOVER-51`）互链并同步标样核查待办；编号全程保留，
   并发办理由 Web Locks + localStorage 锁与“按原编号查重”保证不会再次编号。
4. 残缺核查只物化为**草稿**，绝不凭异常留存生成已办结结果；接班人有两条入口：
   - 「恢复流转并继续补办核查」：从原流转进入，在标样核查页用「补办核查」补录真实
     浓度/结果后提交，再按真实结果触发报警（同一核查幂等只生成一条报警）；
   - 「仅留存为可查依据」：原登记带 `evidence-hold` 标记保留在列表中可查，
     通用办理动作在数据层与界面同时锁定；确认核查关系后才恢复办理资格。
5. 恢复面板 `RecoveryPanel.vue`、补办弹窗 `SupplementCalModal.vue` 与独立页面
   `/recovery`（`views/RecoveryView.vue`，侧边栏「台账恢复」）都是 Vite 懒加载 chunk；
   打开健康完整台账时不会请求这些恢复专用页面资源。
6. 浏览器验收挂钩：`window.__ENVIRO_RECOVERY__` 提供 `getStatus()`、
   `unrecoveredTransferCodes()`、`resumeTransfer()`、`hold()`、`confirmRelation()`、
   `submitSupplement()`、`getRawEvidence()`。

验证：`cd frontend && npm test`（含 `src/__tests__/recovery.test.ts`）、
`npm run build`；真实 Chromium 生产构建 E2E 与验收方接法模拟在
`/workspace/verify/`（运行 `bash /workspace/verify/run_verification.sh`，
详见 `/workspace/verify/README.md`）。
