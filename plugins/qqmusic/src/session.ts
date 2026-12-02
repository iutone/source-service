// QQ音乐的会话：设备 guid、登录凭证（存在 `ctx.store`）、网关请求（签名 + ag-1 加密，失败时退回明文通道）、
// musickey 续期、账号资料和会员。照 App 的 `QQMusicSession` / `QQMusicCredential` / `QQMusicAccountService` 移植
// （docs/qqmusic-web/API.md §0、§1.3，MINE.md §1）。
import { randomInt } from 'node:crypto'
import type { AudioQuality, Membership, Profile } from '@iyt-source/protocol'
import { SourceError, type KeyValueStore } from '@iyt-source/kit'
import { decryptResponse, encrypt, gtk, sign } from './cipher.ts'
import { date, idOf, int, num, plain, text } from './json.ts'

/** 网页端的 `comm.cv`（ryqq）。 */
export const WEB_VERSION = 4_747_474
export const PLAIN_GATEWAY = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
export const SIGNED_GATEWAY = 'https://u6.y.qq.com/cgi-bin/musics.fcg'
export const REFERER = 'https://y.qq.com/'
export const ORIGIN = 'https://y.qq.com'
export const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
/** 音频 CDN；取流响应的 `sip` 里的主机也行。 */
export const STREAM_HOST = 'https://ws6.stream.qqmusic.qq.com/'
/** 图片服务器有的方形尺寸，别的 404。 */
export const ARTWORK_SIZES = [68, 90, 120, 150, 300, 500, 800, 1200]

const TIMEOUT = 15_000
/** 签名通道出错后改走明文通道多久。 */
const PLAIN_FALLBACK = 600_000
const PROFILE_TTL = 10 * 60_000

/** 凭证失效的码（104400 也表示「没有这张专辑」，不算）。 */
export const LOGIN_CODES = new Set([1000, 101010, 104401])

export const EXPIRED = 'QQ音乐登录已失效，请重新登录'

/** 网关里一个模块的报错，带上它的码（有的调用按码另作处理）。 */
export class QQMusicAPIError extends SourceError {
  readonly apiCode: number

  constructor(apiCode: number, message: string) {
    super('unavailable', message ? `${message}（${apiCode}）` : `QQ音乐接口错误（${apiCode}）`, { retryable: false })
    this.apiCode = apiCode
  }
}

/** 连不上（断网、超时）：不该把会话切到明文通道。 */
class NetworkError extends SourceError {}

export function apiError(code: number, message?: string): SourceError {
  return LOGIN_CODES.has(code) ? new SourceError('login_required', EXPIRED) : new QQMusicAPIError(code, message ?? '')
}

export const invalid = (detail: string) => new SourceError('upstream_changed', `QQ音乐返回了无法识别的数据：${detail}`)

/** `music.login.LoginServer.Login` / `QQConnectLogin.LoginServer.QQLogin` 给的账号（API.md §1）。 */
export interface Credential {
  /** 账号 id（QQ 号，微信账号是 19 位的 wxuin）。 */
  musicID: string
  /** 作为 `comm.authst` 发送；活 `keyLifetime` 秒（3 天），用 `LoginServer.Login` 续期。 */
  musicKey: string
  /** 毫秒。 */
  keyCreatedAt: number
  /** 秒。 */
  keyLifetime: number
  refreshKey?: string
  refreshToken?: string
  openID?: string
  accessToken?: string
  /** `tmeLoginType`：1 微信，2 QQ。 */
  loginType: number
  /** euin，几个老接口要。 */
  encryptedUin?: string
}

/** 登录 / 续期响应的 `data` → 凭证；`previous` 补续期没给的字段。 */
export function credentialFrom(data: any, previous?: Credential, now = Date.now()): Credential {
  const musicID = idOf(data?.musicid) ?? idOf(data?.str_musicid)
  const musicKey = text(data?.musickey)
  if (!musicID || !musicKey) throw invalid('登录响应缺少 musicid / musickey')
  const keep = (value: unknown, old: string | undefined) => text(value) ?? old
  const created = num(data?.musickeyCreateTime)
  const lifetime = num(data?.keyExpiresIn)
  const loginType = int(data?.loginType)
  return {
    musicID,
    musicKey,
    keyCreatedAt: created ? created * 1000 : now,
    keyLifetime: lifetime && lifetime > 0 ? lifetime : previous?.keyLifetime ?? 259_200,
    refreshKey: keep(data?.refresh_key, previous?.refreshKey),
    refreshToken: keep(data?.refresh_token, previous?.refreshToken),
    openID: keep(data?.openid, previous?.openID),
    accessToken: keep(data?.access_token, previous?.accessToken),
    loginType: loginType && loginType > 0 ? loginType : previous?.loginType ?? 2,
    encryptedUin: keep(data?.encryptUin, previous?.encryptedUin),
  }
}

