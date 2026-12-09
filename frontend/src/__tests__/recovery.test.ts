/**
 * 异常台账恢复链路测试：
 * 模拟“标样核查保存到末尾被截断、主存储整段 JSON 失效”的真实事故，
 * 验证 TRANS-RECOVER-51 等原编号可抢救、刷新后仍在、并发不重复编号、
 * 残缺核查不会自动办结、补录后报警状态真实。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { SEED_ROWS } from '@/data/seed'
import { STORAGE_KEY, RECOVERY_EVIDENCE_KEY, RECOVERY_JOURNAL_KEY } from '@/data/storage-keys'
import { salvageLedger } from '@/recovery/salvage'

/** 构造与真实应用落盘同构、但在 CALI-RECOVER-51 核查结果处被截断的报文。 */
function buildCorruptRaw(): string {
  const ledger = {
    station: SEED_ROWS.station,
    transfer: [
      ...SEED_ROWS.transfer,
      {
        id: 4,
        status: '已确认',
        pending: false,
        abnormal: false,
        样品编号: 'SAMPLE-RECOVER-51',
        接收单位: '市环境监测中心',
        送样日期: '2026-12-09',
        登记编号: 'TRANS-RECOVER-51',
        负责人: '接班员·林接',
        生效版本: 'v1.4',
        附注: '上次保存的原流转',
      },
    ],
    calibration: [
      ...SEED_ROWS.calibration,
      {
        id: 4,
        status: '草稿',
        pending: true,
        abnormal: false,
        标样编号: 'CALI-RECOVER-51',
        标样浓度: '100mg/L',
        核查结果: '异常-偏差超限，实测108mg/L',
        登记编号: 'CALI-RECOVER-51',
        负责人: '质控员·周质',
        生效版本: 'v1.4',
        附注: '与 TRANS-RECOVER-51 同一原样品的核查',
      },
    ],
    monthly: SEED_ROWS.monthly,
  }
  let raw = JSON.stringify(ledger)
  // 在自定义核查行的“核查结果”字符串中途切断（没有闭合引号、没有后续模块）。
  const marker = '"核查结果":"异常-偏差超限'
  const cutAt = raw.indexOf(marker) + marker.length + 6
  raw = raw.slice(0, cutAt)
  return raw
}

async function freshApp(corruptRaw: string) {
  localStorage.clear()
  vi.resetModules()
  localStorage.setItem(STORAGE_KEY, corruptRaw)
  const store = await import('@/data/local-store')
  const recoveryService = await import('@/recovery/recovery-service')
  const localService = await import('@/api/local-service')
  return { store, recoveryService, localService }
}

describe('salvage 宽容抢救解析', () => {
  it('从末尾截断的报文中抢救出完整流转 TRANS-RECOVER-51 与核查残片', () => {
    const raw = buildCorruptRaw()
    const result = salvageLedger(raw)
    expect(result.parseOk).toBe(false)
    expect(result.truncated).toBe(true)

    const transfer = result.modules['transfer']
    expect(transfer).toBeDefined()
    expect(transfer.complete).toBe(true)
    expect(transfer.rows).toHaveLength(4)
    const recoveredTransfer = transfer.rows.find((r) => r['登记编号'] === 'TRANS-RECOVER-51')
    expect(recoveredTransfer).toBeDefined()
    expect(recoveredTransfer?.['样品编号']).toBe('SAMPLE-RECOVER-51')
    expect(recoveredTransfer?.['接收单位']).toBe('市环境监测中心')

    const calibration = result.modules['calibration']
    expect(calibration.complete).toBe(false)
    // 截断点之前的 3 条种子核查完整可解析，半截 CALI-RECOVER-51 不作为完整行。
    expect(calibration.rows).toHaveLength(3)
    const fragment = result.fragments.find((f) => f.module === 'calibration')
    expect(fragment).toBeDefined()
    expect(fragment?.codes).toContain('CALI-RECOVER-51')
    expect(fragment?.fields['标样编号']).toBe('CALI-RECOVER-51')
    expect(fragment?.fields['标样浓度']).toBe('100mg/L')
  })

  it('合法完整报文直接走 JSON 路径', () => {
    const raw = JSON.stringify({ transfer: SEED_ROWS.transfer })
    const result = salvageLedger(raw)
    expect(result.parseOk).toBe(true)
    expect(result.modules['transfer'].rows).toHaveLength(3)
  })
})

