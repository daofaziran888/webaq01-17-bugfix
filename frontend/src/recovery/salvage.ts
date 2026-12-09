/**
 * 残缺台账报文的宽容抢救解析。
 *
 * 背景：整个工作台只有一个 localStorage 键，值是全部模块的 JSON 地图。
 * 某次保存（典型场景：标样核查写入到一半）在报文末尾被截断时，
 * 原生 JSON.parse 会整体失败。旧实现随即用示例数据覆盖主键，
 * 于是排在截断点之前、其实已经完整落盘的样品流转（如 TRANS-RECOVER-51）
 * 也一并消失，刷新后仍只剩样例。
 *
 * 本扫描器不要求整段 JSON 合法：它按字符串感知的方式遍历，
 * 把每个模块数组里“括号已闭合、对象可解析”的行全部抢救出来；
 * 未闭合的尾部对象作为残片保留，供恢复层提取尚能辨认的原编号与字段。
 */
import type { EntryRow } from '@/data/types'

export type SalvagedModule = {
  key: string
  /** 数组中完整且可 JSON.parse 的行（保持保存时的原始字段与 id）。 */
  rows: EntryRow[]
  /** 模块数组的闭合括号是否找到（false = 截断在该数组内）。 */
  complete: boolean
  /** 数组起始 '[' 的下标。 */
  arrayStart: number
  /** 该数组内最后一个完整元素的结束下标。 */
  lastElementEnd: number
  /** 截断处之后的原始残片文本（含半个对象/逗号）。 */
  tailFragment: string
}

export type RecoveryFragment = {
  module: string
  fragment: string
  codes: string[]
  fields: Record<string, string>
}

export type SalvageResult = {
  /** 整段报文是否本来就是合法 JSON。 */
  parseOk: boolean
  parsed: unknown
  modules: Record<string, SalvagedModule>
  fragments: RecoveryFragment[]
  /** 报文中出现过的全部业务编号（去重，按出现顺序）。 */
  codes: string[]
  /** 是否存在未闭合的数组/对象。 */
  truncated: boolean
}

type ArrayFrame = {
  kind: '['
  /** 根对象下的模块数组才会带 moduleKey。 */
  moduleKey?: string
  arrayStart: number
  lastElementEnd: number
}

type ObjectFrame = {
  kind: '{'
  /** 行对象元素的起始下标。 */
  elementStart?: number
}

type Frame = ArrayFrame | ObjectFrame

function readJsonString(raw: string, start: number): { value: string; end: number } {
  let i = start + 1
  let value = ''
  while (i < raw.length) {
    const ch = raw[i]
    if (ch === '\\') {
      const next = raw[i + 1]
      if (next === 'u') {
        const hex = raw.slice(i + 2, i + 6)
        value += String.fromCharCode(parseInt(hex, 16) || 0)
        i += 6
        continue
      }
      const escapes: Record<string, string> = {
        '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
      }
      value += escapes[next] ?? next ?? ''
      i += 2
      continue
    }
    if (ch === '"') {
      return { value, end: i + 1 }
    }
    value += ch
    i += 1
  }
  // 字符串在 EOF 处被截断：返回已读到的内容与末尾位置。
  return { value, end: raw.length }
}

const CODE_PATTERN = /[A-Z]{2,8}-[A-Z0-9]+(?:-[A-Z0-9]+)*/g

/** 提取文本里所有形如 TRANS-RECOVER-51 / CALI-RECOVER-51 的业务原编号。 */
export function extractCodes(text: string): string[] {
  const found = text.match(CODE_PATTERN) ?? []
  return [...new Set(found.map((code) => code.toUpperCase()))]
}

/**
 * 取业务编号的“恢复签名”：去掉常见模块前缀后留下的特征段。
 * 例如 TRANS-RECOVER-51、CALI-RECOVER-51、SAMPLE-RECOVER-51
 * 都会得到 RECOVER-51，从而把同一样品的流转与核查对上。
 */
