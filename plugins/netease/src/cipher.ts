// 客户端 eapi 的请求体（docs/netease-web/API.md §0.1，照 App 的 NetEaseCipher）：
// `<path>-36cd479b6b5-<json>-36cd479b6b5-<md5>` 用固定密钥做 AES-128-ECB（PKCS7），大写十六进制。
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto'

export const EAPI_KEY = Buffer.from('e82ckenh8dichen8', 'utf8')
export const SEPARATOR = '-36cd479b6b5-'

/** 表单的 `params`：`path` 是 `/api/…`（不带 `/eapi` 前缀），`json` 是业务 JSON 文本。 */
export function eapiParams(path: string, json: string): string {
  const digest = createHash('md5').update(`nobody${path}use${json}md5forencrypt`, 'utf8').digest('hex')
  return encrypt(Buffer.from(`${path}${SEPARATOR}${json}${SEPARATOR}${digest}`, 'utf8')).toString('hex').toUpperCase()
}

export function encrypt(data: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', EAPI_KEY, null)
  return Buffer.concat([cipher.update(data), cipher.final()])
}

/** 加密的响应（`e_r`）解开；明文 JSON 原样返回。解不开时返回原样。 */
export function decryptResponse(data: Buffer): Buffer {
  if (data.length === 0 || data[0] === 0x7b /* { */ || data.length % 16 !== 0) return data
  try {
    const decipher = createDecipheriv('aes-128-ecb', EAPI_KEY, null)
    return Buffer.concat([decipher.update(data), decipher.final()])
  } catch {
    return data
  }
}