describe('损坏台账恢复与刷新保持', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetModules()
  })

  it('打开样品流转即找回 TRANS-RECOVER-51，证据保留，刷新后仍在且未恢复编号为 0', async () => {
    const corrupt = buildCorruptRaw()
    const { store, recoveryService } = await freshApp(corrupt)

    const transferRows = store.listRows('transfer')
    const target = transferRows.find((r) => r['登记编号'] === 'TRANS-RECOVER-51')
    expect(target).toBeDefined()
    expect(target?.['样品编号']).toBe('SAMPLE-RECOVER-51')
    expect(String(target?.recoveryState)).toBe('active')

    // 原始损坏报文原样保存在证据键。
    const evidence = JSON.parse(localStorage.getItem(RECOVERY_EVIDENCE_KEY) ?? '{}')
    expect(evidence.incidents[0].raw).toBe(corrupt)

    // 主键已愈合为合法 JSON，包含原流转与原核查编号。
    const healed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    expect(healed.transfer.some((r: { '登记编号': string }) => r['登记编号'] === 'TRANS-RECOVER-51')).toBe(true)
    expect(healed.calibration.some((r: { '登记编号': string }) => r['登记编号'] === 'CALI-RECOVER-51')).toBe(true)

    // 模拟刷新：全新模块实例只读取愈合后的主键。
    vi.resetModules()
    const refreshedStore = await import('@/data/local-store')
    const refreshedService = await import('@/recovery/recovery-service')
    const afterReload = refreshedStore.listRows('transfer')
    expect(afterReload.some((r) => r['登记编号'] === 'TRANS-RECOVER-51')).toBe(true)

    const status = refreshedService.getRecoveryStatus()
    expect(status.unrecoveredTransferCodes).toEqual([])
    expect(status.transferCodes).toContain('TRANS-RECOVER-51')
    expect(status.calibrationCodes).toContain('CALI-RECOVER-51')
    // 全局验收挂钩可用（main.ts 启动时安装；测试中显式安装同一 API）。
    refreshedService.installRecoveryDebugApi()
    expect(typeof window.__ENVIRO_RECOVERY__?.unrecoveredTransferCodes).toBe('function')
    expect(window.__ENVIRO_RECOVERY__?.unrecoveredTransferCodes()).toEqual([])
  })

  it('残缺核查被物化为草稿且绝不自动办结', async () => {
    const { store, recoveryService } = await freshApp(buildCorruptRaw())
    const cal = store.listRows('calibration').find((r) => r['登记编号'] === 'CALI-RECOVER-51')
    expect(cal).toBeDefined()
    expect(cal?.status).toBe('草稿')
    expect(String(cal?.recoveryState)).toBe('partial')
    expect(String(cal?.['核查结果'] ?? '')).toBe('')
    const status = recoveryService.getRecoveryStatus()
    const calItem = status.items.find((i) => i.code === 'CALI-RECOVER-51')
    expect(calItem?.needsResult).toBe(true)
    expect(calItem?.canSubmit).toBe(false)
  })
})

