// 歌词（docs/qqmusic-web/SONG.md §3、CLIENT.md 的 QRC 一节）：加密字段是大写 hex → QQ音乐自己的 3DES-ECB → zlib。
// 这套 DES 不是标准的（小端分组、自己的 S 盒位序、改过两个 S 盒项），照 App 的 `QQMusicLyricsDecrypter` 移植
// （它又来自 L-1124/QQMusicApi `algorithms/tripledes.py`）。逐字的 QRC 给 App 解析好的行（逐字时间），另转一份逐行的 LRC。
import { constants, inflateRawSync } from 'node:zlib'
import type { LyricLine, LyricsResponse } from '@iyt-source/protocol'
import { lyricsResponse, parseWordTimed } from '@iyt-source/kit'
import { unescapeHTML } from './json.ts'

const KEY = Buffer.from('!@#)(*$%123ZXC!@!@#)(NHL', 'utf8')

const SBOX: number[][] = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1,
    14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1, 10, 6, 9, 11, 5, 0,
    14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13,
    6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6,
    9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2,
    1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14,
    15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4,
    11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11,
    4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
]
/** S 盒之后的 P 置换：输出第 31 - i 位取输入第 `P_BOX[i]` 位。 */
const P_BOX = [16, 25, 12, 11, 3, 20, 4, 15, 31, 17, 9, 6, 27, 14, 1, 22, 30, 24, 8, 18, 0, 5, 29, 23, 13, 19, 2, 26, 10, 21, 28, 7]
const KEY_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1]
const KEY_PERM_C = [56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35]
const KEY_PERM_D = [62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3]
const KEY_COMPRESSION = [13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3, 25, 7, 15, 6, 26, 19, 12, 1, 40, 51, 30,
  36, 46, 54, 29, 39, 50, 44, 32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31]

const word = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0

/** 16 个 6 字节的轮密钥；解密时倒序存。 */
function keySchedule(key: Uint8Array, decrypt: boolean): Uint8Array[] {
  const v0 = word(key, 0)
  const v1 = word(key, 4)
  const pick = (positions: number[]): number => {
    let result = 0
    positions.forEach((b, i) => {
      const bit = b < 32 ? (v0 >>> (31 - b)) & 1 : (v1 >>> (63 - b)) & 1
      result |= bit << (31 - i)
    })
    return result >>> 0
  }
  let c = pick(KEY_PERM_C)
  let d = pick(KEY_PERM_D)
  const schedule = Array.from({ length: 16 }, () => new Uint8Array(6))
  for (let round = 0; round < 16; round++) {
    const shift = KEY_SHIFTS[round]
    c = ((c << shift) | (c >>> (28 - shift))) & 0xfffffff0
    d = ((d << shift) | (d >>> (28 - shift))) & 0xfffffff0
    c >>>= 0
    d >>>= 0
    const target = decrypt ? 15 - round : round
    for (let j = 0; j < 48; j++) {
      const bit = j < 24 ? (c >>> (31 - KEY_COMPRESSION[j])) & 1 : (d >>> (31 - (KEY_COMPRESSION[j] - 27))) & 1
      schedule[target][j >> 3] |= bit << (7 - (j % 8))
    }
  }
  return schedule
}

/** 解密是三遍 DES 倒着来：key[16..<24] 解、key[8..<16] 加、key[0..<8] 解。 */
const SCHEDULES = [
  keySchedule(KEY.subarray(16, 24), true),
  keySchedule(KEY.subarray(8, 16), false),
  keySchedule(KEY.subarray(0, 8), true),
]

const sboxIndex = (a: number): number => (a & 32) | ((a & 31) >> 1) | ((a & 1) << 4)

