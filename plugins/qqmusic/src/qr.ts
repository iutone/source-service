// QQ 扫码登录的二维码只给 PNG（ptqrshow，约 440 字节），App 要的是二维码的内容（自己画）。App 用 CoreImage 解；
// 这里没有图像库，就解这一种图：服务器画的、横平竖直、无噪点的码。PNG 解码（不隔行，任意位深 / 颜色类型）+
// 按模块取样 + 标准的 QR 解码（格式信息、去掩码、按纠错块拆开、按模式读数据）；不做纠错（画出来的码没有错）。

import { inflateSync } from 'node:zlib'

interface Bitmap {
  width: number
  height: number
  /** true 是深色。 */
  dark: (x: number, y: number) => boolean
}

// MARK: PNG

export function decodePNG(data: Uint8Array): Bitmap {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG')
  let offset = 8
  let width = 0
  let height = 0
  let depth = 0
  let colorType = 0
  let interlace = 0
  let palette: Buffer | undefined
  let transparency: Buffer | undefined
  const idat: Buffer[] = []
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('latin1', offset + 4, offset + 8)
    const body = buffer.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      depth = body[8]
      colorType = body[9]
      interlace = body[12]
    } else if (type === 'PLTE') palette = body
    else if (type === 'tRNS') transparency = body
    else if (type === 'IDAT') idat.push(body)
    else if (type === 'IEND') break
    offset += 12 + length
  }
  if (!width || !height) throw new Error('PNG without IHDR')
  if (interlace) throw new Error('interlaced PNG')
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType]
  if (!channels) throw new Error(`PNG color type ${colorType}`)
  const raw = inflateSync(Buffer.concat(idat))
  const bitsPerPixel = channels * depth
  const stride = Math.ceil((width * bitsPerPixel) / 8)
  const step = Math.max(1, bitsPerPixel >> 3)
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const out = pixels.subarray(y * stride, (y + 1) * stride)
    const previous = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : undefined
    for (let i = 0; i < stride; i++) {
      const a = i >= step ? out[i - step] : 0
      const b = previous ? previous[i] : 0
      const c = previous && i >= step ? previous[i - step] : 0
      let value = line[i]
      if (filter === 1) value += a
      else if (filter === 2) value += b
      else if (filter === 3) value += (a + b) >> 1
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      out[i] = value & 0xff
    }
  }
  const max = (1 << depth) - 1
  const sample = (y: number, index: number): number => {
    const row = y * stride
    if (depth === 8) return pixels[row + index]
    if (depth === 16) return pixels[row + index * 2]
    const bit = index * depth
    return ((pixels[row + (bit >> 3)] >> (8 - depth - (bit & 7))) & max) * (255 / max)
  }
  const luminance = (x: number, y: number): number => {
    const base = x * channels
    let r: number
    let g: number
    let b: number
    let alpha = 255
    if (colorType === 3) {
      const index = depth === 8 ? pixels[y * stride + x] : sample(y, x) / (255 / max)
      r = palette?.[index * 3] ?? 0
      g = palette?.[index * 3 + 1] ?? 0
      b = palette?.[index * 3 + 2] ?? 0
      alpha = transparency && index < transparency.length ? transparency[index] : 255
    } else if (channels <= 2) {
      r = g = b = sample(y, base)
      if (channels === 2) alpha = sample(y, base + 1)
    } else {
      r = sample(y, base)
      g = sample(y, base + 1)
      b = sample(y, base + 2)
      if (channels === 4) alpha = sample(y, base + 3)
    }
    // 透明当白底。
    const lum = 0.299 * r + 0.587 * g + 0.114 * b
    return (lum * alpha + 255 * (255 - alpha)) / 255
  }
  return { width, height, dark: (x, y) => luminance(x, y) < 128 }
}

// MARK: 取样

