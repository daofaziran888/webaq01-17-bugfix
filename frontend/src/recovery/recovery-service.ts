/**
 * 异常台账恢复的应用服务：把恢复层的台账状态翻译成接班人可用的办理入口，
 * 并保证：
 * 1. 原编号全程保留，任何并发/重复调用都不会再次编号；
 * 2. 异常留存绝不自动变成已办结结果，核查必须由接班人补录真实结果后提交；
 * 3. 证据留存（evidence-hold）期间办理入口锁定，确认核查关系后才恢复资格。
 */
import { listRows, saveRows } from '@/data/local-store'
import { MODULE_BY_KEY } from '@/data/modules'
import type { EntryRow } from '@/data/types'
import { domainFor } from '@/domain'
import { checkCalibrationAndAlert } from '@/domain/calibration'
import {
  deterministicCalibrationCode,
  getEvidence,
  getJournal,
  getLatestEvidenceRaw,
  saveJournal,
  withActionLock,
  type RecoveredCodeInfo,
  type RecoveryJournal,
  type RecoveryRowState,
} from './recovery-store'
import { sameRecoverySample } from './salvage'

export type RecoveryItemView = {
  key: string
  module: string
  moduleName: string
  id: number
  code: string
  codeField: string
  titleCode: string
  title: string
  state: RecoveryRowState | string
  stateLabel: string
  sourceVerified: boolean
  locked: boolean
  needsResult: boolean
  canSubmit: boolean
  readinessReason: string
  link?: string
  row: EntryRow
}

export type RecoveryStatus = {
  active: boolean
  incidentId: string | null
  createdAt: string | null
  reason: string | null
  truncated: boolean
  items: RecoveryItemView[]
  transferCodes: string[]
  unrecoveredTransferCodes: string[]
  calibrationCodes: string[]
  journal: RecoveryJournal | null
}

export type SupplementResult = {
  ok: boolean
  message: string
  alert?: EntryRow | null
  calibration?: EntryRow
}

export type RecoveryDebugApi = {
  version: number
  getStatus: () => RecoveryStatus
  recoveredTransferCodes: () => string[]
  unrecoveredTransferCodes: () => string[]
  recoveredCalibrationCodes: () => string[]
  getRawEvidence: () => string | null
  confirmSource: (code: string) => Promise<{ ok: boolean; message: string }>
  hold: (code: string) => Promise<{ ok: boolean; message: string }>
  resumeTransfer: (code: string) => Promise<{ ok: boolean; message: string; calibrationCode?: string }>
  confirmRelation: (transferCode: string, calibrationCode?: string) => Promise<{ ok: boolean; message: string; calibrationCode?: string }>
  submitSupplement: (target: { id?: number; code?: string }, values: SupplementInput) => Promise<SupplementResult>
}

const STATE_LABELS: Record<string, string> = {
  salvaged: '已抢救原登记',
  partial: '原核查残缺·待补录',
  todo: '恢复同步待办·未核查',
  active: '已恢复·可办理',
  'evidence-hold': '异常留存·仅可查',
  'relation-confirmed': '关系已确认·可补办',
  completed: '接班人已办结',
}

function codeOf(moduleKey: string, row: EntryRow): string {
  return String(row['登记编号'] ?? (moduleKey === 'transfer' ? row['样品编号'] : row['标样编号']) ?? '').trim()
}

/** 行是否处于“仅作可查依据”的锁定态（数据层动作守卫使用）。 */
export function isRecoveryRowLocked(row: EntryRow): boolean {
  return String(row.recoveryState ?? '') === 'evidence-hold'
}

/** local-service.runAction 的恢复态守卫：锁定原登记不允许直接办理。 */
export function recoveryActionBlocked(row: EntryRow): string | null {
  if (isRecoveryRowLocked(row)) {
    return '该原登记处于「异常留存·仅可查」状态：请先在台账恢复中心确认核查关系，再恢复办理资格'
  }
  return null
}