const KNOWN_PREFIXES = new Set([
  'TRANS', 'TRAN', 'TRANSFER', 'CALI', 'CAL', 'CALIBRATION', 'SAMPLE', 'SAMP',
  'ALRT', 'ALER', 'ALERT', 'WATE', 'WATER', 'STAT', 'STATION', 'NOIS', 'NOISE',
  'AIR', 'SOIL', 'PATR', 'PATROL', 'DEVI', 'DEVICE', 'LAB', 'PHOT', 'PHOTO',
  'FLOW', 'PLAN', 'PLANKTON', 'SEDI', 'SEDIMENT', 'MONT', 'MONTHLY', 'HAND',
  'HANDOVER', 'AUDI', 'AUDIT',
])

export function recoverySignature(code: string): string {
  const tokens = String(code || '').toUpperCase().match(/[A-Z0-9]+/g) ?? []
  if (tokens.length > 1 && KNOWN_PREFIXES.has(tokens[0] ?? '')) {
    return tokens.slice(1).join('-')
  }
  return tokens.join('-')
}

/** 两个编号是否指向同一条中断台账里的同一原样品。 */
export function sameRecoverySample(a: string, b: string): boolean {
  const sa = recoverySignature(a)
  const sb = recoverySignature(b)
  if (!sa || !sb) return false
  if (sa === sb) return true
  // 纯序号签名（如 0001）过于通用，不据此强连。
  if (/^\d+$/.test(sa) || /^\d+$/.test(sb)) {
    return String(a).toUpperCase().includes(String(b).toUpperCase()) ||
      String(b).toUpperCase().includes(String(a).toUpperCase())
  }
  return sa.includes(sb) || sb.includes(sa)
}

/**
 * 从“半个对象”的残片文本里宽松提取字段值。
 * 已闭合的字符串值正常解析；被截断的末个字符串尽量取回前缀。
 */
export function looseParseObjectFragment(fragment: string): Record<string, string> {
  const fields: Record<string, string> = {}
  const re = /"([^"\\]+)"\s*:\s*(?:"((?:[^"\\]|\\.)*)"|([^,}\s][^,}]*))/g
  let match: RegExpExecArray | null
  while ((match = re.exec(fragment)) !== null) {
    const key = match[1]
    if (fields[key] !== undefined) continue
    let rawValue = match[2] !== undefined ? match[2] : (match[3] ?? '')
    if (match[2] === undefined) {
      // 第三分支来自被 EOF 截断的裸值/未闭合字符串：去掉残留的起始引号。
      rawValue = rawValue.replace(/^"/, '')
    }
    rawValue = rawValue.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n')
    fields[key] = rawValue
  }
  return fields
}

function normalizeRow(obj: unknown): EntryRow | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const row = obj as Record<string, unknown>
  const id = Number(row.id)
  if (!Number.isFinite(id)) return null
  return { ...(row as Record<string, string | number | boolean>), id } as EntryRow
}

function parseRowText(text: string): EntryRow | null {
  try {
    return normalizeRow(JSON.parse(text))
  } catch {
    return null
  }
}