export const keyExpiresAt = (credential: Credential) => credential.keyCreatedAt + credential.keyLifetime * 1000
/** 过了一半寿命就续。 */
export const needsRenewal = (credential: Credential, now = Date.now()) => now >= credential.keyCreatedAt + (credential.keyLifetime * 1000) / 2
export const canRenew = (credential: Credential) => Boolean(credential.refreshKey || credential.refreshToken)

/** 网关里的一次模块调用。 */
export interface QMRequest {
  module: string
  method: string
  param: Record<string, unknown>
}

export const qm = (module: string, method: string, param: Record<string, unknown> = {}): QMRequest => ({ module, method, param })

export type Channel = 'encrypted' | 'signed' | 'plain'

export type QMResult = { ok: true; data: any } | { ok: false; error: SourceError }

export function unwrap(result: QMResult): any {
  if (!result.ok) throw result.error
  return result.data
}

/** 网关响应拆成各模块的结果；网关级的错误直接抛。 */
export function results(response: any, count: number): QMResult[] {
  const code = int(response?.code)
  if (code !== undefined && code !== 0) throw apiError(code)
  return Array.from({ length: count }, (_, index): QMResult => {
    const item = response?.[`req_${index}`]
    if (item === undefined || item === null) return { ok: false, error: invalid(`缺少 req_${index}`) }
    const itemCode = int(item.code) ?? 0
    if (itemCode !== 0) {
      const message = text(item.data?.errMsg) ?? text(item.data?.msg) ?? text(item.msg)
      return { ok: false, error: apiError(itemCode, message) }
    }
    return { ok: true, data: item.data ?? {} }
  })
}

/** 网关响应体：JSON；几个写接口回 GBK。 */
export function parseBody(data: Uint8Array): any {
  if (data.length === 0) throw invalid('空响应')
  try {
    return JSON.parse(Buffer.from(data).toString('utf8'))
  } catch {
    try {
      return JSON.parse(new TextDecoder('gb18030').decode(data))
    } catch {
      throw invalid(`无法解析的响应（${data.length} 字节）`)
    }
  }
}

/** 会员档（超级会员 > 豪华绿钻 > 绿钻 > 付费包）和它能播的最高音质。每首歌最终以服务器为准。 */
export function membership(vip: any, now = Date.now()): { membership?: Membership; quality: AudioQuality } {
  const tiers: [string, string, string, AudioQuality][] = [
    ['HugeVip', 'HugeVipEnd', '超级会员', 'spatialMultichannel'],
    ['iSuperVip', 'superEndTime', '豪华绿钻', 'hiRes'],
    ['iVipFlag', 'sOverDateTime', '绿钻', 'lossless'],
    ['itwelve', 'twelveEndTime', '豪华付费包', 'high'],
    ['ieight', 'eightEndTime', '付费音乐包', 'high'],
  ]
  let expired: Membership | undefined
  for (const [flag, end, tier, quality] of tiers) {
    if ((int(vip?.[flag]) ?? 0) <= 0) continue
    const endsAt = date(vip?.[end])
    const active = endsAt ? endsAt.getTime() > now : true
    const entry: Membership = { tier, active, ...(endsAt ? { endsAt: endsAt.toISOString() } : {}) }
    if (active) return { membership: entry, quality }
    expired ??= entry
  }
  return { membership: expired, quality: 'high' }
}

/** `http://`、省略协议的图片地址统一成 https。 */
export function httpsURL(value: unknown): string | undefined {
  let url = text(value)
  if (!url) return undefined
  if (url.startsWith('//')) url = `https:${url}`
  if (url.startsWith('http://')) url = `https://${url.slice('http://'.length)}`
  return /^https:\/\//.test(url) ? url : undefined
}

export interface CallOptions {
  /** 覆盖默认 comm 的字段。 */
  comm?: Record<string, unknown>
  /** 指定通道（不退回明文）。 */
  channel?: Channel
  signal?: AbortSignal
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    const abort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/** 一个源的 QQ音乐会话。 */
export class QQMusicSession {
  /** 取流地址绑定的 10 位设备 id；不能是 `1234567890`（会被拒为 `invalidq`）。 */
  readonly guid: string
  channel: Channel
  private readonly store: KeyValueStore
  private credentialValue: Credential | undefined
  private cachedProfile: { profile: Profile; at: number } | undefined
  /** 上次读资料时会员能播的最高音质。 */
  maximumQuality: AudioQuality = 'standard'
  private renewal: Promise<void> | undefined
  private plainUntil = 0
  private plainReason: string | undefined
  /** 没写进凭证前从「我喜欢」学到的 euin。 */
  learnedEncryptedUin: { musicID: string; euin: string } | undefined

