// 网易云音乐的会话（照 App 的 NetEaseSession / NetEaseCredential / NetEaseError / NetEaseConstants）：
// 每个请求都按桌面客户端的样子走 eapi（docs/netease-web/API.md §0.1）；设备 id、登录凭证存在 `ctx.store`，
// cookie 自己拼，不用 cookie jar。
import { randomUUID } from 'node:crypto'
import type { AudioQuality, Profile } from '@iyt-source/protocol'
import { SourceError, type KeyValueStore } from '@iyt-source/kit'
import { decryptResponse, eapiParams } from './cipher.ts'
import { int, num, text } from './json.ts'

/** 所有请求都走客户端网关：网页的 weapi 扫码登录会被风控（8821），红心会被拒（-460）。 */
export const GATEWAY = 'https://interface.music.163.com/eapi/'
/** 桌面客户端的身份，`header` 字段和 cookie 里都带。 */
export const CLIENT_FIELDS: Record<string, string> = {
  os: 'pc', appver: '3.1.17.204416', osver: 'Microsoft-Windows-10-Professional-build-19045-64bit',
  channel: 'netease', mobilename: '',
}
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.1.17.204416'
const TIMEOUT = 15_000
/** 资料缓存多久：manifest 每次都问账号状态，不必每次都去网易云。 */
const PROFILE_TTL = 10 * 60_000

// MARK: 错误

export const SESSION_EXPIRED = '网易云音乐登录已失效，请重新登录'
export const REFUSED = '网易云音乐拒绝了请求，请稍后再试'
/** 301：没登录，或凭证不再被接受。 */
export const LOGIN_CODES = new Set([301])
/** 风控（-460、-462、8821）：凭证留着，过会儿再试。 */
export const REFUSAL_CODES = new Set([-460, -462, 8821])

/** 接口的 `code`（不是 200 时）→ SourceError。 */
export function apiError(code: number, message: string | undefined): SourceError {
  if (LOGIN_CODES.has(code)) return new SourceError('login_required', SESSION_EXPIRED)
  if (REFUSAL_CODES.has(code)) return new SourceError('throttled', message || REFUSED)
  if (code === 404) return new SourceError('not_found', message ? `${message}（${code}）` : '找不到这个内容')
  if (code === 400) return new SourceError('bad_request', message ? `${message}（${code}）` : `网易云音乐接口错误（${code}）`)
  return new SourceError('unavailable', message ? `${message}（${code}）` : `网易云音乐接口错误（${code}）`, { retryable: false })
}

export function loginRequired(): SourceError {
  return new SourceError('login_required', '需要登录网易云音乐')
}

/** 网易云的 id 都是数字（歌单可到 11 位，仍在 2^53 以内）。 */
export function numberID(id: string): number {
  if (!/^\d{1,16}$/.test(id)) throw new SourceError('bad_request', `不是网易云音乐的 id：${id}`)
  return Number(id)
}

/** `[1,2,3]`：接口收 id 列表的方式，一个 JSON 串。 */
export function idList(ids: string[]): string {
  return `[${ids.join(',')}]`
}

// MARK: 凭证

/** 扫码登录写下的 cookie（API.md §1.1）。 */
export interface Credential {
  /** `MUSIC_U`：每个登录后的请求都带；180 天。 */
  musicU: string
  /** `MUSIC_R_U`：只发给 `login/token/refresh`。 */
  refreshU?: string
  /** `__csrf`：过期（15 天）时服务端在响应里续。 */
  csrf?: string
  /** 账号 id，`nuser/account/get` 之后才知道。 */
  userID?: string
  /** ISO 8601。 */
  createdAt: string
}

export function credentialFromCookies(cookies: Record<string, string>, now = new Date()): Credential | undefined {
  const musicU = cookies.MUSIC_U
  if (!musicU) return undefined
  const credential: Credential = { musicU, createdAt: now.toISOString() }
  if (cookies.MUSIC_R_U) credential.refreshU = cookies.MUSIC_R_U
  if (cookies.__csrf) credential.csrf = cookies.__csrf
  return credential
}

/** 响应的 `Set-Cookie`，按名字（路径、域不管），空值不要。 */
export function cookiesOf(setCookies: string[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const header of setCookies) {
    const pair = header.split(';', 1)[0]
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index).trim()
    const value = pair.slice(index + 1).trim()
    if (name && value) result[name] = value
  }
  return result
}

// MARK: 会员

