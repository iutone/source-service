// 喜马拉雅网页端接口的公共部分：常量、宽松的 JSON 读取、编码、AES 加解密、cookie、封面、会话（凭证、请求、账号资料）。
// 照 IUMusic 的 `Music/Core/Ximalaya`（XimalayaConstants / XJSON / XimalayaCipher / XimalayaSession / XimalayaError）移植；
// 接口调研见 docs/ximalaya-web/API.md。用到的接口都不需要风控的 `xm-sign`、Referer 或签名（API.md §0）。
import { createCipheriv, createDecipheriv } from 'node:crypto'
import type { Cover, Membership, Profile } from '@iyt-source/protocol'
import { SourceError, type KeyValueStore } from '@iyt-source/kit'

export const HOST = {
  web: 'https://www.ximalaya.com',
  mobile: 'https://mobile.ximalaya.com',
  passport: 'https://passport.ximalaya.com',
  search: 'https://search.ximalaya.com',
} as const

/** 封面一律从这里取，不管响应写的是哪个主机（`fdfs.xmcdn.com` 也是）。 */
export const IMAGE_HOST = 'https://imagev2.xmcdn.com/'

/** 网页端是 Mac 上的 Safari。 */
export const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'

/** 登录 cookie：`<uid>&<token>`。名字里有 `&`，要自己拼 `Cookie` 头。 */
export const TOKEN_COOKIE = '1&_token'

/** 播放地址（`mobile-playpage/track/v3/baseInfo`）的 AES-128 key（API.md §4）。 */
export const PLAY_URL_KEY = 'aaad3e4fd540b0f79dca95606e72bf93'
/** 收听上报 `sign` 的 AES-128 key（API.md §5）。 */
export const REPORT_KEY = '72798eb33fd32602b6ecbd494cbe87fb'

const TIMEOUT = 15_000

// MARK: 宽松的 JSON（XJSON）：数字常是字符串，反之亦然；缺的块常是空对象。

/** 非空、去掉首尾空白的字符串（数字转成字符串）。 */
export function text(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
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

/** 布尔：`true` / 非零数字 / `"1"` / `"true"`。 */
export function bool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value === '1' || value.toLowerCase() === 'true'
  return undefined
}

/** id：数字或字符串；`0` 和空串算没有。 */
export function idOf(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0 ? String(Math.trunc(value)) : undefined
  if (typeof value === 'string') return value !== '' && value !== '0' ? value : undefined
  return undefined
}

export function list(value: unknown): any[] {
  return Array.isArray(value) ? value : []
}

export function isNull(value: unknown): boolean {
  return value === undefined || value === null
}

/** 接口留在标题、简介里的 HTML 实体。 */
export function htmlUnescaped(value: string): string {
  if (!value.includes('&')) return value
  let result = value
  for (const [entity, character] of [['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&quot;', '"'], ['&#39;', "'"],
    ['&apos;', "'"], ['&nbsp;', ' '], ['&#10;', '\n'], ['&#13;', '']]) {
    result = result.split(entity).join(character)
  }
  return result
}

/** 毫秒或秒的时间戳 → ISO 8601；0 和没有算没有（`Membership.date(epoch:)`）。 */
export function epochDate(value: unknown): string | undefined {
  const epoch = num(value)
  if (epoch === undefined || epoch <= 0) return undefined
  return new Date(epoch > 1e11 ? epoch : epoch * 1000).toISOString()
}

// MARK: 编码

/** 表单编码（只留 RFC 3986 的非保留字符），按 key 排序的 `k=v&…`。 */
export function encodeForm(fields: Record<string, string>): string {
  return Object.keys(fields).sort().map((key) => `${encode(key)}=${encode(fields[key])}`).join('&')
}

export function encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

// MARK: 加解密（XimalayaCipher）：AES-128-ECB、PKCS7，固定 key，base64url。

export function aesECB(data: Buffer, hexKey: string, encrypt: boolean): Buffer {
  const key = Buffer.from(hexKey, 'hex')
  const cipher = encrypt ? createCipheriv('aes-128-ecb', key, null) : createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(data), cipher.final()])
}