function buildItem(info: RecoveredCodeInfo, row: EntryRow): RecoveryItemView {
  const state = String(row.recoveryState ?? info.state)
  const sourceVerified = Boolean(row.recoverySourceVerified ?? info.sourceVerified)
  const locked = state === 'evidence-hold'
  const isCal = info.module === 'calibration'
  const result = String(row['核查结果'] ?? '').trim()
  const concentration = String(row['标样浓度'] ?? '').trim()
  const placeholderResult = result === '' || result === '未核查'
  const needsResult = isCal && state !== 'completed' && placeholderResult
  const canSubmit = isCal && state !== 'completed' &&
    Boolean(String(row['标样编号'] ?? '').trim()) &&
    Boolean(concentration) &&
    Boolean(result) && !locked
  let readinessReason = ''
  if (locked) {
    readinessReason = '核查关系尚未确定，原登记仅作可查依据，暂不能提交核查'
  } else if (isCal && state === 'completed') {
    readinessReason = '该核查已由接班人补录结果并办结'
  } else if (needsResult) {
    const missing = [
      !String(row['标样编号'] ?? '').trim() ? '标样编号' : '',
      !concentration || concentration === '待测定' ? '标样浓度' : '',
      placeholderResult ? '核查结果' : '',
    ].filter(Boolean)
    readinessReason = missing.length
      ? `原核查保存不完整，还需补录：${missing.join('、')}；补录真实结果后才可提交`
      : '已具备核查结果，可提交'
  } else if (isCal) {
    readinessReason = '原登记字段完整，可直接办理核查'
  } else {
    // 其它模块（含被截断残片物化的登记）用模块自身的必填校验判断能否办理。
    let missingRequired: string[] = []
    try {
      missingRequired = domainFor(info.module).validate(row as unknown as Record<string, string>)
    } catch {
      missingRequired = []
    }
    readinessReason = state === 'partial'
      ? (missingRequired.length
        ? `原登记来自中断残片，缺少必填字段：${missingRequired.join('、')}，核对补全后可办理`
        : '原登记来自中断残片，原编号已保留，核对字段后可继续办理')
      : '原流转已完整恢复，可直接办理'
  }

  return {
    key: `${info.module}:${info.originalCode}`,
    module: info.module,
    moduleName: info.moduleName,
    id: Number(row.id),
    code: codeOf(info.module, row) || info.originalCode,
    codeField: info.codeField,
    titleCode: String(row[info.codeField] ?? info.titleCode ?? ''),
    title: String(row[info.codeField] ?? info.titleCode ?? info.originalCode),
    state,
    stateLabel: STATE_LABELS[state] ?? state,
    sourceVerified,
    locked,
    needsResult,
    canSubmit,
    readinessReason,
    link: String(row.recoveryLinkTransfer ?? row.recoveryLinkCalibration ?? info.linkTransfer ?? info.linkCalibration ?? ''),
    row,
  }
}

/** 汇总当前恢复状态（同步读取 localStorage，供页面首帧判断入口）。 */
export function getRecoveryStatus(): RecoveryStatus {
  const journal = getJournal()
  const items: RecoveryItemView[] = []
  const seen = new Set<string>()

  const collectFromJournal = (j: RecoveryJournal) => {
    for (const info of j.recovered) {
      const rows = listRows(info.module)
      const row = rows.find((r) => Number(r.id) === info.id) ??
        rows.find((r) => codeOf(info.module, r) === info.originalCode)
      if (!row) continue
      const item = buildItem(info, row)
      items.push(item)
      seen.add(item.key)
    }
  }
  if (journal) collectFromJournal(journal)

  // 兜底：journal 缺失但行上带恢复标记时（例如只保留了愈合主键），仍能呈现。
  for (const moduleKey of ['transfer', 'calibration', 'alert'] as const) {
    for (const row of listRows(moduleKey)) {
      if (!row.recoveryIncident) continue
      const code = codeOf(moduleKey, row)
      const key = `${moduleKey}:${code}`
      if (seen.has(key)) continue
      const info: RecoveredCodeInfo = {
        module: moduleKey,
        moduleName: MODULE_BY_KEY.get(moduleKey)?.name ?? moduleKey,
        id: Number(row.id),
        originalCode: code,
        codeField: moduleKey === 'transfer' ? '样品编号' : moduleKey === 'calibration' ? '标样编号' : '监测项目',
        titleCode: String(row[moduleKey === 'transfer' ? '样品编号' : '标样编号'] ?? ''),
        state: String(row.recoveryState ?? 'salvaged') as RecoveryRowState,
        sourceVerified: Boolean(row.recoverySourceVerified),
        partial: Boolean(row.recoveryPartial),
        linkTransfer: String(row.recoveryLinkTransfer ?? ''),
        linkCalibration: String(row.recoveryLinkCalibration ?? ''),
      }
      items.push(buildItem(info, row))
      seen.add(key)
    }
  }

  const transferItems = items.filter((item) => item.module === 'transfer')
  const transferCodes = transferItems.map((item) => item.code)
  const liveTransferCodes = new Set(listRows('transfer').map((row) => codeOf('transfer', row)))
  // “未恢复的已登记流转原编号”：journal/标记中声明的流转原编号，
  // 在当前流转列表里找不到同号登记即视为未恢复。
  const unrecoveredTransferCodes = transferCodes.filter((code) => !liveTransferCodes.has(code))
  const calibrationCodes = items.filter((item) => item.module === 'calibration').map((item) => item.code)

  return {
    active: items.length > 0 || Boolean(journal?.remnants.length),
    incidentId: journal?.incidentId ?? null,
    createdAt: journal?.createdAt ?? null,
    reason: journal?.reason ?? null,
    truncated: Boolean(journal?.truncated),
    items,
    transferCodes,
    unrecoveredTransferCodes,
    calibrationCodes,
    journal,
  }
}

