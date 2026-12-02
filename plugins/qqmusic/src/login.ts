// 扫码登录（docs/qqmusic-web/API.md §1.1、§1.2），照 App 的 `QQMusicQQLogin` / `QQMusicWeChatLogin` 移植：
// - QQ：ptlogin 的二维码 → QQ 互联授权 → `code` → `QQConnectLogin.LoginServer.QQLogin`。二维码只有 PNG，在这里解出内容。
// - 微信：开放平台的扫码登录，长轮询 → `code` → `music.login.LoginServer.Login`。
// IUMusic 首选的「QQ音乐 App 扫码」靠 MQTT 收结果，这里不移植。
import { randomUUID } from 'node:crypto'
import type { LoginStep, Profile } from '@iyt-source/protocol'
import { SourceError } from '@iyt-source/kit'
import { gtk, hash33 } from './cipher.ts'
import { decodeQRImage } from './qr.ts'
import { credentialFrom, qm, sleep, USER_AGENT, type QQMusicSession } from './session.ts'

export const QQ_APP_ID = '716027609'
export const QQ_DOMAIN_ID = '383'
/** QQ音乐的 QQ 互联应用。 */
export const QQ_CONNECT_APP_ID = '100497308'
const JUMP_URL = 'https://graph.qq.com/oauth2.0/login_jump'
const QQ_REDIRECT = 'https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https%3A%2F%2Fy.qq.com%2F'
export const WECHAT_APP_ID = 'wx48db31d50e334801'
const WECHAT_REDIRECT = 'https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=https%3A%2F%2Fy.qq.com%2F'
const POLL_INTERVAL = 2_000
const TIMEOUT = 15_000

const SIGNED_IN = '登录成功，正在获取账号信息…'
const SCANNED = '已扫码，请在手机上确认登录'

interface Cookie { name: string; value: string; domain: string }

/** ptlogin / QQ 互联用自己的 cookie，不跟随跳转。 */
class WebClient {
  private cookies: Cookie[] = []

  cookie(name: string, domainSuffix = ''): string | undefined {
    return [...this.cookies].reverse().find((c) => c.name === name && c.domain.endsWith(domainSuffix))?.value
  }