function f(state: number, key: Uint8Array): number {
  const t1 = (((state & 1) << 31) | ((state & 0xf8000000) >>> 1) | ((state & 0x1f800000) >>> 3)
    | ((state & 0x01f80000) >>> 5) | ((state & 0x001f8000) >>> 7)) >>> 0
  const t2 = (((state & 0x0001f800) << 15) | ((state & 0x00001f80) << 13) | ((state & 0x000001f8) << 11)
    | ((state & 0x0000001f) << 9) | ((state & 0x80000000) >>> 23)) >>> 0
  const k0 = ((t1 >>> 24) & 0xff) ^ key[0]
  const k1 = ((t1 >>> 16) & 0xff) ^ key[1]
  const k2 = ((t1 >>> 8) & 0xff) ^ key[2]
  const k3 = ((t2 >>> 24) & 0xff) ^ key[3]
  const k4 = ((t2 >>> 16) & 0xff) ^ key[4]
  const k5 = ((t2 >>> 8) & 0xff) ^ key[5]
  const substituted = ((SBOX[0][sboxIndex(k0 >> 2)] << 28)
    | (SBOX[1][sboxIndex(((k0 & 0x03) << 4) | (k1 >> 4))] << 24)
    | (SBOX[2][sboxIndex(((k1 & 0x0f) << 2) | (k2 >> 6))] << 20)
    | (SBOX[3][sboxIndex(k2 & 0x3f)] << 16)
    | (SBOX[4][sboxIndex(k3 >> 2)] << 12)
    | (SBOX[5][sboxIndex(((k3 & 0x03) << 4) | (k4 >> 4))] << 8)
    | (SBOX[6][sboxIndex(((k4 & 0x0f) << 2) | (k5 >> 6))] << 4)
    | SBOX[7][sboxIndex(k5 & 0x3f)]) >>> 0
  let result = 0
  P_BOX.forEach((source, i) => {
    result |= ((substituted >>> source) & 1) << (31 - i)
  })
  return result >>> 0
}

/** 一个 8 字节分组的一遍 DES。 */
function crypt(block: Uint8Array, schedule: Uint8Array[]): Uint8Array {
  const v0 = word(block, 0)
  const v1 = word(block, 4)
  // 初始置换：每个字的第 offset + 8k 位，v1 在 v0 前。
  const permute = (offsets: number[]): number => {
    let result = 0
    let position = 31
    for (const offset of offsets) {
      for (const source of [v1, v0]) {
        for (let k = 0; k < 4; k++) {
          result |= ((source >>> (offset + 8 * k)) & 1) << position
          position--
        }
      }
    }
    return result >>> 0
  }
  let s0 = permute([6, 4, 2, 0])
  let s1 = permute([7, 5, 3, 1])
  for (let round = 0; round < 15; round++) {
    const previous = s1
    s1 = (f(s1, schedule[round]) ^ s0) >>> 0
    s0 = previous
  }
  s0 = (f(s1, schedule[15]) ^ s0) >>> 0
  // 末置换。
  const output = new Uint8Array(8)
  ;[3, 2, 1, 0, 7, 6, 5, 4].forEach((index, base) => {
    let byte = 0
    for (let j = 0; j < 4; j++) {
      const source = base + 24 - 8 * j
      byte |= (((s1 >>> source) & 1) << (7 - 2 * j)) | (((s0 >>> source) & 1) << (6 - 2 * j))
    }
    output[index] = byte
  })
  return output
}

function bytes(hex: string): Uint8Array | undefined {
  if (hex.length % 2 !== 0 || !/^[0-9A-Fa-f]*$/.test(hex)) return undefined
  return Buffer.from(hex, 'hex')
}

/** 加密歌词字段的明文；不是 hex 或解不开时 undefined。 */
export function decryptLyric(hex: string): string | undefined {
  const data = bytes(hex.trim())
  if (!data || data.length === 0 || data.length % 8 !== 0) return undefined
  const plainBytes = new Uint8Array(data.length)
  for (let offset = 0; offset < data.length; offset += 8) {
    let block: Uint8Array = data.subarray(offset, offset + 8)
    for (const schedule of SCHEDULES) block = crypt(block, schedule)
    plainBytes.set(block, offset)
  }
  // zlib：跳过 2 字节头按 raw deflate 解（不校验 Adler-32 尾，分组补齐的尾巴不管）。
  if (plainBytes.length <= 2 || (plainBytes[0] & 0x0f) !== 8) return undefined
  try {
    return inflateRawSync(plainBytes.subarray(2), { finishFlush: constants.Z_SYNC_FLUSH }).toString('utf8')
  } catch {
    return undefined
  }
}