function updateJournalDecision(key: string, patch: Partial<RecoveryJournal['decisions'][string]>): void {
  const journal = getJournal()
  if (!journal) return
  journal.decisions[key] = {
    state: patch.state ?? (journal.decisions[key]?.state ?? 'active'),
    sourceVerified: patch.sourceVerified ?? journal.decisions[key]?.sourceVerified,
    link: patch.link ?? journal.decisions[key]?.link,
    updatedAt: new Date().toISOString(),
    note: patch.note ?? journal.decisions[key]?.note,
  }
  saveJournal(journal)
}

function mutateRow(moduleKey: string, predicate: (row: EntryRow) => boolean, mutator: (row: EntryRow) => void): EntryRow | null {
  const rows = listRows(moduleKey)
  const index = rows.findIndex(predicate)
  if (index < 0) return null
  const updated: EntryRow = { ...rows[index] }
  mutator(updated)
  const next = [...rows]
  next[index] = updated
  saveRows(moduleKey, next)
  return updated
}

/** 接班人确认“样品来源属实”：已确认的真实来源与历史登记兼容并存。 */
export async function confirmRecoverySource(code: string): Promise<{ ok: boolean; message: string }> {
  return withActionLock(`source:transfer:${code}`, () => {
    const row = mutateRow('transfer', (r) => codeOf('transfer', r) === code || String(r.recoveryOriginalCode) === code, (r) => {
      r.recoverySourceVerified = true
    })
    if (!row) return { ok: false, message: `没有找到原编号为 ${code} 的恢复流转` }
    updateJournalDecision(`transfer:${code}`, { sourceVerified: true, state: 'active', note: '接班人确认来源属实' })
    return { ok: true, message: `原流转 ${code} 的样品来源已确认，可与历史登记兼容办理` }
  })
}

/**
 * 路径 B：先把原登记留作可查依据。流转与关联核查一起进入 evidence-hold，
 * 列表仍保留原编号与全部原字段，但办理动作被锁定。
 */
export async function holdRecoveryRegistration(code: string): Promise<{ ok: boolean; message: string }> {
  return withActionLock(`hold:transfer:${code}`, () => {
    const transfer = mutateRow('transfer', (r) => codeOf('transfer', r) === code || String(r.recoveryOriginalCode) === code, (r) => {
      r.recoveryState = 'evidence-hold'
    })
    if (!transfer) return { ok: false, message: `没有找到原编号为 ${code} 的恢复流转` }
    const linkedCalCode = String(transfer.recoveryLinkCalibration ?? '')
    for (const calCode of [linkedCalCode, ...findLinkedCalCodes(code)]) {
      if (!calCode) continue
      mutateRow('calibration', (r) => codeOf('calibration', r) === calCode || String(r.recoveryOriginalCode) === calCode, (r) => {
        r.recoveryState = 'evidence-hold'
      })
      updateJournalDecision(`calibration:${calCode}`, { state: 'evidence-hold', link: code })
    }
    updateJournalDecision(`transfer:${code}`, { state: 'evidence-hold', note: '原登记留作可查依据，待核查关系确定' })
    return { ok: true, message: `原登记 ${code} 已留存为可查依据；核查关系确定前暂不能办理` }
  })
}

function findLinkedCalCodes(transferCode: string): string[] {
  const sampleHint = transferCode
  return listRows('calibration')
    .filter((r) => sameRecoverySample(String(r['登记编号'] ?? ''), transferCode) ||
      sameRecoverySample(String(r['标样编号'] ?? ''), sampleHint) ||
      String(r.recoveryLinkTransfer ?? '') === transferCode)
    .map((r) => codeOf('calibration', r))
}