/** 抢救解析整段台账报文。 */
export function salvageLedger(raw: string): SalvageResult {
  const result: SalvageResult = {
    parseOk: false,
    parsed: null,
    modules: {},
    fragments: [],
    codes: [],
    truncated: false,
  }
  if (typeof raw !== 'string' || raw.length === 0) return result

  try {
    result.parsed = JSON.parse(raw)
    result.parseOk = true
    const parsedMap = result.parsed as Record<string, unknown>
    for (const [key, value] of Object.entries(parsedMap)) {
      if (!Array.isArray(value)) continue
      const rows = value
        .map((item) => normalizeRow(item))
        .filter((row): row is EntryRow => row !== null)
      result.modules[key] = {
        key, rows, complete: true, arrayStart: -1, lastElementEnd: -1, tailFragment: '',
      }
    }
    result.codes = extractCodes(raw)
    return result
  } catch {
    // 落到宽容扫描路径。
  }

  const allCodes = new Set<string>()
  const stack: Frame[] = []
  let pendingRootKey: string | null = null
  let i = 0

  const upsertModule = (key: string, patch: Partial<SalvagedModule>): SalvagedModule => {
    const current = result.modules[key] ?? {
      key, rows: [], complete: false, arrayStart: -1, lastElementEnd: -1, tailFragment: '',
    }
    const next = { ...current, ...patch }
    result.modules[key] = next
    return next
  }

  while (i < raw.length) {
    const ch = raw[i]

    if (ch === '"') {
      // 根对象（栈中只有根 '{'）里的字符串键才可能是模块名。
      const atRootKey = stack.length === 1 && stack[0].kind === '{'
      const { value: token, end } = readJsonString(raw, i)
      if (atRootKey) {
        let j = end
        while (j < raw.length && /\s/.test(raw[j])) j += 1
        if (raw[j] === ':') {
          // 记录根键并直接消费冒号；后续空白由空白分支跳过，
          // 直到遇到值的起始 '[' 时把该数组标记为模块数组。
          pendingRootKey = token
          i = j + 1
          continue
        }
      }
      i = end
      continue
    }

    if (/\s/.test(ch)) {
      i += 1
      continue
    }

    if (ch === '[' ) {
      if (stack.length === 1 && stack[0].kind === '{' && pendingRootKey) {
        const frame: ArrayFrame = { kind: '[', moduleKey: pendingRootKey, arrayStart: i, lastElementEnd: i + 1 }
        stack.push(frame)
        pendingRootKey = null
        i += 1
        continue
      }
      stack.push({ kind: '[', arrayStart: i, lastElementEnd: i + 1 })
      pendingRootKey = null
      i += 1
      continue
    }

    if (ch === '{') {
      const parent = stack[stack.length - 1]
      if (parent && parent.kind === '[' && parent.moduleKey) {
        stack.push({ kind: '{', elementStart: i })
      } else {
        stack.push({ kind: '{' })
      }
      pendingRootKey = null
      i += 1
      continue
    }

    if (ch === '}') {
      const frame = stack.pop()
      if (frame && frame.kind === '{' && typeof frame.elementStart === 'number') {
        const elementText = raw.slice(frame.elementStart, i + 1)
        const row = parseRowText(elementText)
        const parent = stack[stack.length - 1] as ArrayFrame | undefined
        if (parent && parent.kind === '[' && parent.moduleKey) {
          parent.lastElementEnd = i + 1
          if (row) {
            upsertModule(parent.moduleKey, { rows: [...(result.modules[parent.moduleKey]?.rows ?? []), row] })
            extractCodes(elementText).forEach((code) => allCodes.add(code))
          }
        }
      }
      i += 1
      continue
    }

    if (ch === ']') {
      const frame = stack.pop()
      if (frame && frame.kind === '[' && frame.moduleKey) {
        upsertModule(frame.moduleKey, {
          complete: true,
          tailFragment: '',
          arrayStart: frame.arrayStart,
          lastElementEnd: frame.lastElementEnd,
        })
      }
      i += 1
      continue
    }

    // 冒号、逗号、数字、布尔等字符直接前进。
    pendingRootKey = null
    i += 1
  }

  // EOF：仍有未闭合的模块数组 → 切出尾部残片并记录。
  for (const frame of stack) {
    if (frame.kind !== '[' || !frame.moduleKey) continue
    const module = result.modules[frame.moduleKey]
    if (module?.complete) continue
    const tailFragment = raw.slice(frame.lastElementEnd && frame.lastElementEnd > frame.arrayStart ? frame.lastElementEnd : frame.arrayStart + 1)
    upsertModule(frame.moduleKey, { complete: false, tailFragment, arrayStart: frame.arrayStart, lastElementEnd: frame.lastElementEnd })
    result.truncated = true
    const codes = extractCodes(tailFragment)
    codes.forEach((code) => allCodes.add(code))
    result.fragments.push({
      module: frame.moduleKey,
      fragment: tailFragment.slice(0, 8000),
      codes,
      fields: looseParseObjectFragment(tailFragment),
    })
  }

  result.codes = [...new Set([...allCodes, ...extractCodes(raw)])]
  if (stack.some((frame) => frame.kind === '[' && Boolean(frame.moduleKey))) {
    result.truncated = true
  }
  return result
}