  constructor(store: KeyValueStore, channel: Channel = 'encrypted') {
    this.store = store
    this.channel = channel
    let guid = store.get<string>('guid')
    if (typeof guid !== 'string' || guid.length !== 10) {
      guid = String(randomInt(1_000_000_000, 2_000_000_000))
      store.set('guid', guid)
    }
    this.guid = guid
    const saved = store.get<Credential>('credential')
    this.credentialValue = saved?.musicID && saved.musicKey ? saved : undefined
  }

  get credential(): Credential | undefined {
    return this.credentialValue
  }

  get isLoggedIn(): boolean {
    return this.credentialValue !== undefined
  }

  apply(credential: Credential): void {
    if (credential.musicID !== this.credentialValue?.musicID) this.cachedProfile = undefined
    this.credentialValue = credential
    this.store.set('credential', credential)
  }

  clear(): void {
    this.credentialValue = undefined
    this.cachedProfile = undefined
    this.maximumQuality = 'standard'
    this.learnedEncryptedUin = undefined
    this.store.set('credential', null)
  }

  requireLogin(): Credential {
    if (!this.credentialValue) throw new SourceError('login_required', '需要登录QQ音乐')
    return this.credentialValue
  }

  // MARK: 网关

  /** 网页端的公共参数加上账号的。 */
  comm(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const comm: Record<string, unknown> = {
      cv: WEB_VERSION, ct: 24, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8', notice: 0, platform: 'yqq.json',
      needNewCode: 1,
    }
    const credential = this.credentialValue
    if (credential) {
      const token = gtk(credential.musicKey)
      comm.uin = Number(credential.musicID) || 0
      comm.authst = credential.musicKey
      comm.g_tk = token
      comm.g_tk_new_20200303 = token
    } else {
      comm.uin = 0
      comm.g_tk = 5381
      comm.g_tk_new_20200303 = 5381
    }
    return { ...comm, ...overrides }
  }

  /** 一次模块调用：返回它的 `data`，出错抛。 */
  async call(request: QMRequest, options: CallOptions = {}): Promise<any> {
    return unwrap((await this.callAll([request], options))[0])
  }

  /** 几个模块调用合成一次网关请求，各自的结果。 */
  async callAll(requests: QMRequest[], options: CallOptions = {}): Promise<QMResult[]> {
    if (requests.length === 0) return []
    await this.renewIfNeeded(options.signal)
    const response = await this.send(requests, this.comm(options.comm), options.channel, options.signal)
    return results(response, requests.length)
  }

  /** 发 `{comm, req_0…}`；签名通道出了不是网络的问题，就退回明文通道（一段时间内都走明文）。 */
  async send(requests: QMRequest[], comm: Record<string, unknown>, requested?: Channel, signal?: AbortSignal): Promise<any> {
    const body: Record<string, unknown> = { comm }
    requests.forEach((request, index) => {
      body[`req_${index}`] = { module: request.module, method: request.method, param: request.param }
    })
    const json = JSON.stringify(body)
    const channel = requested ?? this.effectiveChannel
    try {
      const response = await this.post(json, channel, signal)
      // 网关拒了签名通道（签名错、2001…），不是拒了账号。
      const code = int(response?.code)
      if (channel !== 'plain' && requested === undefined && code !== undefined && code !== 0 && !LOGIN_CODES.has(code)) {
        throw new QQMusicAPIError(code, 'signed gateway')
      }
      return response
    } catch (error) {
      if (error instanceof NetworkError || signal?.aborted) throw error
      if (channel === 'plain' || requested !== undefined) throw error
      this.plainUntil = Date.now() + PLAIN_FALLBACK
      this.plainReason = String(error instanceof Error ? error.message : error).slice(0, 200)
      return this.post(json, 'plain', signal)
    }
  }

  /** 现在为什么走明文（走配置的通道时 undefined）；明文下被拒的写操作会说明。 */
  get plainFallbackReason(): string | undefined {
    return this.plainUntil > Date.now() ? this.plainReason ?? 'unknown' : undefined
  }

  private get effectiveChannel(): Channel {
    return this.plainUntil > Date.now() ? 'plain' : this.channel
  }