/**
 * 路径 A / 关系确认：恢复流转办理资格，并确保标样核查待办按原编号挂接。
 * 幂等：重复调用或两个标签页并发调用都返回同一个核查原编号，绝不再次编号。
 */
export async function resumeTransferFromOriginal(transferCode: string): Promise<{ ok: boolean; message: string; calibrationCode?: string }> {
  return withActionLock(`resume:transfer:${transferCode}`, () => {
    const transfer = mutateRow('transfer', (r) => codeOf('transfer', r) === transferCode || String(r.recoveryOriginalCode) === transferCode, (r) => {
      r.recoveryState = 'active'
      if (!r.recoverySourceVerified) r.recoverySourceVerified = false
    })
    if (!transfer) return { ok: false, message: `没有找到原编号为 ${transferCode} 的恢复流转` }

    const sampleCode = String(transfer['样品编号'] ?? transferCode)
    const existing = listRows('calibration').find((r) =>
      sameRecoverySample(String(r['登记编号'] ?? ''), transferCode) ||
      sameRecoverySample(String(r['标样编号'] ?? ''), sampleCode) ||
      String(r.recoveryLinkTransfer ?? '') === transferCode)

    let calCode: string
    if (existing) {
      calCode = codeOf('calibration', existing)
      mutateRow('calibration', (r) => Number(r.id) === Number(existing.id), (r) => {
        if (String(r.recoveryState ?? '') === 'evidence-hold') {
          r.recoveryState = String(r['核查结果'] ?? '').trim() && String(r['核查结果']) !== '未核查' ? 'relation-confirmed' : 'partial'
        }
        r.recoveryLinkTransfer = transferCode
      })
    } else {
      calCode = deterministicCalibrationCode(transferCode)
      const calRows = listRows('calibration')
      const id = Math.max(0, ...calRows.map((r) => Number(r.id) || 0)) + 1
      const todo: EntryRow = {
        id,
        status: '草稿',
        pending: true,
        abnormal: false,
        标样编号: calCode,
        标样浓度: '待测定',
        核查结果: '未核查',
        登记编号: calCode,
        负责人: String(transfer['负责人'] ?? '质控组'),
        生效版本: `v1.${id}`,
        附注: `由恢复的样品流转 ${transferCode}（样品 ${sampleCode}）继续补办核查`,
        recoveryIncident: String(transfer.recoveryIncident ?? ''),
        recoveryState: 'todo',
        recoveryOriginalCode: calCode,
        recoveryLinkTransfer: transferCode,
        recoverySourceVerified: false,
      }
      saveRows('calibration', [...calRows, todo])
    }

    mutateRow('transfer', (r) => codeOf('transfer', r) === transferCode, (r) => {
      r.recoveryLinkCalibration = calCode
    })
    updateJournalDecision(`transfer:${transferCode}`, { state: 'active', link: calCode, note: '恢复流转，从原流转继续补办核查' })
    updateJournalDecision(`calibration:${calCode}`, { link: transferCode })
    return { ok: true, message: `已恢复流转 ${transferCode}，标样核查待办 ${calCode} 已按原编号同步`, calibrationCode: calCode }
  })
}

/** 接班人确认核查关系已确定（路径 B 的解锁动作）。 */
export async function confirmCalibrationRelation(transferCode: string, calibrationCode?: string): Promise<{ ok: boolean; message: string; calibrationCode?: string }> {
  const result = await resumeTransferFromOriginal(transferCode)
  if (!result.ok || !result.calibrationCode) return result
  const calCode = calibrationCode && calibrationCode !== '?' ? calibrationCode : result.calibrationCode
  await withActionLock(`relation:calibration:${calCode}`, () => {
    mutateRow('calibration', (r) => codeOf('calibration', r) === calCode || String(r.recoveryOriginalCode) === calCode, (r) => {
      const hasResult = Boolean(String(r['核查结果'] ?? '').trim() && String(r['核查结果']) !== '未核查')
      r.recoveryState = hasResult ? 'relation-confirmed' : 'partial'
      r.recoveryLinkTransfer = transferCode
    })
    updateJournalDecision(`calibration:${calCode}`, { state: 'relation-confirmed', link: transferCode, note: '核查关系确定，恢复办理资格' })
  })
  return { ok: true, message: `核查关系已确认：流转 ${transferCode} ↔ 核查 ${calCode}，现在可以补录并提交核查`, calibrationCode: calCode }
}