/** 码的模块矩阵（true 深色）：外框是深色像素的包围盒，模块边长由左上定位图形（7 个模块宽）量出。 */
export function sampleModules(bitmap: Bitmap): boolean[][] {
  let left = bitmap.width
  let top = bitmap.height
  let right = -1
  let bottom = -1
  for (let y = 0; y < bitmap.height; y++) {
    for (let x = 0; x < bitmap.width; x++) {
      if (!bitmap.dark(x, y)) continue
      if (x < left) left = x
      if (x > right) right = x
      if (y < top) top = y
      if (y > bottom) bottom = y
    }
  }
  if (right < 0) throw new Error('blank image')
  let run = 0
  while (left + run <= right && bitmap.dark(left + run, top)) run++
  const moduleSize = run / 7
  const size = Math.round((right - left + 1) / moduleSize)
  if (size < 21 || (size - 17) % 4 !== 0) throw new Error(`not a QR code (${size} modules)`)
  const scale = (right - left + 1) / size
  const modules: boolean[][] = []
  for (let row = 0; row < size; row++) {
    const line: boolean[] = []
    for (let column = 0; column < size; column++) {
      line.push(bitmap.dark(Math.floor(left + (column + 0.5) * scale), Math.floor(top + (row + 0.5) * scale)))
    }
    modules.push(line)
  }
  return modules
}

// MARK: 解码

// 每块的纠错码字数和块数，下标是版本（0 不用），按纠错等级 L、M、Q、H。
const ECC_CODEWORDS_PER_BLOCK = [
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
]
const NUM_BLOCKS = [
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
]
/** 格式信息里纠错等级的两位 → 上表的行（L=01、M=00、Q=11、H=10）。 */
const LEVEL_ROW: Record<number, number> = { 1: 0, 0: 1, 3: 2, 2: 3 }

function rawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2
    result -= (25 * align - 10) * align - 55
    if (version >= 7) result -= 36
  }
  return result
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return []
  const count = Math.floor(version / 7) + 2
  const size = version * 4 + 17
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2
  const result = [6]
  for (let position = size - 7; result.length < count; position -= step) result.splice(1, 0, position)
  return result
}

/** 15 位格式信息的全部合法值（BCH 编码后异或 0x5412）。 */
function formatWord(data: number): number {
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  return ((data << 10) | rem) ^ 0x5412
}

function functionModules(version: number): boolean[][] {
  const size = version * 4 + 17
  const marked = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const mark = (x: number, y: number, w: number, h: number) => {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) {
        const xx = x + dx
        const yy = y + dy
        if (xx >= 0 && yy >= 0 && xx < size && yy < size) marked[yy][xx] = true
      }
    }
  }
  // 定位图形和分隔符、时序线、格式信息、暗模块。
  mark(0, 0, 9, 9)
  mark(size - 8, 0, 8, 9)
  mark(0, size - 8, 9, 8)
  mark(6, 0, 1, size)
  mark(0, 6, size, 1)
  const positions = alignmentPositions(version)
  for (const ax of positions) {
    for (const ay of positions) {
      if ((ax === 6 && ay === 6) || (ax === 6 && ay === positions[positions.length - 1]) || (ay === 6 && ax === positions[positions.length - 1])) continue
      mark(ax - 2, ay - 2, 5, 5)
    }
  }
  if (version >= 7) {
    mark(size - 11, 0, 3, 6)
    mark(0, size - 11, 6, 3)
  }
  return marked
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

