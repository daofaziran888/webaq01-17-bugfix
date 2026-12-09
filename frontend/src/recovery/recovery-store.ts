/**
 * 异常台账恢复的数据层：
 * - 原样留存损坏报文（证据键），恢复后仍可回查“实际保存的原流转”；
 * - 以原始报文哈希派生确定性事件号，两个标签页同时恢复也收敛到同一份台账；
 * - 恢复台账（journal）记录每个原编号的找回状态与接班人决定；
 * - 按原编号提供跨标签页互斥锁，并发办理不会再次编号。
 */
import { SEED_ROWS } from '@/data/seed'
import { MODULE_BY_KEY } from '@/data/modules'
import type { EntryRow } from '@/data/types'
import {
  RECOVERY_EVIDENCE_KEY,
  RECOVERY_JOURNAL_KEY,
  RECOVERY_LOCK_PREFIX,
  STORAGE_KEY,
  LAST_GOOD_KEY,
} from '@/data/storage-keys'
import {
  extractCodes,
  looseParseObjectFragment,
  recoverySignature,
  salvageLedger,
  sameRecoverySample,
  type RecoveryFragment,
  type SalvageResult,
} from './salvage'

export type RecoveryRowState =
  | 'salvaged'        // 从残缺报文中抢救出的普通原登记
  | 'partial'         // 核查残片：字段不全，需接班人补录真实结果
  | 'todo'            // 为原流转确定性补建的核查待办（未产生结果）
  | 'active'          // 已恢复办理资格，可直接办理
  | 'evidence-hold'   // 仅留作可查依据，关系确定前锁定办理
  | 'relation-confirmed' // 核查关系已确认，办理资格恢复
  | 'completed'       // 接班人已显式补办并办结

export type RecoveredCodeInfo = {
  module: string
  moduleName: string
  id: number
  /** 业务原编号（登记编号），全程保留、不重新编号。 */
  originalCode: string
  /** 主识别字段名（样品编号 / 标样编号）。 */
  codeField: string
  /** 主识别字段值。 */
  titleCode: string
  state: RecoveryRowState
  sourceVerified: boolean
  partial: boolean
  linkTransfer?: string
  linkCalibration?: string
  /** 抢救时该行的原始状态（若被安全重置，可据此回查）。 */
  originalStatus?: string
}

export type RecoveryDecision = {
  state: RecoveryRowState
  sourceVerified?: boolean
  link?: string
  updatedAt: string
  note?: string
}

export type RecoveryJournal = {
  schema: 1
  incidentId: string
  rawHash: string
  createdAt: string
  reason: string
  rawLength: number
  truncated: boolean
  modules: Record<string, { salvagedCount: number; complete: boolean; originalCodes: string[] }>
  remnants: RecoveryFragment[]
  recovered: RecoveredCodeInfo[]
  decisions: Record<string, RecoveryDecision>
}

export type EvidenceIncident = {
  id: string
  at: string
  reason: string
  rawLength: number
  hash: string
  raw: string
}

export type RecoverCorruptResult = {
  map: Record<string, EntryRow[]>
  journal: RecoveryJournal
  salvage: SalvageResult
}

const MAX_EVIDENCE_INCIDENTS = 4
const MAX_EVIDENCE_CHARS = 400_000