describe('接班人办理与并发编号', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetModules()
  })

  it('两个并发恢复调用收敛到同一核查原编号，不再次编号', async () => {
    const { store, recoveryService } = await freshApp(buildCorruptRaw())
    const [a, b] = await Promise.all([
      recoveryService.resumeTransferFromOriginal('TRANS-RECOVER-51'),
      recoveryService.resumeTransferFromOriginal('TRANS-RECOVER-51'),
    ])
    expect(a.ok).toBe(true)
    expect(b.ok).toBe(true)
    expect(a.calibrationCode).toBe('CALI-RECOVER-51')
    expect(b.calibrationCode).toBe('CALI-RECOVER-51')

    const transferCodes = store.listRows('transfer').map((r) => r['登记编号'])
    expect(transferCodes.filter((c) => c === 'TRANS-RECOVER-51')).toHaveLength(1)
    const calCodes = store.listRows('calibration').map((r) => r['登记编号'])
    expect(calCodes.filter((c) => c === 'CALI-RECOVER-51')).toHaveLength(1)
    // journal 只有同一哈希的一个事件。
    const journal = JSON.parse(localStorage.getItem(RECOVERY_JOURNAL_KEY) ?? '{}')
    expect(journal.incidentId).toMatch(/^RCV-/)
  })

  it('补录真实异常结果后办结并只产生一条对应报警，重复提交被拒', async () => {
    const { store, recoveryService } = await freshApp(buildCorruptRaw())
    const status0 = recoveryService.getRecoveryStatus()
    const calItem = status0.items.find((i) => i.code === 'CALI-RECOVER-51')!

    const invalid = await recoveryService.submitCalibrationSupplement(
      { id: calItem.id },
      { 标样浓度: '100mg/L', 核查结果: '' },
    )
    expect(invalid.ok).toBe(false)

    const submitted = await recoveryService.submitCalibrationSupplement(
      { id: calItem.id },
      { 标样浓度: '100mg/L', 核查结果: '异常-偏差超限，实测108mg/L' },
    )
    expect(submitted.ok).toBe(true)
    expect(submitted.alert).not.toBeNull()

    const cal = store.listRows('calibration').find((r) => r['登记编号'] === 'CALI-RECOVER-51')!
    expect(cal.status).toBe('已确认')
    expect(String(cal.recoveryState)).toBe('completed')
    expect(cal['登记编号']).toBe('CALI-RECOVER-51')

    const linkedAlerts = store.listRows('alert').filter((a) =>
      String(a['监测项目']).includes('CALI-RECOVER-51'))
    expect(linkedAlerts).toHaveLength(1)
    expect(String(linkedAlerts[0]['超标倍数'])).toContain('异常-偏差超限')
    // 报警通知对象取核查行负责人；残片丢失负责人时走领域默认兜底。
    expect(String(linkedAlerts[0]['通知对象'])).toBe(String(cal['负责人'] || '质控主管'))

    const repeat = await recoveryService.submitCalibrationSupplement(
      { id: calItem.id },
      { 标样浓度: '100mg/L', 核查结果: '异常-偏差超限，实测108mg/L' },
    )
    expect(repeat.ok).toBe(false)
    expect(store.listRows('alert').filter((a) => String(a['监测项目']).includes('CALI-RECOVER-51'))).toHaveLength(1)
  })

  it('路径 B：留存锁定期间通用动作被拒，确认关系后恢复办理', async () => {
    const { store, localService, recoveryService } = await freshApp(buildCorruptRaw())
    await recoveryService.holdRecoveryRegistration('TRANS-RECOVER-51')

    const transfer = store.listRows('transfer').find((r) => r['登记编号'] === 'TRANS-RECOVER-51')!
    expect(String(transfer.recoveryState)).toBe('evidence-hold')
    const blocked = localService.runAction('transfer', Number(transfer.id), '提交确认')
    expect(blocked.ok).toBe(false)
    expect(blocked.message).toContain('仅可查')

    const relation = await recoveryService.confirmCalibrationRelation('TRANS-RECOVER-51', 'CALI-RECOVER-51')
    expect(relation.ok).toBe(true)
    const after = store.listRows('transfer').find((r) => r['登记编号'] === 'TRANS-RECOVER-51')!
    expect(String(after.recoveryState)).not.toBe('evidence-hold')

    const allowed = localService.runAction('transfer', Number(after.id), '提交确认')
    expect(allowed.ok).toBe(true)
    expect(store.listRows('transfer').find((r) => r['登记编号'] === 'TRANS-RECOVER-51')?.status).toBe('待确认')
  })

  it('确认来源属实后原来源字段保持可辨认且不改变编号', async () => {
    const { store, recoveryService } = await freshApp(buildCorruptRaw())
    const result = await recoveryService.confirmRecoverySource('TRANS-RECOVER-51')
    expect(result.ok).toBe(true)
    const transfer = store.listRows('transfer').find((r) => r['登记编号'] === 'TRANS-RECOVER-51')!
    expect(transfer.recoverySourceVerified).toBe(true)
    expect(transfer['样品编号']).toBe('SAMPLE-RECOVER-51')
    expect(transfer['接收单位']).toBe('市环境监测中心')
    expect(transfer['送样日期']).toBe('2026-12-09')
  })
})