/** 模块矩阵（`modules[行][列]`，true 深色）里的内容；不是码或读不通时抛错。 */
export function decodeModules(modules: boolean[][]): string {
  const size = modules.length
  const version = (size - 17) / 4
  if (!Number.isInteger(version) || version < 1 || version > 40) throw new Error('bad QR size')
  const at = (x: number, y: number) => modules[y][x]

  // 格式信息：左上的那一份（bit i 的位置同 Nayuki 的 drawFormatBits）。
  let read = 0
  for (let i = 0; i <= 5; i++) read |= Number(at(8, i)) << i
  read |= Number(at(8, 7)) << 6
  read |= Number(at(8, 8)) << 7
  read |= Number(at(7, 8)) << 8
  for (let i = 9; i < 15; i++) read |= Number(at(14 - i, 8)) << i
  let best = { distance: 99, data: 0 }
  for (let data = 0; data < 32; data++) {
    let diff = formatWord(data) ^ read
    let distance = 0
    while (diff) {
      distance += diff & 1
      diff >>>= 1
    }
    if (distance < best.distance) best = { distance, data }
  }
  if (best.distance > 3) throw new Error('unreadable format information')
  const level = LEVEL_ROW[best.data >> 3]
  const mask = MASKS[best.data & 7]

  // 码字：从右下起两列一组，之字形，跳过第 6 列和功能区。
  const functional = functionModules(version)
  const totalCodewords = Math.floor(rawDataModules(version) / 8)
  const codewords = new Uint8Array(totalCodewords)
  let bit = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vertical = 0; vertical < size; vertical++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vertical : vertical
        if (functional[y][x] || bit >= totalCodewords * 8) continue
        const value = at(x, y) !== mask(x, y)
        if (value) codewords[bit >> 3] |= 0x80 >> (bit & 7)
        bit++
      }
    }
  }

  // 按块拆开：先是各块的数据码字交错，后是纠错码字。
  const blocks = NUM_BLOCKS[level][version]
  const eccLength = ECC_CODEWORDS_PER_BLOCK[level][version]
  const shortBlocks = blocks - (totalCodewords % blocks)
  const shortLength = Math.floor(totalCodewords / blocks)
  const dataLengths = Array.from({ length: blocks }, (_, i) => shortLength - eccLength + (i < shortBlocks ? 0 : 1))
  const blockData = dataLengths.map((length) => new Uint8Array(length))
  let index = 0
  for (let i = 0; i < Math.max(...dataLengths); i++) {
    for (let b = 0; b < blocks; b++) if (i < dataLengths[b]) blockData[b][i] = codewords[index++]
  }
  const data = Buffer.concat(blockData)

  // 数据段：数字 / 字母数字 / 字节；ECI、汉字不支持（登录码用不到）。
  let position = 0
  const take = (count: number): number => {
    let value = 0
    for (let i = 0; i < count; i++) {
      const byte = data[(position + i) >> 3] ?? 0
      value = (value << 1) | ((byte >> (7 - ((position + i) & 7))) & 1)
    }
    position += count
    return value
  }
  const sizeClass = version <= 9 ? 0 : version <= 26 ? 1 : 2
  const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'
  const bytes: number[] = []
  while (position + 4 <= data.length * 8) {
    const mode = take(4)
    if (mode === 0) break
    if (mode === 4) {
      const count = take([8, 16, 16][sizeClass])
      for (let i = 0; i < count; i++) bytes.push(take(8))
    } else if (mode === 2) {
      let count = take([9, 11, 13][sizeClass])
      for (; count >= 2; count -= 2) {
        const value = take(11)
        bytes.push(ALNUM.charCodeAt(Math.floor(value / 45)), ALNUM.charCodeAt(value % 45))
      }
      if (count === 1) bytes.push(ALNUM.charCodeAt(take(6)))
    } else if (mode === 1) {
      let count = take([10, 12, 14][sizeClass])
      for (; count >= 3; count -= 3) bytes.push(...Buffer.from(String(take(10)).padStart(3, '0')))
      if (count === 2) bytes.push(...Buffer.from(String(take(7)).padStart(2, '0')))
      else if (count === 1) bytes.push(...Buffer.from(String(take(4))))
    } else {
      throw new Error(`unsupported QR mode ${mode}`)
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** 二维码 PNG 的内容。 */
export function decodeQRImage(png: Uint8Array): string {
  return decodeModules(sampleModules(decodePNG(png)))
}