/** 一个歌词字段：加密的（QRC XML 或 LRC），或 Base64 的 LRC。 */
export function decodeLyricField(field: string | undefined): string | undefined {
  if (!field || field.trim() === '') return undefined
  const decrypted = decryptLyric(field)
  if (decrypted !== undefined) return decrypted
  if (!/^[A-Za-z0-9+/=\s]+$/.test(field)) return undefined
  const decoded = Buffer.from(field, 'base64').toString('utf8')
  return decoded === '' ? undefined : decoded
}

/** 解密后的 QRC 文档的 `LyricContent="…"`；内容里可能有引号，所以到 `"/>` 才算完。 */
export function qrcContent(xml: string): string | undefined {
  if (!xml.includes('<QrcInfos')) return undefined
  const match = /LyricContent="([\s\S]*?)"\s*\/>/.exec(xml)
  return match ? unescapeHTML(match[1]) : undefined
}

const tag = (seconds: number): string => {
  const total = Math.max(0, Math.round(seconds * 100))
  const minutes = Math.floor(total / 6000)
  const rest = total - minutes * 6000
  return `[${String(minutes).padStart(2, '0')}:${String(Math.floor(rest / 100)).padStart(2, '0')}.${String(rest % 100).padStart(2, '0')}]`
}

/**
 * 逐字歌词 `[行起始ms,行时长ms]字(起始ms,时长ms)字(…)…` → LRC 的 `[mm:ss.xx]整行`（没有 `lines` 的旧 App 用）。
 * 头部标签（`[ti:…]`）原样保留。
 */
export function qrcToLRC(content: string): string {
  const lines: string[] = []
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const timed = /^\[(\d+),(\d+)\](.*)$/.exec(line)
    if (!timed) {
      if (/^\[[a-zA-Z#]+:.*\]$/.test(line)) lines.push(line)
      continue
    }
    const words = timed[3].replace(/\(\d+,\d+(?:,\d+)?\)/g, '')
    lines.push(`${tag(Number(timed[1]) / 1000)}${words}`)
  }
  return lines.join('\n')
}

/** 一个字段 → LRC 文本（QRC 转成 LRC，LRC 去掉 HTML 实体）和逐字的行（QRC 才有）；没有内容时 undefined。 */
export function lyricField(field: string | undefined): { lrc: string; words?: LyricLine[] } | undefined {
  const decoded = decodeLyricField(field)
  if (!decoded) return undefined
  const qrc = qrcContent(decoded)
  const lrc = qrc !== undefined ? qrcToLRC(qrc) : unescapeHTML(decoded).trim()
  // 没有任何时间标签的不算歌词（「此歌曲为没有填词的纯音乐」之类照样有时间标签）。
  if (!/\[\d+:\d+/.test(lrc)) return undefined
  return qrc !== undefined ? { lrc, words: parseWordTimed(qrc) } : { lrc }
}

export function lyricToLRC(field: string | undefined): string | undefined {
  return lyricField(field)?.lrc
}

/**
 * `GetPlayLyricInfo` 的 data → 协议的歌词：逐行的 LRC 总是给；原文是逐字的 QRC 时另给解析好的 `lines`（逐字时间，
 * 翻译、罗马音挂在行上，kit 的 `lyricsResponse`）。没有原文时 undefined。
 */
export function lyricsFrom(data: any): LyricsResponse | undefined {
  const original = lyricField(data?.lyric)
  if (!original) return undefined
  return lyricsResponse({
    lrc: original.lrc,
    words: original.words,
    translation: lyricToLRC(data?.trans),
    romanization: lyricToLRC(data?.roma),
  })
}