/** 持有的最高档（黑胶SVIP > 黑胶VIP > 音乐包）和它能听的最高音质；会员不是必须的，免费账号照样能播。 */
export function membership(vip: any, now = Date.now()): { membership?: Profile['membership']; quality: AudioQuality } {
  const tiers: { key: string; title: string; quality: AudioQuality }[] = [
    { key: 'redplus', title: '黑胶SVIP', quality: 'spatialMultichannel' },
    { key: 'associator', title: '黑胶VIP', quality: 'hiResSurround' },
    { key: 'musicPackage', title: '音乐包', quality: 'high' },
  ]
  let expired: Profile['membership']
  for (const tier of tiers) {
    if ((int(vip?.[tier.key]?.vipCode) ?? 0) <= 0) continue
    const epoch = num(vip[tier.key].expireTime)
    const endsAt = epoch && epoch > 0 ? (epoch > 1e11 ? epoch : epoch * 1000) : undefined
    const active = endsAt === undefined || endsAt > now
    const result: NonNullable<Profile['membership']> = { tier: tier.title, active }
    if (endsAt !== undefined) result.endsAt = new Date(endsAt).toISOString()
    if (active) return { membership: result, quality: tier.quality }
    expired ??= result
  }
  return { membership: expired, quality: 'high' }
}

// MARK: 会话

export interface SendResult {
  json: any
  cookies: Record<string, string>
}

/** 一个源的网易云会话：设备 id、凭证（`ctx.store`）、匿名访客 cookie（`NMTID`）、请求。 */
export class NetEaseSession {
  readonly deviceID: string
  private readonly store: KeyValueStore
  private credentialValue: Credential | undefined
  private visitor: string | undefined
  private cachedProfile: { profile: Profile; at: number } | undefined
  private renewed = false
  /** 会员能听的最高音质，最近一次读资料时的。 */
  maximumQuality: AudioQuality = 'high'
  /** 测试替换用。 */
  fetcher: typeof fetch = (input, init) => fetch(input, init)

  constructor(store: KeyValueStore) {
    this.store = store
    let device = store.get<string>('device')
    if (typeof device !== 'string' || device === '') {
      device = (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 52).toUpperCase()
      store.set('device', device)
    }
    this.deviceID = device
    const saved = store.get<Credential>('credential')
    this.credentialValue = saved?.musicU ? saved : undefined
  }

  get credential(): Credential | undefined {
    return this.credentialValue
  }

  get isLoggedIn(): boolean {
    return this.credentialValue !== undefined
  }

  get userID(): string | undefined {
    return this.credentialValue?.userID
  }

  requireUserID(): string {
    const id = this.credentialValue?.userID
    if (!id) throw loginRequired()
    return id
  }

  apply(credential: Credential): void {
    this.credentialValue = credential
    this.cachedProfile = undefined
    this.renewed = true
    this.store.set('credential', credential)
  }

  clear(): void {
    this.credentialValue = undefined
    this.cachedProfile = undefined
    this.maximumQuality = 'high'
    this.store.set('credential', null)
  }

  /** 客户端的字段、账号的 cookie 和请求 id；`MUSIC_R_U` 只在续期时带。 */
  cookieFields(refresh = false, now = Date.now()): Record<string, string> {
    const fields: Record<string, string> = { ...CLIENT_FIELDS }
    fields.deviceId = this.deviceID
    fields.buildver = String(Math.floor(now / 1000))
    fields.resolution = '1920x1080'
    fields.requestId = `${now}_${String(Math.floor(Math.random() * 1000)).padStart(4, '0')}`
    if (this.visitor) fields.NMTID = this.visitor
    const credential = this.credentialValue
    if (credential) {
      fields.MUSIC_U = credential.musicU
      fields.__csrf = credential.csrf ?? ''
      if (refresh && credential.refreshU) fields.MUSIC_R_U = credential.refreshU
    }
    return fields
  }