export type SupplementInput = {
  标样浓度?: string
  核查结果?: string
}

/**
 * 接班人从恢复入口补录核查结果并正式提交。
 * 只有这里（或页面上的显式“完成核查”动作）能把残缺留存推进到已确认；
 * 提交后按真实结果触发报警检查，且对同一核查只生成一条报警。
 */
export async function submitCalibrationSupplement(
  target: { id?: number; code?: string },
  values: SupplementInput,
): Promise<SupplementResult> {
  const codeHint = target.code ?? ''
  return withActionLock(`cal-submit:${codeHint || target.id}`, async () => {
    const rows = listRows('calibration')
    const index = rows.findIndex((r) =>
      (target.id !== undefined && Number(r.id) === Number(target.id)) ||
      (codeHint && (codeOf('calibration', r) === codeHint || String(r.recoveryOriginalCode) === codeHint)))
    if (index < 0) return { ok: false, message: '没有找到要补办的标样核查原登记' }
    const current = rows[index]
    const code = codeOf('calibration', current)

    if (String(current.status) === '已确认' || String(current.recoveryState) === 'completed') {
      return { ok: false, message: `核查 ${code} 已办结，不能重复提交；如结果有误请走撤回流程` }
    }
    if (isRecoveryRowLocked(current)) {
      return { ok: false, message: '该核查仍处于「仅可查」留存状态，请先确认核查关系' }
    }

    const concentration = String(values['标样浓度'] ?? current['标样浓度'] ?? '').trim()
    const resultText = String(values['核查结果'] ?? '').trim()
    const calCode = String(current['标样编号'] ?? '').trim()
    const missing = [
      !calCode ? '标样编号' : '',
      !concentration || concentration === '待测定' ? '标样浓度' : '',
      !resultText ? '核查结果' : '',
    ].filter(Boolean)
    if (missing.length) {
      return { ok: false, message: `请补全${missing.join('、')}后再提交核查` }
    }

    const updated: EntryRow = {
      ...current,
      标样编号: calCode, // 原编号保持不变
      标样浓度: concentration,
      核查结果: resultText,
      status: '已确认',
      pending: false,
      abnormal: false,
      recoveryState: 'completed',
      recoveryCompletedAt: new Date().toISOString(),
    }
    const next = [...rows]
    next[index] = updated
    saveRows('calibration', next)

    // 报警幂等：同一核查#id 已触发过报警就回查原报警，不重复生成。
    const alertRows = listRows('alert')
    const existingAlert = alertRows.find((a) => String(a['附注'] ?? '').includes(`由标样核查#${updated.id}触发`))
    let alert: EntryRow | null = existingAlert ?? null
    if (!existingAlert) {
      alert = checkCalibrationAndAlert(updated)
    }
    return {
      ok: true,
      message: alert
        ? `核查 ${code} 已补办办结；结果触发报警 #${alert.id}（${alert['监测项目']}）`
        : `核查 ${code} 已补办办结；当前结果未触发超标报警`,
      alert,
      calibration: updated,
    }
  })
}

/** 供真实浏览器验收脚本与控制台使用的稳定挂钩。 */
export function installRecoveryDebugApi(): RecoveryDebugApi {
  const api: RecoveryDebugApi = {
    version: 1,
    getStatus: () => getRecoveryStatus(),
    recoveredTransferCodes: () => getRecoveryStatus().transferCodes,
    unrecoveredTransferCodes: () => getRecoveryStatus().unrecoveredTransferCodes,
    recoveredCalibrationCodes: () => getRecoveryStatus().calibrationCodes,
    getRawEvidence: () => getEvidence().incidents[0]?.raw ?? getLatestEvidenceRaw() ?? null,
    confirmSource: (code) => confirmRecoverySource(code),
    hold: (code) => holdRecoveryRegistration(code),
    resumeTransfer: (code) => resumeTransferFromOriginal(code),
    confirmRelation: (transferCode, calibrationCode) => confirmCalibrationRelation(transferCode, calibrationCode),
    submitSupplement: (target, values) => submitCalibrationSupplement(target, values),
  }
  if (typeof window !== 'undefined') {
    ;(window as unknown as { __ENVIRO_RECOVERY__?: RecoveryDebugApi }).__ENVIRO_RECOVERY__ = api
  }
  return api
}

// 重新导出，便于视图层只依赖 recovery-service。
export { getEvidence, getJournal }