  private async post(json: string, channel: Channel, signal?: AbortSignal): Promise<any> {
    const millis = Date.now()
    let url: string
    let body: string
    let contentType = 'text/plain'
    if (channel === 'encrypted') {
      url = `${SIGNED_GATEWAY}?_=${millis}&encoding=ag-1&sign=${sign(json)}`
      body = encrypt(json)
    } else if (channel === 'signed') {
      url = `${SIGNED_GATEWAY}?_=${millis}&sign=${sign(json)}`
      body = json
    } else {
      url = PLAIN_GATEWAY
      body = json
      contentType = 'application/json'
    }
    const response = await this.fetch(url, {
      method: 'POST', body, headers: { 'content-type': contentType, origin: ORIGIN },
    }, signal)
    const data = new Uint8Array(await response.arrayBuffer())
    if (!response.ok) throw invalid(`HTTP ${response.status}`)
    const payload = channel === 'encrypted' && data[0] !== 0x7b ? decryptResponse(data) : data
    return parseBody(payload)
  }

  /** 带上网页的头发请求；连不上时抛 `NetworkError`。 */
  async fetch(url: string, init: RequestInit = {}, signal?: AbortSignal, timeout = TIMEOUT): Promise<Response> {
    const timer = AbortSignal.timeout(timeout)
    try {
      return await fetch(url, {
        ...init,
        headers: { 'user-agent': USER_AGENT, referer: REFERER, ...(init.headers as Record<string, string> | undefined) },
        signal: signal ? AbortSignal.any([signal, timer]) : timer,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new NetworkError('unavailable', '连不上QQ音乐，请稍后重试', { cause: error, retryable: true })
    }
  }

  // MARK: 续期

  /** musickey 过了一半寿命就续（活 3 天）；同时来的调用共用一次续期。旧 key 还有效时续期失败不要紧。 */
  async renewIfNeeded(signal?: AbortSignal): Promise<void> {
    const credential = this.credentialValue
    if (!credential || !needsRenewal(credential) || !canRenew(credential)) return
    this.renewal ??= this.renew(credential).finally(() => {
      this.renewal = undefined
    })
    try {
      await this.renewal
    } catch (error) {
      if (signal?.aborted || Date.now() >= keyExpiresAt(credential)) throw error
    }
  }

  /** `music.login.LoginServer.Login` 的续期模式（API.md §1.3）；QQ音乐 App 扫码的 key 要用桌面客户端的 `ct`。 */
  async renew(credential: Credential, signal?: AbortSignal): Promise<void> {
    const param = {
      openid: credential.openID ?? '', access_token: credential.accessToken ?? '', refresh_token: credential.refreshToken ?? '',
      expired_in: 0, musicid: Number(credential.musicID) || 0, musickey: credential.musicKey,
      refresh_key: credential.refreshKey ?? '', loginMode: 2,
    }
    let lastError: unknown = new SourceError('login_required', EXPIRED)
    for (const ct of [24, 19]) {
      const comm = {
        ct, cv: ct === 19 ? 2201 : WEB_VERSION, format: 'json', platform: 'yqq.json', tmeAppID: 'qqmusic',
        tmeLoginType: String(credential.loginType), uin: Number(credential.musicID) || 0, authst: credential.musicKey,
      }
      try {
        const response = await this.send([qm('music.login.LoginServer', 'Login', param)], comm, 'plain', signal)
        this.apply(credentialFrom(unwrap(results(response, 1)[0]), credential))
        return
      } catch (error) {
        lastError = error
      }
    }
    throw lastError
  }

  // MARK: 账号

  /** 缓存的资料（未过期时）。 */
  get profile(): Profile | undefined {
    const cached = this.cachedProfile
    return cached && Date.now() - cached.at < PROFILE_TTL ? cached.profile : undefined
  }

  /** 昵称、头像和会员（MINE.md §1）。key 不再被接受时抛 `login_required`。 */
  async refreshProfile(signal?: AbortSignal): Promise<Profile> {
    const credential = this.requireLogin()
    const uin = credential.musicID
    const [base, vip] = await this.callAll([
      qm('userInfo.BaseUserInfoServer', 'get_user_baseinfo_v2', { vec_uin: [uin] }),
      qm('userInfo.VipQueryServer', 'SRFVipQuery_V2', { uin_list: [uin] }),
    ], { signal })
    // 会员查询才要有效的 key。
    const info = unwrap(vip)?.infoMap?.[uin]
    const user = base.ok ? base.data?.map_userinfo?.[uin] : undefined
    const { membership: tier, quality } = membership(info)
    const profile: Profile = {
      name: plain(user?.nick) ?? uin,
      ...(httpsURL(user?.headurl) ? { avatarURL: httpsURL(user?.headurl) } : {}),
      ...(tier ? { membership: tier } : {}),
    }
    this.cachedProfile = { profile, at: Date.now() }
    this.maximumQuality = quality
    return profile
  }
}