/** base64url（可无填充）解码；不是合法的 base64 时返回 undefined。 */
export function base64URLDecoded(value: string): Buffer | undefined {
  let base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return undefined
  base64 += '='.repeat((4 - (base64.length % 4)) % 4)
  return Buffer.from(base64, 'base64')
}

/** 解密一条 `playUrlList[].url`；不是加密地址时返回 undefined。 */
export function decryptPlayURL(encrypted: string): string | undefined {
  const data = base64URLDecoded(encrypted)
  if (!data || data.length === 0 || data.length % 16 !== 0) return undefined
  let plain: string
  try {
    plain = aesECB(data, PLAY_URL_KEY, false).toString('utf8')
  } catch {
    return undefined
  }
  if (!plain.startsWith('http')) return undefined
  // 去掉首尾空白和控制字符。
  const trimmed = plain.replace(/^[\s\u0000-\u001f\u007f]+|[\s\u0000-\u001f\u007f]+$/g, '')
  return URL.canParse(trimmed) ? trimmed : undefined
}

/** 收听上报的 `sign`：`trackId=…&startedAt=…&endedAt=…&duration=…&breakSecond=…` 加密后的 base64url（无填充）。 */
export function reportSign(plain: string): string {
  return aesECB(Buffer.from(plain, 'utf8'), REPORT_KEY, true).toString('base64url')
}

// MARK: cookie

/**
 * 响应设的 cookie，按名字。名字带 `&`（`1&_token`），通用的解析器会丢掉它，所以照 App 的做法自己读：每个 cookie 在开头
 * 或 ", " 之后；`Expires` 日期里的 ", " 后面是日子数字，不会是 `name=`。传多条 `Set-Cookie` 时先用 ", " 连起来。
 */
export function parseSetCookie(header: string | string[]): Record<string, string> {
  const joined = Array.isArray(header) ? header.join(', ') : header
  const result: Record<string, string> = {}
  for (const match of joined.matchAll(/(?:^|,\s*)([A-Za-z0-9_&.]+)=([^;,]*)/g)) {
    const value = match[2].trim()
    if (value) result[match[1]] = value
  }
  return result
}

// MARK: 封面

/** 显示尺寸（`Cover.template` 的 `{size}`）。 */
export const COVER_SIZES = [100, 180, 290, 640, 1000]

/**
 * 封面，接受响应里的各种写法（`storages/…`、`//imagev2…`、`http://fdfs…!op_type=…`），由图片主机缩放；GIF 取一帧 JPEG。
 * 不是喜马拉雅 CDN 的图原样给（不缩放）。
 */
export function cover(value: unknown): Cover | undefined {
  let path = text(value)
  if (!path) return undefined
  const bang = path.indexOf('!')
  if (bang >= 0) path = path.slice(0, bang)
  for (const prefix of ['https://', 'http://', '//']) {
    if (!path.startsWith(prefix)) continue
    path = path.slice(prefix.length)
    const slash = path.indexOf('/')
    if (slash < 0) return undefined
    const host = path.slice(0, slash)
    if (!host.endsWith('xmcdn.com')) return { template: `https://${path}` }
    path = path.slice(slash + 1)
    break
  }
  const isGIF = path.toLowerCase().endsWith('.gif')
  return { template: `${IMAGE_HOST}${path}!op_type=3&columns={size}&rows={size}${isGIF ? '&magick=jpg' : ''}` }
}

/** 封面在某个尺寸下的地址（`{size}` 换成不小于 `pixels` 的最小一档）。 */
export function coverURL(value: Cover | undefined, pixels: number): string | undefined {
  if (!value) return undefined
  const size = COVER_SIZES.find((s) => s >= pixels) ?? COVER_SIZES[COVER_SIZES.length - 1]
  return value.template.replace(/\{size\}/g, String(size))
}

// MARK: 错误（XimalayaError）

export const EXPIRED = '喜马拉雅登录已失效，请重新登录'
export const NEED_LOGIN = '需要登录喜马拉雅'
const REFUSED = '喜马拉雅拒绝了这次请求，请稍后再试'

