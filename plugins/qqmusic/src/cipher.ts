// 网页端的请求签名和 "ag-1" 请求体加密（docs/qqmusic-web/API.md §0），即网页里虚拟机混淆的
// `__TmeWebSec_sign` / `__TmeWebSec_seccgi`。照 App 的 `QQMusicCipher` 移植。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

const HEAD = [23, 14, 6, 36, 16, 7, 19]
const TAIL = [16, 1, 32, 12, 19, 27, 8, 5]
const SCRAMBLE = [89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179]
const REQUEST_KEY = Buffer.from([189, 48, 95, 16, 208, 255, 116, 182, 239, 84, 218, 184, 53, 181, 225, 207])
const RESPONSE_KEY = [122, 63, 140, 29, 94, 155, 47, 10, 108, 77, 126, 139, 31, 58, 92, 157, 14, 43, 111, 74, 129]

/** 请求体的 `sign` 参数（`zzc…`）。 */
export function sign(body: Uint8Array | string): string {
  const digest = createHash('sha1').update(body).digest()
  const hex = digest.toString('hex').toUpperCase()
  const head = HEAD.map((i) => hex[i]).join('')
  const tail = TAIL.map((i) => hex[i]).join('')
  const middle = Buffer.from(digest.map((byte, i) => byte ^ SCRAMBLE[i])).toString('base64').replace(/[/+=\\]/g, '')
  return `zzc${head}${middle}${tail}`.toLowerCase()
}

/** `encoding=ag-1` 的请求体：AES-128-GCM，随机 12 字节 nonce 在前、tag 在后，Base64。 */
export function encrypt(body: Uint8Array | string, nonce: Uint8Array = randomBytes(12)): string {
  const cipher = createCipheriv('aes-128-gcm', REQUEST_KEY, nonce)
  const sealed = Buffer.concat([cipher.update(body), cipher.final()])
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString('base64')
}

/** `encrypt` 的逆（测试用）。 */
export function decryptRequest(base64: string): Buffer {
  const combined = Buffer.from(base64, 'base64')
  const decipher = createDecipheriv('aes-128-gcm', REQUEST_KEY, combined.subarray(0, 12))
  decipher.setAuthTag(combined.subarray(combined.length - 16))
  return Buffer.concat([decipher.update(combined.subarray(12, combined.length - 16)), decipher.final()])
}

/** `ag-1` 的响应体：与循环的密钥异或。 */
export function decryptResponse(data: Uint8Array): Buffer {
  const out = Buffer.alloc(data.length)
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ RESPONSE_KEY[i % RESPONSE_KEY.length]
  return out
}

/** 一个 key 的 `g_tk`（网页随凭证一起带）：从 5381 起 `h += (h << 5) + c`。 */
export function gtk(key: string): number {
  let hash = 5381
  for (const char of key) hash = (hash + (hash << 5) + char.codePointAt(0)!) & 0x7fffffff
  return hash
}

/** ptlogin 的 `ptqrtoken`：从 0 起 `h = h * 33 + c`。 */
export function hash33(value: string): number {
  let hash = 0
  for (const char of value) hash = ((hash << 5) + hash + char.codePointAt(0)!) & 0x7fffffff
  return hash
}
