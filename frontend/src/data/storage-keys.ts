/**
 * 本地台账的存储键集中定义。
 *
 * 主台账键保存完整的模块记录地图（JSON 字符串）。保存中断导致末尾残缺时，
 * 恢复层会把原始报文、恢复台账与动作锁放到独立键里，避免再次刷新时被
 * “解析失败 → 播种样例 → 覆盖原数据”的旧路径永久抹掉。
 */
export const STORAGE_KEY = 'enviro-monitor-desk:entries'

/** 最近一次成功落盘的完整台账（异常恢复的第二道保险）。 */
export const LAST_GOOD_KEY = `${STORAGE_KEY}:last-good`

/** 异常原始报文证据（只追加、限量保留，供接班人回查实际保存的原流转）。 */
export const RECOVERY_EVIDENCE_KEY = `${STORAGE_KEY}:recovery-evidence`

/** 恢复台账：本次异常找回了哪些原编号、各自的办理状态与决定。 */
export const RECOVERY_JOURNAL_KEY = `${STORAGE_KEY}:recovery-journal`

/** 跨标签页动作互斥锁前缀（按原编号加锁）。 */
export const RECOVERY_LOCK_PREFIX = `${STORAGE_KEY}:lock:`

/** 恢复事件通知键（配合 storage 事件做跨标签页刷新）。 */
export const RECOVERY_EVENT_KEY = `${STORAGE_KEY}:recovery-event`
