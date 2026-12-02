// 歌词格式（docs/remote-source/AUDIO.md §2.2）：按格式解析成协议的 `LyricLine`，与 App 的 LyricsKit 同一套规则。
// - LRC：`[mm:ss.xx]歌词`，一行可有几个时间标签，`[offset:±ms]` 生效。
// - 逐字（字在前）：`[行开始ms,时长ms]字(开始ms,时长ms)字(开始ms,时长ms)…`。
// - 逐字（时间在前）：`[行开始ms,时长ms](开始ms,时长ms[,x])字(开始ms,时长ms[,x])字…`。

import type { LyricLine, LyricsResponse } from '@iyt-source/protocol'

type Word = NonNullable<LyricLine['words']>[number]

function timestamp(tag: string): number | undefined {
  const parts = tag.split(':')
  if (parts.length < 2) return undefined
  const minutes = Number(parts[0])
  if (!Number.isFinite(minutes) || parts[0].trim() === '') return undefined
  if (parts.length === 2) {
    const seconds = Number(parts[1])
    return Number.isFinite(seconds) && parts[1].trim() !== '' ? minutes * 60 + seconds : undefined
  }
  if (parts.length !== 3) return undefined
  const seconds = Number(parts[1])
  const fraction = Number(`0.${parts[2]}`)
  return Number.isFinite(seconds) && Number.isFinite(fraction) ? minutes * 60 + seconds + fraction : undefined
}

/** LRC → 逐行，按时间排序；空行保留（它结束上一行的显示）。 */
export function parseLrc(text: string): LyricLine[] {
  const lines: LyricLine[] = []
  let offset = 0
  for (const raw of text.split(/\r?\n/)) {
    let rest = raw.trim()
    const times: number[] = []
    while (rest.startsWith('[')) {
      const close = rest.indexOf(']')
      if (close < 0) break
      const tag = rest.slice(1, close)
      rest = rest.slice(close + 1)
      const time = timestamp(tag)
      if (time !== undefined) times.push(time)
      else if (tag.toLowerCase().startsWith('offset:')) {
        const ms = Number(tag.slice(7).trim())
        if (Number.isFinite(ms)) offset = ms / 1000
      }
    }
    const content = rest.trim()
    for (const start of times) lines.push({ start, text: content })
  }
  if (offset !== 0) for (const line of lines) line.start = Math.max(0, line.start - offset)
  return lines.sort((a, b) => a.start - b.start)
}

function wordTimed(text: string, leading: boolean): LyricLine[] {
  const lines: LyricLine[] = []
  const tag = leading ? /\((\d+),(\d+)(?:,-?\d+)?\)/g : /\((\d+),(\d+)\)/g
  for (const raw of text.split(/\r?\n/)) {
    const match = /^\[(\d+),(\d+)\](.*)$/.exec(raw.trim())
    if (!match) continue
    const body = match[3]
    const tags = [...body.matchAll(tag)]
    const words: Word[] = []
    tags.forEach((found, index) => {
      const at = found.index ?? 0
      const piece = leading
        ? body.slice(at + found[0].length, index + 1 < tags.length ? tags[index + 1].index : body.length)
        : body.slice(index === 0 ? 0 : (tags[index - 1].index ?? 0) + tags[index - 1][0].length, at)
      words.push({ text: piece, start: Number(found[1]) / 1000, duration: Number(found[2]) / 1000 })
    })
    const plain = words.length === 0 ? body : words.map((word) => word.text).join('')
    const timed = words.filter((word) => word.text !== '')
    lines.push({
      start: Number(match[1]) / 1000, duration: Number(match[2]) / 1000, text: plain.trim(),
      ...(timed.length > 0 ? { words: timed } : {}),
    })
  }
  return lines.sort((a, b) => a.start - b.start)
}

/** 逐字歌词，字在时间前：`字(开始,时长)`。 */
export function parseWordTimed(text: string): LyricLine[] {
  return wordTimed(text, false)
}

/** 逐字歌词，时间在字前：`(开始,时长[,x])字`。 */
export function parseWordTimedLeading(text: string): LyricLine[] {
  return wordTimed(text, true)
}

/** 把另一条时间轴（翻译 / 罗马音）挂到起点相同（差 `tolerance` 秒内）的行上；`//` 表示这行没有。 */
export function attachLyrics(lines: LyricLine[], other: LyricLine[], kind: 'translation' | 'romanization', tolerance = 0.3): LyricLine[] {
  let j = 0
  return lines.map((line) => {
    while (j < other.length && other[j].start < line.start - tolerance) j++
    if (j >= other.length || Math.abs(other[j].start - line.start) > tolerance) return line
    const text = other[j].text.trim()
    if (!text || text === '//') return line
    return { ...line, [kind]: text }
  })
}

/**
 * 一首歌的歌词回应：有逐字的行时给 `lines`（App 直接用），总是给逐行的 `lrc`（旧 App、没有逐字时用）。
 * `translation` / `romanization` 是 LRC 文本，挂到 `lines` 上，也原样带给 `lrc`。
 */
export function lyricsResponse(input: { lrc?: string; words?: LyricLine[]; translation?: string; romanization?: string }): LyricsResponse {
  const response: LyricsResponse = { lrc: input.lrc ?? '' }
  if (input.translation) response.translation = input.translation
  if (input.romanization) response.romanization = input.romanization
  if (input.words && input.words.some((line) => line.words?.length)) {
    let lines = input.words
    if (input.translation) lines = attachLyrics(lines, parseLrc(input.translation), 'translation')
    if (input.romanization) lines = attachLyrics(lines, parseLrc(input.romanization), 'romanization')
    response.lines = lines
  }
  return response
}