/** 接口的失败码 → 给用户看的错误：401 / `isNeedLogin` 要登录；407 风控拒绝；924 已下架；927 地区限制。 */
export function apiError(code: number, message: string | undefined, needsLogin = false): SourceError {
  if (code === 401 || needsLogin) return new SourceError('login_required', EXPIRED)
  if (code === 407) return new SourceError('throttled', message || REFUSED)
  if (code === 924) return new SourceError('not_found', message || '该节目已下架')
  if (code === 927) return new SourceError('restricted', message || '所在地区暂时无法收听')
  return new SourceError('unavailable', message ? `${message}（${code}）` : `喜马拉雅接口错误（${code}）`, { retryable: false })
}

/** `ret` 200（`/revision`）或 0（mobile、passport、playpage）是成功；搜索主机不给 `ret`。 */
export function checked(json: any): any {
  if (json?.data?.reason === 'risk invalid') throw new SourceError('throttled', REFUSED)
  const ret = int(json?.ret)
  if (ret === undefined || ret === 200 || ret === 0) return json
  throw apiError(ret, text(json?.msg), bool(json?.isNeedLogin) ?? false)
}

// MARK: 会话

/** 登录凭证：`1&_token` 的值，`<uid>&<token>`。发的有效期几十年，服务端仍可能作废（调用报要登录）。 */
export interface Credential {
  token: string
  createdAt: string
}

export function credentialUserID(credential: Credential): string | undefined {
  const first = credential.token.split('&')[0]
  return first ? first : undefined
}

/** 资料缓存多久：manifest 每次都问账号状态，不必每次都去喜马拉雅。 */
const PROFILE_TTL = 10 * 60_000

export interface SendOptions {
  query?: Record<string, string>
  form?: Record<string, string>
  json?: unknown
  signal?: AbortSignal
}

export interface SendResult {
  json: any
  cookies: Record<string, string>
}

/** 会员：`vipExpireTime` 是剩下的天数（测得五个月左右的会员是 160）。 */
export function membership(isVip: boolean, daysLeft: number | undefined, now = Date.now()): Membership | undefined {
  if (!isVip) return undefined
  const end = daysLeft !== undefined && daysLeft > 0 && daysLeft < 36_500 ? new Date(now + daysLeft * 86_400_000).toISOString() : undefined
  return { tier: 'VIP 会员', active: true, ...(end ? { endsAt: end } : {}) }
}

/** 一个源的喜马拉雅会话：凭证（存在 `ctx.store`）、请求、账号资料。 */
export class XimalayaSession {
  private readonly store: KeyValueStore
  private credentialValue: Credential | undefined
  private cachedProfile: { profile: Profile; at: number } | undefined
  /** 最近一次读资料时是不是会员：决定最高音质。 */
  isMember = false
  /** 上次计过数的声音和它的 token（收听上报）。 */
  counted: { episodeID: string; token: string } | undefined

  constructor(store: KeyValueStore) {
    this.store = store
    const saved = store.get<Credential>('credential')
    this.credentialValue = saved && typeof saved.token === 'string' && saved.token ? saved : undefined
  }

  get credential(): Credential | undefined {
    return this.credentialValue
  }

  get isLoggedIn(): boolean {
    return this.credentialValue !== undefined
  }

  apply(credential: Credential): void {
    this.credentialValue = credential
    this.cachedProfile = undefined
    this.counted = undefined
    this.store.set('credential', credential)
  }

  clear(): void {
    this.credentialValue = undefined
    this.cachedProfile = undefined
    this.isMember = false
    this.counted = undefined
    this.store.set('credential', null)
  }

  requireLogin(): Credential {
    if (!this.credentialValue) throw new SourceError('login_required', NEED_LOGIN)
    return this.credentialValue
  }

  /** 成功的 GET（`ret` 是 200 或 0）；别的抛出。凭证被拒时清掉它。 */
  async get(host: string, path: string, query: Record<string, string> = {}, signal?: AbortSignal): Promise<any> {
    return this.check((await this.send(host, path, { query, signal })).json)
  }