  /** 一次 eapi 调用；`code` 不是 200 时抛出。 */
  async call(path: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<any> {
    const { json } = await this.send(path, params, { signal })
    const code = int(json?.code)
    if (code !== undefined && code !== 200) {
      throw apiError(code, text(json?.message) ?? text(json?.msg))
    }
    return json
  }

  /** 一次 eapi 调用，不查 `code`：JSON 和响应设置的 cookie（扫码登录读它们）。 */
  async send(path: string, params: Record<string, unknown> = {}, options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<SendResult> {
    if (!path.startsWith('/api/')) throw new Error(`eapi path must start with /api/: ${path}`)
    const fields = this.cookieFields(options.refresh)
    const json = JSON.stringify({ ...params, header: JSON.stringify(fields) })
    const timeout = AbortSignal.timeout(TIMEOUT)
    let response: Response
    try {
      response = await this.fetcher(GATEWAY + path.slice('/api/'.length), {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': USER_AGENT,
          cookie: Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join('; '),
        },
        body: `params=${eapiParams(path, json)}`,
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      })
    } catch (error) {
      if (options.signal?.aborted) throw error
      throw new SourceError('unavailable', '连不上网易云音乐，请稍后重试', { cause: error, retryable: true })
    }
    const data = Buffer.from(await response.arrayBuffer())
    if (!response.ok) {
      if (response.status === 429) throw new SourceError('throttled', '网易云音乐请求太频繁，请稍后再试')
      throw new SourceError('unavailable', `网易云音乐返回 HTTP ${response.status}`, { retryable: response.status >= 500 })
    }
    const cookies = cookiesOf(response.headers.getSetCookie())
    this.absorb(cookies)
    const payload = decryptResponse(data)
    try {
      if (payload.length === 0) throw new Error('empty')
      return { json: JSON.parse(payload.toString('utf8')), cookies }
    } catch (error) {
      throw new SourceError('upstream_changed', `网易云音乐返回了无法解析的响应（${data.length} 字节）`, { cause: error })
    }
  }

  /** 服务端续的东西：过期的 `__csrf`、访客 id。 */
  private absorb(cookies: Record<string, string>): void {
    if (cookies.NMTID) this.visitor = cookies.NMTID
    const credential = this.credentialValue
    const csrf = cookies.__csrf
    if (!credential || !csrf || csrf === credential.csrf) return
    this.credentialValue = { ...credential, csrf }
    this.store.set('credential', this.credentialValue)
  }

  // MARK: 账号

  /** 缓存的资料（未过期时）。 */
  get profile(): Profile | undefined {
    const cached = this.cachedProfile
    return cached && Date.now() - cached.at < PROFILE_TTL ? cached.profile : undefined
  }

  get staleProfile(): Profile | undefined {
    return this.cachedProfile?.profile
  }

  /** 昵称、头像和会员（API.md §1.2），缓存给别的模块用。凭证失效时清掉并抛 `login_required`。 */
  async refreshProfile(signal?: AbortSignal): Promise<Profile> {
    const credential = this.credentialValue
    if (!credential) throw loginRequired()
    let account: any
    try {
      account = await this.call('/api/nuser/account/get', {}, signal)
    } catch (error) {
      // 读账号时被说没登录：凭证不再被接受，丢掉（App 的 restoreSession 也这样）。
      if (error instanceof SourceError && error.code === 'login_required') this.clear()
      throw error
    }
    const profileJSON = account?.profile ?? {}
    const id = text(account?.account?.id) ?? text(profileJSON.userId)
    if (!id) {
      this.clear()
      throw new SourceError('login_required', SESSION_EXPIRED)
    }
    if (credential.userID !== id && this.credentialValue) {
      this.credentialValue = { ...this.credentialValue, userID: id }
      this.store.set('credential', this.credentialValue)
    }
    // 会员不是必须的：读不到照样能播。
    let vip: any
    try {
      vip = (await this.call('/api/music-vip-membership/client/vip/info', { userId: id }, signal))?.data
    } catch {
      vip = undefined
    }
    const { membership: held, quality } = membership(vip)
    const profile: Profile = { name: text(profileJSON.nickname) ?? id }
    const avatar = httpsURL(profileJSON.avatarUrl)
    if (avatar) profile.avatarURL = avatar
    if (held) profile.membership = held
    this.cachedProfile = { profile, at: Date.now() }
    this.maximumQuality = quality
    return profile
  }

  /** `login/token/refresh` 带 `MUSIC_R_U`（API.md §1.2）；尽力而为，`MUSIC_U` 本来就有 180 天。每个进程一次。 */
  async renew(): Promise<void> {
    if (this.renewed || !this.credentialValue?.refreshU) return
    this.renewed = true
    try {
      await this.send('/api/login/token/refresh', {}, { refresh: true })
    } catch {
      // 尽力而为。
    }
  }
}

/** 图片、头像地址：省略协议的、http 的都改成 https。 */
export function httpsURL(value: unknown): string | undefined {
  let url = text(value)
  if (!url) return undefined
  if (url.startsWith('//')) url = `https:${url}`
  if (url.startsWith('http://')) url = `https://${url.slice('http://'.length)}`
  return /^https?:\/\//.test(url) ? url : undefined
}