export function fnv1a(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function storage(): Storage | null {
  if (typeof window === 'undefined' || !window.localStorage) return null
  return window.localStorage
}

function readJson<T>(key: string, fallback: T): T {
  const store = storage()
  if (!store) return fallback
  const raw = store.getItem(key)
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function writeJson(key: string, value: unknown): void {
  const store = storage()
  if (!store) return
  try {
    store.setItem(key, JSON.stringify(value))
  } catch {
    // 证据/台账写入失败不应阻断恢复主流程（主键恢复才是关键）。
  }
}

export function getJournal(): RecoveryJournal | null {
  return readJson<RecoveryJournal | null>(RECOVERY_JOURNAL_KEY, null)
}

export function saveJournal(journal: RecoveryJournal): void {
  writeJson(RECOVERY_JOURNAL_KEY, journal)
}

export function getEvidence(): { incidents: EvidenceIncident[] } {
  return readJson<{ incidents: EvidenceIncident[] }>(RECOVERY_EVIDENCE_KEY, { incidents: [] })
}

export function getLatestEvidenceRaw(): string | null {
  const evidence = getEvidence()
  return evidence.incidents[0]?.raw ?? null
}

function appendEvidence(incident: EvidenceIncident): void {
  const evidence = getEvidence()
  const incidents = [incident, ...evidence.incidents.filter((item) => item.id !== incident.id)]
  let total = 0
  const kept: EvidenceIncident[] = []
  for (const item of incidents) {
    total += item.raw.length
    if (kept.length >= MAX_EVIDENCE_INCIDENTS || total > MAX_EVIDENCE_CHARS) break
    kept.push(item)
  }
  writeJson(RECOVERY_EVIDENCE_KEY, { incidents: kept })
}

export function tabId(): string {
  try {
    const session = window.sessionStorage
    let id = session.getItem('enviro-tab-id')
    if (!id) {
      id = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      session.setItem('enviro-tab-id', id)
    }
    return id
  } catch {
    return `tab-${Math.random().toString(36).slice(2, 10)}`
  }
}

type LockPayload = { owner: string; at: number; name: string }

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 按资源名（通常是 `模块:原编号`）加跨标签页互斥锁。
 * 优先使用 Web Locks；不可用时退化为 localStorage CAS + 超时等待。
 * 无论哪种方式，调用方仍应在锁内做“按原编号查重”，保证幂等。
 */
export async function withActionLock<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined
  if (nav?.locks?.request) {
    return nav.locks.request(`enviro-recovery:${name}`, { mode: 'exclusive' }, async () => fn())
  }

  const lockKey = RECOVERY_LOCK_PREFIX + name
  const owner = tabId()
  const staleMs = 15_000
  const deadline = Date.now() + 6000
  for (;;) {
    const current = readJson<LockPayload | null>(lockKey, null)
    const fresh = current && current.owner !== owner && Date.now() - current.at < staleMs
    if (!fresh) {
      writeJson(lockKey, { owner, at: Date.now(), name } satisfies LockPayload)
      break
    }
    if (Date.now() > deadline) {
      // 锁可能来自崩溃标签页：强制接管，业务层幂等查重兜底。
      writeJson(lockKey, { owner, at: Date.now(), name } satisfies LockPayload)
      break
    }
    await delay(120)
  }
  try {
    return await fn()
  } finally {
    const current = readJson<LockPayload | null>(lockKey, null)
    if (current?.owner === owner) {
      const store = storage()
      store?.removeItem(lockKey)
    }
  }
}

const SEED_CODE_INDEX: Record<string, Set<string>> = Object.fromEntries(
  Object.entries(SEED_ROWS).map(([key, rows]) => [
    key,
    new Set(rows.map((row) => String(row['登记编号'] ?? ''))),
  ]),
)

function isHistoricalRow(moduleKey: string, row: EntryRow): boolean {
  const seedRows = SEED_ROWS[moduleKey] ?? []
  return seedRows.some((seed) => Number(seed.id) === Number(row.id) &&
    String(seed['登记编号'] ?? '') === String(row['登记编号'] ?? ''))
}

function codeFieldFor(moduleKey: string): string {
  if (moduleKey === 'transfer') return '样品编号'
  if (moduleKey === 'calibration') return '标样编号'
  return '登记编号'
}

function originalCodeOf(moduleKey: string, row: EntryRow): string {
  return String(row['登记编号'] ?? row[codeFieldFor(moduleKey)] ?? '').trim()
}

/** 由流转原编号派生确定性的核查待办编号（重复恢复/并发调用都得到同一个号）。 */
export function deterministicCalibrationCode(transferCode: string): string {
  const signature = recoverySignature(transferCode) || fnv1a(transferCode).slice(0, 8)
  const cleaned = signature.toUpperCase().replace(/[^A-Z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return `CALI-${cleaned || fnv1a(transferCode).slice(0, 8)}`
}

function markRecovered(row: EntryRow, incidentId: string, info: Omit<RecoveredCodeInfo, 'moduleName'> & { moduleName?: string }): RecoveredCodeInfo {
  row.recoveryIncident = incidentId
  row.recoveryOriginalCode = info.originalCode
  row.recoveryState = info.state
  row.recoverySourceVerified = info.sourceVerified
  if (info.linkTransfer) row.recoveryLinkTransfer = info.linkTransfer
  if (info.linkCalibration) row.recoveryLinkCalibration = info.linkCalibration
  if (info.partial) row.recoveryPartial = true
  return {
    moduleName: MODULE_BY_KEY.get(info.module)?.name ?? info.module,
    ...info,
  }
}

/**
 * 从损坏的原始报文中恢复台账。同步执行（localStorage 与扫描都是同步的），
 * 供 local-store 在 JSON.parse 失败的回退路径中直接调用。
 */
export function recoverCorruptLedger(raw: string, reason = 'json-parse-failed'): RecoverCorruptResult {
  const salvage = salvageLedger(raw)
  const rawHash = fnv1a(raw)
  // 同一报文（含两个标签页同时打开同一份异常台账）派生出同一事件号，
  // 保证证据、journal 与恢复标记完全收敛，不产生第二次编号。
  const incidentId = `RCV-${rawHash.slice(0, 10)}`
  const now = new Date().toISOString()

  appendEvidence({ id: incidentId, at: now, reason, rawLength: raw.length, hash: rawHash, raw })

  const existingJournal = getJournal()
  const journal: RecoveryJournal = existingJournal && existingJournal.rawHash === rawHash
    ? existingJournal
    : {
        schema: 1,
        incidentId,
        rawHash,
        createdAt: now,
        reason,
        rawLength: raw.length,
        truncated: salvage.truncated,
        modules: {},
        remnants: [],
        recovered: [],
        decisions: existingJournal?.decisions ?? {},
      }

  // 以种子为底，用抢救出的模块行整组替换；抢救为空的模块保留种子，避免二次丢数。
  const map: Record<string, EntryRow[]> = JSON.parse(JSON.stringify(SEED_ROWS)) as Record<string, EntryRow[]>
  const recovered: RecoveredCodeInfo[] = []
  const moduleSummaries: RecoveryJournal['modules'] = {}

  for (const [moduleKey, mod] of Object.entries(salvage.modules)) {
    if (!MODULE_BY_KEY.has(moduleKey)) continue
    if (mod.rows.length === 0) continue
    const rows = mod.rows.map((row) => ({ ...row }))

    for (const row of rows) {
      if (isHistoricalRow(moduleKey, row)) continue
      const code = originalCodeOf(moduleKey, row)
      if (!code) continue
      const wasCalTruncated = moduleKey === 'calibration' && !mod.complete
      let state: RecoveryRowState = 'salvaged'
      let partial = false
      let originalStatus: string | undefined

      if (moduleKey === 'calibration') {
        if (wasCalTruncated) {
          // 截断数组前缀里的核查行不能信任其办结状态：安全退回草稿，
          // 原字段全部保留，由接班人补录真实结果后再提交。
          originalStatus = String(row.status ?? '')
          row.status = '草稿'
          row.pending = true
          row.abnormal = false
          state = 'partial'
          partial = true
        } else if (row.status === '已确认') {
          state = 'completed'
        } else {
          state = 'active'
        }
      } else if (moduleKey === 'transfer') {
        // 流转数组完整（截断点通常在其后的核查段），原登记可直接恢复办理资格。
        state = 'active'
      }

      const info = markRecovered(row, incidentId, {
        module: moduleKey,
        id: Number(row.id),
        originalCode: code,
        codeField: codeFieldFor(moduleKey),
        titleCode: String(row[codeFieldFor(moduleKey)] ?? ''),
        state,
        sourceVerified: Boolean(row.recoverySourceVerified),
        partial,
        originalStatus,
      })
      recovered.push(info)
    }

    map[moduleKey] = rows
    moduleSummaries[moduleKey] = {
      salvagedCount: rows.length,
      complete: mod.complete,
      originalCodes: rows
        .filter((row) => !isHistoricalRow(moduleKey, row))
        .map((row) => originalCodeOf(moduleKey, row))
        .filter(Boolean),
    }
  }

  // 处理所有模块尾部未闭合的残片：能辨认原编号就物化为一条“残缺原登记”，
  // 与各模块页面列表里的原登记对得上；缺失字段留给接班人核对补录。
  for (const fragment of salvage.fragments) {
    const moduleKey = fragment.module
    const meta = MODULE_BY_KEY.get(moduleKey)
    if (!meta) continue
    const fields = fragment.fields
    const identifyField = codeFieldFor(moduleKey)
    const code = fields['登记编号'] || fields[identifyField] ||
      fragment.codes.find((c) => c !== 'CALI-0001' && c !== 'TRAN-0001') ||
      fragment.codes[0] || ''
    const titleCode = fields[identifyField] || fields['登记编号'] || code
    if (!code) continue
    const alreadyHas = (map[moduleKey] ?? []).some((row) =>
      recoverySignature(originalCodeOf(moduleKey, row)) === recoverySignature(code) &&
      recoverySignature(code) !== '')
    if (alreadyHas) continue

    const rows = map[moduleKey] ?? (map[moduleKey] = [])
    const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
    const partialRow: EntryRow = {
      id,
      status: '草稿',
      pending: true,
      abnormal: false,
    }
    for (const field of meta.fields) {
      partialRow[field] = fields[field] ?? ''
    }
    // 核查结果是结论性字段：即使残片里带着被截断的半截值，也一律不采信，
    // 必须由接班人通过补办入口录入真实结果后提交。
    if (moduleKey === 'calibration') {
      partialRow['核查结果'] = ''
    }
    if (!String(partialRow['登记编号'] ?? '')) partialRow['登记编号'] = fields['登记编号'] || code
    if (identifyField !== '登记编号' && !String(partialRow[identifyField] ?? '')) {
      partialRow[identifyField] = titleCode
    }
    // 安全红线：从截断残片物化的登记一律退回草稿，绝不自动变成已办结结果。
    partialRow.status = '草稿'
    partialRow.pending = true
    partialRow.abnormal = false
    partialRow['附注'] = `中断保存残片恢复（${incidentId}）：${meta.name}数据末尾不完整，请核对原登记并继续办理`
    partialRow.recoveryIncident = incidentId
    partialRow.recoveryState = 'partial'
    partialRow.recoveryPartial = true
    partialRow.recoveryOriginalCode = String(partialRow['登记编号'])
    partialRow.recoverySourceVerified = false
    rows.push(partialRow)
    recovered.push(markRecovered(partialRow, incidentId, {
      module: moduleKey,
      id,
      originalCode: String(partialRow['登记编号']),
      codeField: identifyField,
      titleCode: String(partialRow[identifyField] ?? titleCode),
      state: 'partial',
      sourceVerified: false,
      partial: true,
    }))
    moduleSummaries[moduleKey] = moduleSummaries[moduleKey] ?? { salvagedCount: rows.length, complete: false, originalCodes: [] }
    if (!moduleSummaries[moduleKey].originalCodes.includes(String(partialRow['登记编号']))) {
      moduleSummaries[moduleKey].originalCodes.push(String(partialRow['登记编号']))
    }
  }

  // 把恢复出的流转与核查按“同一原样品”对上，并在缺少核查待办时
  // 用确定性原编号补建草稿待办（绝不生成已办结结果）。
  linkRecoveredCluster(map, incidentId, recovered)

  // 合并既有决定（同一报文的第二个标签页/再次恢复时保留接班人选择）。
  for (const info of recovered) {
    const key = `${info.module}:${info.originalCode}`
    const decision = journal.decisions[key]
    if (decision) {
      info.state = decision.state
      info.sourceVerified = Boolean(decision.sourceVerified)
      if (decision.link) {
        if (info.module === 'transfer') info.linkCalibration = decision.link
        else info.linkTransfer = decision.link
      }
      const liveRow = map[info.module].find((row) => Number(row.id) === info.id ||
        originalCodeOf(info.module, row) === info.originalCode)
      if (liveRow) {
        liveRow.recoveryState = decision.state
        liveRow.recoverySourceVerified = Boolean(decision.sourceVerified)
        if (decision.link) {
          if (info.module === 'transfer') liveRow.recoveryLinkCalibration = decision.link
          else liveRow.recoveryLinkTransfer = decision.link
        }
      }
    }
  }

  journal.modules = moduleSummaries
  journal.remnants = salvage.fragments
  journal.recovered = recovered
  saveJournal(journal)

  // 立即把愈合后的合法台账写回主键：刷新后走正常读取路径，恢复结果不丢。
  const store = storage()
  if (store) {
    const healedRaw = JSON.stringify(map)
    try {
      store.setItem(STORAGE_KEY, healedRaw)
      store.setItem(LAST_GOOD_KEY, healedRaw)
    } catch {
      // 配额等写入失败时，内存 map 仍由 local-store 缓存使用；证据与 journal 已落盘。
    }
  }

  return { map, journal, salvage }
}

/** 在愈合地图内把同一样品的流转与核查互链；缺核查时确定性补建草稿。 */
export function linkRecoveredCluster(
  map: Record<string, EntryRow[]>,
  incidentId: string,
  recovered: RecoveredCodeInfo[],
): void {
  const transferInfos = recovered.filter((info) => info.module === 'transfer')
  for (const tInfo of transferInfos) {
    const tRow = map.transfer.find((row) => Number(row.id) === tInfo.id) ??
      map.transfer.find((row) => originalCodeOf('transfer', row) === tInfo.originalCode)
    if (!tRow) continue
    const tCode = tInfo.originalCode
    const sampleCode = String(tRow['样品编号'] ?? tCode)

    const calRows = map.calibration ?? []
    let linkedCal = calRows.find((row) =>
      sameRecoverySample(String(row['登记编号'] ?? ''), tCode) ||
      sameRecoverySample(String(row['标样编号'] ?? ''), sampleCode) ||
      String(row.recoveryLinkTransfer ?? '') === tCode)

    if (!linkedCal) {
      const calCode = deterministicCalibrationCode(tCode)
      const existing = calRows.find((row) => originalCodeOf('calibration', row) === calCode)
      if (existing) {
        linkedCal = existing
      } else {
        const id = Math.max(0, ...calRows.map((row) => Number(row.id) || 0)) + 1
        const todo: EntryRow = {
          id,
          status: '草稿',
          pending: true,
          abnormal: false,
          标样编号: calCode,
          标样浓度: '待测定',
          核查结果: '未核查',
          登记编号: calCode,
          负责人: String(tRow['负责人'] ?? '质控组'),
          生效版本: `v1.${id}`,
          附注: `由中断恢复的样品流转 ${tCode}（样品 ${sampleCode}）同步的标样核查待办`,
          recoveryIncident: incidentId,
          recoveryState: 'todo',
          recoveryOriginalCode: calCode,
          recoveryLinkTransfer: tCode,
          recoverySourceVerified: false,
        }
        calRows.push(todo)
        linkedCal = todo
        const calInfo = markRecovered(todo, incidentId, {
          module: 'calibration',
          id,
          originalCode: calCode,
          codeField: '标样编号',
          titleCode: calCode,
          state: 'todo',
          sourceVerified: false,
          partial: false,
          linkTransfer: tCode,
        })
        recovered.push(calInfo)
      }
    }

    if (linkedCal) {
      const cCode = originalCodeOf('calibration', linkedCal)
      linkedCal.recoveryLinkTransfer = tCode
      tRow.recoveryLinkCalibration = cCode
      tInfo.linkCalibration = cCode
      const cInfo = recovered.find((info) => info.module === 'calibration' &&
        (info.originalCode === cCode || info.id === Number(linkedCal?.id)))
      if (cInfo) cInfo.linkTransfer = tCode
    }
  }
}