  /** 成功的表单 POST。 */
  async postForm(host: string, path: string, form: Record<string, string>, signal?: AbortSignal): Promise<any> {
    return this.check((await this.send(host, path, { form, signal })).json)
  }

  /** 成功的 JSON POST（少数拒收表单的接口）。 */
  async postJSON(host: string, path: string, body: unknown, signal?: AbortSignal): Promise<any> {
    return this.check((await this.send(host, path, { json: body, signal })).json)
  }

  /** `checked`，凭证失效时顺手丢掉它。 */
  check(json: any): any {
    try {
      return checked(json)
    } catch (error) {
      if (error instanceof SourceError && error.code === 'login_required' && this.credentialValue) this.clear()
      throw error
    }
  }

  /** 一次请求，不检查：JSON 和响应设的 cookie（登录读它）。 */
  async send(host: string, path: string, options: SendOptions = {}): Promise<SendResult> {
    let url = host + path
    if (options.query && Object.keys(options.query).length) url += (path.includes('?') ? '&' : '?') + encodeForm(options.query)
    const headers: Record<string, string> = { 'user-agent': USER_AGENT, accept: 'application/json, text/plain, */*' }
    if (this.credentialValue) headers.cookie = `${TOKEN_COOKIE}=${this.credentialValue.token}; 1&remember_me=y`
    let body: string | undefined
    let method = 'GET'
    if (options.form) {
      method = 'POST'
      body = encodeForm(options.form)
      headers['content-type'] = 'application/x-www-form-urlencoded'
    } else if (options.json !== undefined) {
      method = 'POST'
      body = JSON.stringify(options.json)
      headers['content-type'] = 'application/json'
    }
    const timeout = AbortSignal.timeout(TIMEOUT)
    let response: Response
    try {
      response = await fetch(url, { method, headers, body, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout })
    } catch (error) {
      if (options.signal?.aborted) throw error
      throw new SourceError('unavailable', '连不上喜马拉雅，请稍后重试', { cause: error, retryable: true })
    }
    const raw = await response.text()
    if (!response.ok) {
      if (response.status === 429) throw new SourceError('throttled', '喜马拉雅请求太频繁，请稍后再试')
      throw new SourceError('unavailable', `喜马拉雅返回 ${response.status}（${path}）`, { retryable: response.status >= 500 })
    }
    let json: any
    try {
      json = JSON.parse(raw)
    } catch (error) {
      throw new SourceError('upstream_changed', `无法解析的返回（${Buffer.byteLength(raw)} 字节）`, { cause: error })
    }
    return { json, cookies: parseSetCookie(response.headers.getSetCookie()) }
  }

  // MARK: 账号

  /** 缓存的资料（未过期时）。 */
  get profile(): Profile | undefined {
    const cached = this.cachedProfile
    return cached && Date.now() - cached.at < PROFILE_TTL ? cached.profile : undefined
  }

  /** 过期也给：读不到账号时用。 */
  get staleProfile(): Profile | undefined {
    return this.cachedProfile?.profile
  }

  /** 昵称、头像和会员（`revision/main/getCurrentUser`）。凭证不再被接受时清掉它并抛 `login_required`。 */
  async refreshProfile(signal?: AbortSignal): Promise<Profile> {
    this.requireLogin()
    const data = (await this.get(HOST.web, '/revision/main/getCurrentUser', {}, signal))?.data ?? {}
    const id = idOf(data.uid)
    if (!id) {
      this.clear()
      throw new SourceError('login_required', EXPIRED)
    }
    const isVip = bool(data.isVip) ?? false
    const member = membership(isVip, int(data.vipExpireTime))
    const avatar = coverURL(cover(data.logoPic), 180)
    const profile: Profile = { name: text(data.nickname) ?? id, ...(avatar ? { avatarURL: avatar } : {}), ...(member ? { membership: member } : {}) }
    this.isMember = isVip
    this.cachedProfile = { profile, at: Date.now() }
    return profile
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
