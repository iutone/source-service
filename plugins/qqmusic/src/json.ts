// 宽松的 JSON 读取（App 的 `QMJSON`）：响应很大，只用一部分；数字常是字符串，反之亦然，缺的块常是空对象。

/** 非空、去掉首尾空白的字符串（数字转成字符串）。 */
export function text(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/** 原样的字符串（数字转成字符串），空串也算。 */
export function str(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

export function num(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

export function int(value: unknown): number | undefined {
  const n = num(value)
  return n === undefined ? undefined : Math.trunc(n)
}

/** `1` / `true` / `"1"` / `"true"`。 */
export function bool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value === '1' || value.toLowerCase() === 'true'
  return undefined
}

/** id：数字或字符串；`0` 和空串算没有。 */
export function idOf(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && Math.trunc(value) !== 0 ? String(Math.trunc(value)) : undefined
  if (typeof value === 'string') return value !== '' && value !== '0' ? value : undefined
  return undefined
}

export function list(value: unknown): any[] {
  return Array.isArray(value) ? value : []
}

export function isNull(value: unknown): boolean {
  return value === undefined || value === null
}

const ENTITIES: [string, string][] = [
  ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&quot;', '"'], ['&#39;', "'"], ['&apos;', "'"], ['&nbsp;', ' '],
  ['&#10;', '\n'], ['&#13;', ''],
]

/** 接口留在标题、简介里的 HTML 实体。 */
export function unescapeHTML(value: string): string {
  if (!value.includes('&')) return value
  let result = value
  for (const [entity, character] of ENTITIES) result = result.split(entity).join(character)
  return result
}

/** `text` 再去掉 HTML 实体。 */
export function plain(value: unknown): string | undefined {
  const t = text(value)
  return t === undefined ? undefined : unescapeHTML(t)
}

/** 去掉值为 undefined 的键（`context` 用）。 */
export function compact(record: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(record)) if (value !== undefined) result[key] = value
  return result
}

/** 1970 年起的秒或毫秒，或北京时间的 `yyyy-MM-dd[ HH:mm:ss]` / `yyyy.MM.dd`。 */
export function date(value: unknown): Date | undefined {
  const n = num(value)
  if (n !== undefined && n > 0) return new Date(n > 1e11 ? n : n * 1000)
  const t = text(value)
  if (!t) return undefined
  const match = /^(\d{4})[-.](\d{2})[-.](\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/.exec(t)
  if (!match) return undefined
  const [, y, mo, d, h = '00', mi = '00', s = '00'] = match
  const parsed = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}+08:00`)
  return Number.isNaN(parsed.getTime()) ? undefined : parsed
}

export function isoDate(value: unknown): string | undefined {
  return date(value)?.toISOString()
}

/** 北京时间的 `yyyy-MM-dd`。 */
export function dayString(value: Date): string {
  return new Date(value.getTime() + 8 * 3_600_000).toISOString().slice(0, 10)
}

export function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = []
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size))
  return result
}
