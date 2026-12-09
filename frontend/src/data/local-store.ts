import { SEED_ROWS } from './seed'
import type { EntryRow } from './types'
import { STORAGE_KEY, LAST_GOOD_KEY } from './storage-keys'
import { recoverCorruptLedger } from '@/recovery/recovery-store'

// 本地持久化：数据放在 localStorage 里，刷新、关掉再打开都还在。
export { STORAGE_KEY }

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function seedFallback(): Record<string, EntryRow[]> {
  return clone(SEED_ROWS)
}

function readStorage(): Record<string, EntryRow[]> {
  const fallback = seedFallback()
  if (typeof window === 'undefined' || !window.localStorage) {
    return fallback
  }
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, EntryRow[]>
    return { ...fallback, ...parsed }
  } catch (error) {
    // 关键修复：报文末尾残缺/JSON 解析失败时，绝不能直接用样例覆盖主键。
    // 先把原始报文存入证据键，再宽容抢救截断点之前已完整落盘的原登记
    // （例如排在标样核查段之前的 TRANS-RECOVER-51 流转），愈合后立即回写。
    try {
      const recovered = recoverCorruptLedger(
        raw,
        error instanceof Error ? `parse-failed: ${error.message}` : 'parse-failed',
      )
      return recovered.map
    } catch (recoveryError) {
      // 恢复本身也失败：仍然保留现场（原始报文已由恢复层尽量留证），
      // 再播种样例，保证页面可用。
      console.error('[ledger-recovery] 恢复失败，回退示例数据', recoveryError)
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
      } catch {
        // 存储不可用时仅返回内存样例。
      }
      return fallback
    }
  }
}

let cache: Record<string, EntryRow[]> | null = null

/** 跨标签页台账变更订阅：其它标签页写入主键或恢复台账时回调。 */
const changeListeners = new Set<() => void>()
let crossTabListenerInstalled = false

function installCrossTabListener(): void {
  if (crossTabListenerInstalled || typeof window === 'undefined' || !window.addEventListener) return
  crossTabListenerInstalled = true
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY && event.newValue) {
      try {
        cache = JSON.parse(event.newValue) as Record<string, EntryRow[]>
      } catch {
        // 其它标签页正在写入的中间态：忽略，等下一次事件或刷新。
      }
      changeListeners.forEach((listener) => {
        try {
          listener()
        } catch {
          // 单个订阅者失败不影响其它订阅者。
        }
      })
    } else if (event.key && event.key.startsWith('enviro-monitor-desk:recovery')) {
      changeListeners.forEach((listener) => {
        try {
          listener()
        } catch {
          // ignore
        }
      })
    }
  })
}

export function subscribeLedgerChange(listener: () => void): () => void {
  installCrossTabListener()
  changeListeners.add(listener)
  return () => changeListeners.delete(listener)
}

export function allRows(): Record<string, EntryRow[]> {
  if (cache === null) {
    cache = readStorage()
    installCrossTabListener()
  }
  return cache
}

export function listRows(key: string): EntryRow[] {
  return allRows()[key] ?? []
}

export function saveRows(key: string, rows: EntryRow[]): void {
  const next = { ...allRows(), [key]: rows }
  cache = next
  if (typeof window !== 'undefined' && window.localStorage) {
    const raw = JSON.stringify(next)
    // 写入失败（配额/隐私模式）时抛出，让调用方提示；内存态已更新，
    // 不再静默制造“刷新即丢”的假象。
    window.localStorage.setItem(STORAGE_KEY, raw)
    // 最近完好台账备份：best-effort，供下一次异常恢复使用。
    try {
      window.localStorage.setItem(LAST_GOOD_KEY, raw)
    } catch {
      // 备份失败不影响主写入。
    }
  }
}

export function resetRows(key: string): EntryRow[] {
  const rows = clone(SEED_ROWS[key] ?? [])
  saveRows(key, rows)
  return rows
}

export function storageKey(): string {
  return STORAGE_KEY
}