  async send(url: string, init: RequestInit = {}, signal?: AbortSignal, timeout = TIMEOUT): Promise<Response> {
    const host = new URL(url).hostname
    const header = this.cookies
      .filter((c) => {
        const domain = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain
        return host === domain || host.endsWith(`.${domain}`)
      })
      .map((c) => `${c.name}=${c.value}`)
      .join('; ')
    const timer = AbortSignal.timeout(timeout)
    let response: Response
    try {
      response = await fetch(url, {
        ...init,
        redirect: 'manual',
        headers: { 'user-agent': USER_AGENT, ...(header ? { cookie: header } : {}), ...(init.headers as Record<string, string> | undefined) },
        signal: signal ? AbortSignal.any([signal, timer]) : timer,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new SourceError('unavailable', '连不上QQ登录服务，请稍后重试', { cause: error })
    }
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(';')
      const at = pair.indexOf('=')
      if (at <= 0) continue
      const name = pair.slice(0, at).trim()
      const value = pair.slice(at + 1).trim()
      const domainAttribute = attributes.map((a) => a.trim()).find((a) => /^domain=/i.test(a))
      const domain = domainAttribute ? domainAttribute.slice(7).trim().toLowerCase() : host
      this.cookies = this.cookies.filter((c) => !(c.name === name && c.domain === domain))
      if (value) this.cookies.push({ name, value, domain })
    }
    return response
  }

  get(url: string, query: Record<string, string>, signal?: AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
    return this.send(`${url}?${new URLSearchParams(query)}`, { headers }, signal)
  }
}

/** ptqrlogin 的 `ptuiCB('code','0','url','0','message','nick')`。 */
export function parsePtuiCB(body: string): { code: string; url: string } | undefined {
  const fields = [...body.matchAll(/'([^']*)'/g)].map((match) => match[1])
  return fields.length >= 3 ? { code: fields[0], url: fields[2] } : undefined
}

/** QQ 互联的 `code` → 会话的凭证和资料。 */
export async function signInWithQQ(code: string, session: QQMusicSession, signal?: AbortSignal): Promise<Profile> {
  const data = await session.call(qm('QQConnectLogin.LoginServer', 'QQLogin', { code }), {
    comm: { ct: 24, cv: 0, platform: 'yqq', g_tk: 5381 }, channel: 'plain', signal,
  })
  session.apply(credentialFrom(data))
  return session.refreshProfile(signal)
}

/** QQ 扫码。取不到或解不出二维码时抛错（调用方可以改用微信）。 */
export async function* qqLogin(session: QQMusicSession, signal: AbortSignal): AsyncGenerator<LoginStep> {
  for (;;) {
    // 每个码都用新的 cookie（`pt_login_sig`、`qrsig`，之后是 `p_skey`）。
    const web = new WebClient()
    await web.get('https://xui.ptlogin2.qq.com/cgi-bin/xlogin', {
      appid: QQ_APP_ID, daid: QQ_DOMAIN_ID, style: '33', login_text: '登录', hide_title_bar: '1', hide_border: '1',
      target: 'self', s_url: JUMP_URL, pt_3rd_aid: QQ_CONNECT_APP_ID,
    }, signal)
    const loginSig = web.cookie('pt_login_sig') ?? ''
    const image = await web.get('https://xui.ptlogin2.qq.com/ssl/ptqrshow', {
      appid: QQ_APP_ID, e: '2', l: 'M', s: '3', d: '72', v: '4', t: String(Math.random()), daid: QQ_DOMAIN_ID,
      pt_3rd_aid: QQ_CONNECT_APP_ID, u1: JUMP_URL,
    }, signal)
    const qrsig = web.cookie('qrsig')
    let content: string | undefined
    try {
      content = decodeQRImage(new Uint8Array(await image.arrayBuffer()))
    } catch {
      content = undefined
    }
    if (!qrsig || !content) throw new SourceError('upstream_changed', 'QQ 登录二维码获取失败')
    yield { kind: 'showCode', content, title: 'QQ扫码登录', message: '打开手机 QQ，扫一扫并确认登录 QQ音乐' }

    let scanned = false
    for (;;) {
      await sleep(POLL_INTERVAL, signal)
      let poll: { code: string; url: string } | undefined
      try {
        const response = await web.get('https://xui.ptlogin2.qq.com/ssl/ptqrlogin', {
          u1: JUMP_URL, ptqrtoken: String(hash33(qrsig)), ptredirect: '0', h: '1', t: '1', g: '1', from_ui: '1', ptlang: '2052',
          action: `0-0-${Date.now()}`, js_type: '1', login_sig: loginSig, pt_uistyle: '40', aid: QQ_APP_ID, daid: QQ_DOMAIN_ID,
          pt_3rd_aid: QQ_CONNECT_APP_ID,
        }, signal, { referer: 'https://xui.ptlogin2.qq.com/' })
        poll = parsePtuiCB(await response.text())
      } catch (error) {
        // 断网、休眠只跳过这一次。
        if (signal.aborted) throw error
        continue
      }
      if (!poll) continue
      if (poll.code === '0') {
        yield { kind: 'waiting', message: SIGNED_IN }
        const code = await authorize(web, poll.url, signal)
        yield { kind: 'completed', profile: await signInWithQQ(code, session, signal) }
        return
      }
      if (poll.code === '67' && !scanned) {
        scanned = true
        yield { kind: 'waiting', message: SCANNED }
        continue
      }
      if (poll.code === '66' || poll.code === '67') continue
      // 65 失效、68 拒绝：换个新码。
      break
    }
  }
}

/** 跟一次 `check_sig`（种下 graph.qq.com 的 `p_skey`），再由 QQ 互联的授权给出 `code`。 */
async function authorize(web: WebClient, checkSigURL: string, signal: AbortSignal): Promise<string> {
  await web.send(checkSigURL, {}, signal)
  const pskey = web.cookie('p_skey', 'graph.qq.com') ?? ''
  const form = new URLSearchParams({
    response_type: 'code', client_id: QQ_CONNECT_APP_ID, redirect_uri: QQ_REDIRECT, scope: 'get_user_info,get_app_friends',
    state: 'state', switch: '', from_ptlogin: '1', src: '1', update_auth: '1', openapi: '1010_1011', g_tk: String(gtk(pskey)),
    auth_time: String(Date.now()), ui: randomUUID().toUpperCase(),
  })
  const response = await web.send('https://graph.qq.com/oauth2.0/authorize', {
    method: 'POST', body: form.toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', referer: 'https://graph.qq.com/' },
  }, signal)
  const location = response.headers.get('location')
  let code: string | null = null
  try {
    code = location ? new URL(location, 'https://graph.qq.com/').searchParams.get('code') : null
  } catch {
    code = null
  }
  if (!code) throw new SourceError('upstream_changed', 'QQ 互联授权失败')
  return code
}

/** 微信扫码。微信账号和 QQ 账号是两个 QQ音乐账号（除非在客户端绑定过）。 */
export async function* weChatLogin(session: QQMusicSession, signal: AbortSignal): AsyncGenerator<LoginStep> {
  for (;;) {
    const page = await session.fetch(`https://open.weixin.qq.com/connect/qrconnect?${new URLSearchParams({
      appid: WECHAT_APP_ID, redirect_uri: WECHAT_REDIRECT, response_type: 'code', scope: 'snsapi_login', state: 'STATE',
    })}`, {}, signal)
    const uuid = /\/connect\/qrcode\/([\w-]+)/.exec(await page.text())?.[1]
    if (!uuid) throw new SourceError('upstream_changed', '微信登录二维码获取失败')
    yield {
      kind: 'showCode', content: `https://open.weixin.qq.com/connect/confirm?uuid=${uuid}`, title: '微信扫码登录',
      message: '打开微信，扫一扫并确认登录 QQ音乐',
    }
    let last: string | undefined
    let code: string | undefined
    for (;;) {
      let body: string
      try {
        const response = await session.fetch(
          `https://lp.open.weixin.qq.com/connect/l/qrconnect?uuid=${uuid}${last ? `&last=${last}` : ''}`, {}, signal, 40_000,
        )
        body = await response.text()
      } catch (error) {
        // 长轮询超时是常事。
        if (signal.aborted) throw error
        continue
      }
      const status = /wx_errcode=(\d+)/.exec(body)?.[1]
      if (status === '405') {
        code = /wx_code='([^']*)'/.exec(body)?.[1]
        break
      }
      if (status === '404' && last !== '404') yield { kind: 'waiting', message: SCANNED }
      if (status === '402' || status === '403') break
      last = status ?? last
    }
    if (!code) continue
    yield { kind: 'waiting', message: SIGNED_IN }
    const data = await session.call(qm('music.login.LoginServer', 'Login', { strAppid: WECHAT_APP_ID, code }), {
      comm: { tmeAppID: 'qqmusic', tmeLoginType: '1', ct: 24, cv: 0, platform: 'yqq' }, channel: 'plain', signal,
    })
    session.apply(credentialFrom(data))
    yield { kind: 'completed', profile: await session.refreshProfile(signal) }
    return
  }
}

export type LoginFlow = 'qq' | 'wechat'

/**
 * 协议只有一种 `qr`，一次只显示一个码：按配置用 QQ（默认，IUMusic 里 App 扫码之后的第一个）或微信；QQ 的二维码取不到
 * 或解不出时改用微信，不让登录卡住。
 */
export async function* login(session: QQMusicSession, flow: LoginFlow, signal: AbortSignal, onFallback?: (error: unknown) => void): AsyncGenerator<LoginStep> {
  if (flow === 'wechat') {
    yield* weChatLogin(session, signal)
    return
  }
  let shown = false
  try {
    for await (const step of qqLogin(session, signal)) {
      shown = true
      yield step
    }
    return
  } catch (error) {
    if (shown || signal.aborted) throw error
    onFallback?.(error)
  }
  yield* weChatLogin(session, signal)
}

