// 宽松的 JSON 读取（照 App 的 NEJSON）：数字常是字符串，反之亦然；缺的块常是空对象而不是没有。

/** 非空、去掉首尾空白的字符串（数字转成字符串）。 */
export function text(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/** 原样的字符串（不去空白，空串也算）。 */
export function str(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

export function num(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  }
  if (typeof value === 'boolean') return value ? 1 : 0
  return undefined
}

export function int(value: unknown): number | undefined {
  const n = num(value)
  return n === undefined ? undefined : Math.trunc(n)
}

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

export function compact<T, U>(items: T[], transform: (item: T) => U | undefined | null): U[] {
  const result: U[] = []
  for (const item of items) {
    const value = transform(item)
    if (value !== undefined && value !== null) result.push(value)
  }
  return result
}

/** 标题和简介里残留的 HTML 实体。 */
export function htmlUnescaped(value: string): string {
  if (!value.includes('&')) return value
  const entities: [string, string][] = [
    ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&quot;', '"'], ['&#39;', "'"], ['&apos;', "'"], ['&nbsp;', ' '],
    ['&#10;', '\n'], ['&#13;', ''],
  ]
  let result = value
  for (const [entity, character] of entities) result = result.split(entity).join(character)
  return result
}
