// 离线测试：加解密（向量用 openssl 按 App 的算法得出：AES-128-ECB、PKCS7、base64url 无填充）、cookie、封面、解析器、
// 以及用假的 fetch 走一遍播放、登录、上报。JSON 都是 2026-11-29 匿名抓的真实响应删减而来。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { AudioEpisode, LoginStep } from '@iyt-source/protocol'
import { ExitPool, KeyValueStore, SourceError, type Ctx, type MediaGateway } from '@iyt-source/kit'
import {
  aesECB, base64URLDecoded, checked, cover, coverURL, decryptPlayURL, membership, parseSetCookie, REPORT_KEY, reportSign,
} from '../src/api.ts'
import createFactory, { createXimalayaSource, qrContent, reportPlain } from '../src/index.ts'
import {
  anchor, anchorIDFromURL, day, episode, listenRecord, pickFile, plainText, program, programDetail, programs, qualityOf, rank,
  status,
} from '../src/parse.ts'

const PLAY_URL = 'https://audiopay.cos.tx.xmcdn.com/download/1.0.0/group1/a.m4a?sign=abc&timestamp=1&token=2&duration=3'
// printf '<PLAY_URL>' | openssl enc -aes-128-ecb -K aaad3e4fd540b0f79dca95606e72bf93 | base64 | tr '+/' '-_' | tr -d '='
const PLAY_URL_ENCRYPTED = 'pX7rCko1ZPLJXbyU3qjcDqAp042BK5yCrhhNlUZEBd6lHKILemhbvHD1YkhQ7FDb0jtKk58L4qwhoTnF26xYGetwPDTEpsd6Sl391tUZMEYAEeGZKZGlv6PtUX8oByxAklC8wE_-9WqKAubB5LHg6g'

describe('加解密', () => {
  it('解密播放地址', () => {
    expect(decryptPlayURL(PLAY_URL_ENCRYPTED)).toBe(PLAY_URL)
    expect(decryptPlayURL('not-a-url')).toBeUndefined()
    expect(decryptPlayURL('')).toBeUndefined()
  })

  it('上报的 sign 和网页播放器一样', () => {
    const plain = reportPlain({ trackId: '1', startedAt: 2, endedAt: 3, duration: 4, breakSecond: 5 })
    expect(plain).toBe('trackId=1&startedAt=2&endedAt=3&duration=4&breakSecond=5')
    // printf '<plain>' | openssl enc -aes-128-ecb -K 72798eb33fd32602b6ecbd494cbe87fb | base64 | tr '+/' '-_' | tr -d '='
    const sign = reportSign(plain)
    expect(sign).toBe('eTliF48fp1_0XxlS5aLIkapM4qngkxtIRDUU6Fc6dHbYSJTf3EvDkL94nRweOAs4VSw9uTKVjJnk1AKC1Wmiwg')
    expect(aesECB(base64URLDecoded(sign)!, REPORT_KEY, false).toString('utf8')).toBe(plain)
  })
})

describe('cookie、封面、会员', () => {
  it('读出名字带 & 的登录 cookie', () => {
    const header = '1&remember_me=y; Max-Age=2147483647; Expires=Wed, 24-Nov-2094 03:46:16 GMT; Domain=ximalaya.com; Path=/, '
      + '1&_token=10000001&ABCDEF012345_; Max-Age=2147483647; Expires=Wed, 24-Nov-2094 03:46:16 GMT; Domain=ximalaya.com; Path=/; HttpOnly, '
      + '1_l_flag=10000001&ABC_2026-11-06 08:46:16; Domain=ximalaya.com; Path=/'
    const cookies = parseSetCookie(header)
    expect(cookies['1&_token']).toBe('10000001&ABCDEF012345_')
    expect(cookies['1&remember_me']).toBe('y')
    expect(parseSetCookie(['1&_token=7&X; Path=/', 'a=b'])).toEqual({ '1&_token': '7&X', a: 'b' })
  })

  it('封面统一到图片主机、可缩放', () => {
    expect(coverURL(cover('storages/fe9f/D9/a.jpeg'), 180)).toBe('https://imagev2.xmcdn.com/storages/fe9f/D9/a.jpeg!op_type=3&columns=180&rows=180')
    expect(coverURL(cover('//imagev2.xmcdn.com/group12/M08/a.jpg'), 90)).toBe('https://imagev2.xmcdn.com/group12/M08/a.jpg!op_type=3&columns=100&rows=100')
    expect(coverURL(cover('http://fdfs.xmcdn.com/storages/55d3/a.jpg!op_type=3&columns=290&rows=290&magick=png'), 290))
      .toBe('https://imagev2.xmcdn.com/storages/55d3/a.jpg!op_type=3&columns=290&rows=290')
    expect(cover('storages/af33/C3/a.gif')?.template.endsWith('&magick=jpg')).toBe(true)
    expect(cover('http://img.tencentmusic.com/x.jpg')?.template).toBe('https://img.tencentmusic.com/x.jpg')
    expect(cover('')).toBeUndefined()
  })

  it('会员：vipExpireTime 是剩下的天数', () => {
    const now = 1_800_000_000_000
    expect(membership(true, 160, now)).toEqual({ tier: 'VIP 会员', active: true, endsAt: new Date(now + 160 * 86_400_000).toISOString() })
    expect(membership(true, 0, now)).toEqual({ tier: 'VIP 会员', active: true })
    expect(membership(false, 3, now)).toBeUndefined()
  })

  it('返回码', () => {
    expect(checked({ ret: 200, data: 1 })).toEqual({ ret: 200, data: 1 })
    expect(checked({ response: {} })).toEqual({ response: {} })
    const code = (json: unknown) => {
      try {
        checked(json)
      } catch (error) {
        return (error as SourceError).code
      }
    }
    expect(code({ ret: 401, msg: 'need login!', isNeedLogin: true })).toBe('login_required')
    expect(code({ ret: 407, msg: 'webtk缺失' })).toBe('throttled')
    expect(code({ ret: 200, data: { reason: 'risk invalid', riskLevel: 5 } })).toBe('throttled')
    expect(code({ ret: 924, msg: '亲，该内容因故已下架，请您谅解' })).toBe('not_found')
    expect(code({ ret: 500, msg: 'x' })).toBe('unavailable')
  })
})

describe('解析', () => {
  it('首页卡片里的专辑', () => {
    const p = program({
      albumId: 18070411, albumPlayCount: 331559, albumTrackCount: 354, albumCoverPath: 'group51/M02/D7/63/a.jpg',
      albumTitle: '综艺之谐星传奇', albumUserNickName: '听书音网络', anchorId: 106950839, isPaid: true, isFinished: 2,
      anchorUrl: '/zhubo/106950839', intro: '醉酒后突然入脑的陌生记忆', vipType: 0,
      subscriptInfo: { albumSubscriptValue: 2, url: '' }, albumSubscript: 2,
    })!
    expect(p).toMatchObject({
      id: '18070411', title: '综艺之谐星传奇', anchor: { id: '106950839', name: '听书音网络' }, summary: '醉酒后突然入脑的陌生记忆',
      episodeCount: 354, playCount: 331559, status: 'finished', isPaid: true, isMembersFree: true,
    })
    expect(p.cover?.template).toBe('https://imagev2.xmcdn.com/group51/M02/D7/63/a.jpg!op_type=3&columns={size}&rows={size}')
  })

  it('排行榜、订阅、主播的专辑、搜索结果', () => {
    const ranked = program({
      id: 57440563, albumTitle: '德云社相声', customTitle: '每天一遍德云社', cover: 'storages/1162/B4/a.jpg', anchorUrl: '/zhubo/1000202',
      playCount: 284314518, trackCount: 187, description: '郭德纲于谦', tagStr: '完结', isPaid: true, categoryTitle: '相声评书',
      lastUpdateTrack: 'NO.186《富贵图》', vipType: 0, anchorName: '德云社郭德纲相声VIP', albumSubscript: -1,
    })!
    expect(ranked).toMatchObject({
      id: '57440563', subtitle: '每天一遍德云社', anchor: { id: '1000202', name: '德云社郭德纲相声VIP' }, status: 'finished',
      category: '相声评书', latestEpisodeTitle: 'NO.186《富贵图》', isMembersFree: false,
    })
    const subscribed = program({
      id: 61310701, title: '凡人修仙传', subTitle: '风月如剑，破天修仙', coverPath: 'storages/fe9f/D9/a.jpeg', isFinished: true,
      isPaid: true, anchor: { anchorUrl: '/zhubo/86341650', anchorNickName: '光合积木', anchorUid: 86341650 }, trackCount: 2115,
      serialState: 2, lastUptrackTitle: '提前解锁大结局', albumSubscript: 2,
    })!
    expect(subscribed).toMatchObject({ anchor: { id: '86341650', name: '光合积木' }, status: 'finished', isMembersFree: true, latestEpisodeTitle: '提前解锁大结局' })
    expect(status({ isFinished: false })).toBe('ongoing')
    expect(status({ isFinished: 1 })).toBe('ongoing')
    expect(status({})).toBe('unknown')
    const searched = program({
      play: 25016940, cover_path: 'http://imagev2.xmcdn.com/group85/a.jpg!op_type=3&columns=290&rows=290&magick=png',
      isVipFree: false, custom_title: '人人都能听懂的《三体》', id: 41682166, title: '齐说<em>三体</em> &amp; 刘慈欣推荐', uid: 186965138,
      nickname: '齐锐', serialState: 0, is_paid: false, tracks: 120,
    })!
    expect(searched).toMatchObject({ id: '41682166', title: '齐说三体 & 刘慈欣推荐', subtitle: '人人都能听懂的《三体》', playCount: 25016940, episodeCount: 120, anchor: { id: '186965138', name: '齐锐' } })
    expect(searched.cover?.template).toBe('https://imagev2.xmcdn.com/group85/a.jpg!op_type=3&columns={size}&rows={size}')
    expect(programs([{ id: 0, title: 'x' }, null, { albumId: 1, albumTitle: 'ok' }]).map((p) => p.id)).toEqual(['1'])
    expect(anchorIDFromURL('/zhubo/86341650')).toBe('86341650')
    expect(anchorIDFromURL('/zhubo/abc')).toBeUndefined()
  })

  it('专辑页', () => {
    const detail = programDetail('76270342', {
      albumPageMainInfo: {
        anchorUid: 308100062, cover: '//imagev2.xmcdn.com/storages/943e/64/a.jpg', albumTitle: '重生六零农媳有空间',
        updateDate: '2024-09-03', playCount: 17564882, isPaid: false, isFinished: 2, isSubscribe: true,
        shortIntro: '［年代文］一觉醒来', detailRichIntro: '<p style="x">第一段&amp;</p><p>第二段</p><br />', hasBuy: false,
        vipType: 0, subscribeCount: 7073, customTitle: '空间年代文', tags: [{ tagName: '年代' }, '种田'], categoryTitle: '有声书',
        anchorName: '念响听书',
      },
    })
    expect(detail).toMatchObject({
      program: { id: '76270342', title: '重生六零农媳有空间', anchor: { id: '308100062', name: '念响听书' }, status: 'finished', summary: '［年代文］一觉醒来', category: '有声书' },
      introduction: '第一段&\n\n第二段', tags: ['年代', '种田'], isSubscribed: true, subscriberCount: 7073,
      updatedAt: '2024-09-02T16:00:00.000Z', isPurchased: false,
    })
    expect(day('nope')).toBeUndefined()
    expect(plainText('a<br>b</div>c')).toBe('a\n\nb\n\nc')
  })

  it('声音', () => {
    const list = [
      {
        trackId: 136367780, uid: 106950839, title: '综艺之谐星传奇1', duration: 1224, albumId: 18070411, albumTitle: '综艺之谐星传奇',
        isPaid: true, isFree: true, isVideo: false, isAuthorized: true, sampleDuration: 0, orderNo: 1, isHoldCopyright: true,
        coverLarge: 'http://imagev2.xmcdn.com/group51/a.jpg!op_type=3&columns=640&rows=640', playtimes: 20772, createdAt: 1542110422000,
        nickname: '听书音网络',
      },
      { trackId: 755515117, title: '预告', duration: 4, albumId: 57440563, isPaid: true, isFree: false, isAuthorized: false, sampleDuration: 1, isVideo: true, isHoldCopyright: false },
    ].map((json) => episode(json))
    expect(list[0]).toMatchObject({
      id: '136367780', programID: '18070411', programTitle: '综艺之谐星传奇', duration: 1224, number: 1, playCount: 20772,
      publishedAt: '2018-11-13T12:00:22.000Z', anchor: { id: '106950839', name: '听书音网络' },
      access: { isAuthorized: true, previewDuration: 0, isPaid: true, isUnavailable: false }, isVideo: false,
    })
    expect(list[1]).toMatchObject({ access: { isAuthorized: false, previewDuration: 1, isPaid: true, isUnavailable: true }, isVideo: true })
    // 搜索的声音：字段换了名字。
    const searched = episode({ title: '【身体里的护卫队】第3集', duration: 125, uid: 51763868, nickname: '宝宝巴士', is_paid: false, id: 749833190, album_id: 12891461, created_at: 1724035909000, count_play: 90892, album_title: '睡前故事' })
    expect(searched).toMatchObject({ id: '749833190', programID: '12891461', programTitle: '睡前故事', playCount: 90892, access: { isAuthorized: true } })
    expect(episode({ trackId: 1, title: 'x' }, '9')?.programID).toBe('9')
    expect(episode({ trackId: 1, title: 'x' })).toBeUndefined()
  })

  it('听过和主播', () => {
    const records = [
      { type: 1, itemId: 130043470, itemTitle: '极寒降临', itemSquareCoverUrl: 'storages/2c09/CA/a.png', childId: 1015034396, childTitle: '0001', uid: 604074726, userName: '亿投传媒', breakSecond: 0, isPaid: false, length: 119, startedAt: 1793925162000, endedAt: 1793925162000, isDeleted: false, childIsVideo: true },
      { type: 1, itemId: 83420826, itemTitle: '老友记', childId: 756949202, childTitle: 'S07E01', breakSecond: 222, length: 1318, startedAt: 1791511252493, endedAt: 1791511292472, isDeleted: false, childIsVideo: false },
      { type: 2, itemId: 1, childId: 2 },
      { type: 1, itemId: 1, childId: 2, isDeleted: true },
    ].map(listenRecord)
    expect(records.filter(Boolean)).toHaveLength(2)
    expect(records[0]).toMatchObject({ program: { id: '130043470', title: '极寒降临', anchor: { id: '604074726', name: '亿投传媒' } }, episodeID: '1015034396', duration: 119, isVideo: true })
    expect(records[1]).toMatchObject({ position: 222, listenedAt: new Date(1791511292472).toISOString() })
    expect(anchor({ uid: 308100062, nickName: '念响听书', cover: '//imagev2.xmcdn.com/storages/36a1/44/a.jpg', personalSignature: '点赞订阅', fansCount: 127335 }))
      .toMatchObject({ id: '308100062', name: '念响听书', signature: '点赞订阅', followerCount: 127335 })
    expect(anchor({ uid: 170217760, nickname: '<em>三体</em>宇宙', followers_counts: 4728933, smallPic: 'http://imagev2.xmcdn.com/a.jpg!op_type=3' }))
      .toMatchObject({ name: '三体宇宙', followerCount: 4728933, avatar: { template: 'https://imagev2.xmcdn.com/a.jpg!op_type=3&columns={size}&rows={size}' } })
  })

  it('按音质挑文件', () => {
    const files = ['M4A_64', 'MP3_64', 'M4A_24', 'MP3_32', 'M4A_128', '32KMNAC'].map((type) => ({ type, url: 'x' }))
    expect(pickFile(files, 'high')?.type).toBe('M4A_128')
    expect(pickFile(files, 'standard')?.type).toBe('M4A_64')
    expect(pickFile(files, 'low')?.type).toBe('MP3_32')
    expect(pickFile([{ type: 'M4A_128', url: 'x' }], 'low')?.type).toBe('M4A_128')
    expect(pickFile([{ type: 'M4A_64' }], 'high')).toBeUndefined()
    expect(rank('M4A_128') > rank('M4A_64') && rank('M4A_64') > rank('MP3_64') && rank('MP3_32') > rank('M4A_24')).toBe(true)
    expect(qualityOf('M4A_24')).toBe('low')
    expect(qualityOf('128KMP3')).toBe('low')
  })
})

// MARK: 插件：假的 fetch

const data = mkdtempSync(join(tmpdir(), 'iyt-ximalaya-'))
afterAll(() => rmSync(data, { recursive: true, force: true }))
afterEach(() => vi.unstubAllGlobals())

const log = { info() {}, warn() {}, error() {} }
function context(name: string, signal = new AbortController().signal): Ctx {
  return {
    sourceId: 'ximalaya', store: new KeyValueStore(join(data, name)), media: {} as MediaGateway,
    ytdlp: {} as Ctx['ytdlp'], exits: ExitPool.none(), log, signal,
  }
}

type Route = (url: URL, init: RequestInit) => { json: unknown; setCookie?: string[] } | undefined
function stubFetch(route: Route) {
  const calls: { url: URL; init: RequestInit }[] = []
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    calls.push({ url, init })
    const answer = route(url, init)
    if (!answer) return new Response('not found', { status: 404 })
    const headers = new Headers({ 'content-type': 'application/json' })
    for (const cookie of answer.setCookie ?? []) headers.append('set-cookie', cookie)
    return new Response(JSON.stringify(answer.json), { status: 200, headers })
  })
  return calls
}

const episodeOf = (extra: Partial<AudioEpisode> = {}): AudioEpisode => ({
  id: '136367780', programID: '18070411', title: '第 1 集', duration: 1224,
  access: { isAuthorized: true, previewDuration: 0, isPaid: false, isUnavailable: false }, isVideo: false, ...extra,
})

describe('插件', () => {
  it('工厂给出有声书源', () => {
    const plugin = createFactory({}, { dataDir: data, log })
    expect(plugin).toMatchObject({ kind: 'audiobook', info: { name: '喜马拉雅', brand: { tint: '#FC5832' } }, account: { methods: ['qr'], requiredFor: 'nothing' } })
  })

  it('播放：解密地址直接给 App，按音质挑，试听和各种不能播', async () => {
    const plugin = createXimalayaSource()
    const ctx = context('stream')
    let trackInfo: any = {
      isAuthorized: true, duration: 1224, sampleDuration: 0, headSkip: 12, tailSkip: 8, isVideo: false,
      playUrlList: [{ type: 'M4A_64', url: PLAY_URL_ENCRYPTED }, { type: 'M4A_24', url: 'bad' }],
    }
    let ret = 0
    const calls = stubFetch((url) => url.pathname.startsWith('/mobile-playpage/track/v3/baseInfo/') ? { json: ret === 0 ? { ret, trackInfo } : { ret, msg: '仅限中国大陆' } } : undefined)
    const answer = await plugin.stream.stream(episodeOf(), 'standard', ctx)
    expect(answer).toMatchObject({ stream: { url: PLAY_URL, quality: 'standard', isPreview: false, duration: 1224, introDuration: 12, outroDuration: 8 } })
    expect(calls[0].url.searchParams.get('trackQualityLevel')).toBe('1')
    expect(calls[0].url.searchParams.get('trackId')).toBe('136367780')
    expect(new Headers(calls[0].init.headers).get('cookie')).toBeNull()

    trackInfo = { ...trackInfo, isAuthorized: false, sampleDuration: 60 }
    expect(await plugin.stream.stream(episodeOf(), 'high', ctx)).toMatchObject({ stream: { isPreview: true, duration: 60 } })
    expect(calls.at(-1)!.url.searchParams.get('trackQualityLevel')).toBe('2')

    trackInfo = { isAuthorized: false, isVipFree: true, playUrlList: [] }
    expect(await plugin.stream.stream(episodeOf(), 'high', ctx)).toEqual({ unavailable: 'requiresMembership', message: '会员专享' })
    trackInfo = { isAuthorized: false, playUrlList: [] }
    expect(await plugin.stream.stream(episodeOf(), 'high', ctx)).toMatchObject({ unavailable: 'requiresPurchase' })
    trackInfo = { isVideo: true }
    expect(await plugin.stream.stream(episodeOf(), 'high', ctx)).toMatchObject({ unavailable: 'video' })
    expect(await plugin.stream.stream(episodeOf({ isVideo: true }), 'high', ctx)).toMatchObject({ unavailable: 'video' })
    ret = 927
    expect(await plugin.stream.stream(episodeOf(), 'high', ctx)).toEqual({ unavailable: 'restricted', message: '仅限中国大陆' })
    ret = 924
    expect(await plugin.stream.stream(episodeOf(), 'high', ctx)).toMatchObject({ unavailable: 'notFound' })
    expect(await plugin.stream.maximumQuality!(ctx)).toBe('standard')
  })

  it('扫码登录：确认后存下 cookie，之后的请求带上它；登出清掉', async () => {
    vi.useFakeTimers()
    try {
      const plugin = createXimalayaSource()
      const ctx = context('login')
      let checks = 0
      const calls = stubFetch((url) => {
        if (url.pathname === '/web/qrCode/gen') return { json: { ret: 0, qrId: 'ABC', img: '' } }
        if (url.pathname.startsWith('/web/qrCode/check/ABC/')) {
          checks += 1
          return checks < 2 ? { json: { ret: 32000 } } : { json: { ret: 0, uid: 10000001 }, setCookie: ['1&_token=10000001&TOKEN_; Max-Age=2147483647; Expires=Wed, 24-Nov-2094 03:46:16 GMT; Domain=ximalaya.com; Path=/; HttpOnly'] }
        }
        if (url.pathname === '/revision/main/getCurrentUser') return { json: { ret: 200, data: { uid: 10000001, nickname: '听众', logoPic: 'storages/a.jpg', isVip: true, vipExpireTime: 30 } } }
        return undefined
      })
      const steps: LoginStep[] = []
      const run = (async () => {
        for await (const step of plugin.account!.begin!('qr', ctx)) steps.push(step)
      })()
      await vi.advanceTimersByTimeAsync(5_000)
      await run
      expect(steps[0]).toMatchObject({ kind: 'showCode', content: qrContent('ABC') })
      expect(steps.at(-1)).toMatchObject({ kind: 'completed', profile: { name: '听众', avatarURL: 'https://imagev2.xmcdn.com/storages/a.jpg!op_type=3&columns=180&rows=180', membership: { tier: 'VIP 会员', active: true } } })
      expect(ctx.store.get<{ token: string }>('credential')?.token).toBe('10000001&TOKEN_')
      expect(new Headers(calls.at(-1)!.init.headers).get('cookie')).toBe('1&_token=10000001&TOKEN_; 1&remember_me=y')
      expect(await plugin.account!.state(ctx)).toMatchObject({ loggedIn: true, profile: { name: '听众' } })
      expect(await plugin.stream.maximumQuality!(ctx)).toBe('high')
      await plugin.account!.logout(ctx)
      expect(await plugin.account!.state(ctx)).toEqual({ loggedIn: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it('我的：没登录要登录；凭证失效时清掉', async () => {
    const plugin = createXimalayaSource()
    const ctx = context('library')
    await expect(plugin.library!.history!(ctx)).rejects.toMatchObject({ code: 'login_required' })
    ctx.store.set('credential', { token: '1&T', createdAt: '2026-11-29T00:00:00.000Z' })
    const fresh = createXimalayaSource()
    stubFetch((url) => url.pathname === '/revision/track/history/listen' ? { json: { ret: 401, msg: 'need login!', isNeedLogin: true } } : undefined)
    await expect(fresh.library!.history!(ctx)).rejects.toMatchObject({ code: 'login_required' })
    expect(ctx.store.get('credential')).toBeNull()
  })

  it('听过去重、删除用 JSON、订阅用表单', async () => {
    const plugin = createXimalayaSource()
    const ctx = context('library2')
    ctx.store.set('credential', { token: '1&T', createdAt: '2026-11-29T00:00:00.000Z' })
    const calls = stubFetch((url) => {
      if (url.pathname === '/revision/track/history/listen') return { json: { ret: 200, data: {
        today: [{ type: 1, itemId: 5, itemTitle: 'A', childId: 51, endedAt: 3000 }],
        yesterday: [{ type: 1, itemId: 6, itemTitle: 'B', childId: 61, endedAt: 2000 }],
        earlier: [{ type: 1, itemId: 5, itemTitle: 'A', childId: 50, endedAt: 1000 }],
      } } }
      if (url.pathname.startsWith('/revision/')) return { json: { ret: 200, data: {} } }
      return undefined
    })
    const records = await plugin.library!.history!(ctx)
    expect(records.map((r) => r.episodeID)).toEqual(['51', '61'])
    await plugin.library!.deleteHistory!(records[0], ctx)
    expect(calls.at(-1)!.url.pathname).toBe('/revision/my/deleteListened')
    expect(JSON.parse(String(calls.at(-1)!.init.body))).toEqual({ delType: 1, trackId: 51 })
    await plugin.library!.setSubscribed!('99', true, ctx)
    expect(calls.at(-1)!.url.pathname).toBe('/revision/subscription/setSubscriptionAlbum')
    expect(calls.at(-1)!.init.body).toBe('albumId=99')
    await plugin.library!.setSubscribed!('99', false, ctx)
    expect(calls.at(-1)!.url.pathname).toBe('/revision/subscription/cancelSubscriptionAlbum')
  })

  it('收听上报：先计数拿 token（每集一次），再带 sign 上报', async () => {
    const plugin = createXimalayaSource()
    const ctx = context('report')
    const calls = stubFetch((url) => {
      if (url.pathname === '/nyx/v2/track/count/web') return { json: { ret: 0, data: { token: 'TK' } } }
      if (url.pathname === '/nyx/v2/track/statistic/web') return { json: { ret: 0 } }
      return undefined
    })
    const request = { episode: episodeOf(), startedAt: new Date(2000).toISOString(), endedAt: new Date(3000).toISOString(), playedSeconds: 4.4, position: 5.2 }
    await plugin.progress!(request, ctx)
    expect(calls).toHaveLength(0) // 没登录不报
    ctx.store.set('credential', { token: '1&T', createdAt: '2026-11-29T00:00:00.000Z' })
    const signed = createXimalayaSource()
    await signed.progress!(request, ctx)
    await signed.progress!(request, ctx)
    expect(calls.map((c) => c.url.pathname)).toEqual(['/nyx/v2/track/count/web', '/nyx/v2/track/statistic/web', '/nyx/v2/track/statistic/web'])
    const form = new URLSearchParams(String(calls[1].init.body))
    expect(Object.fromEntries(form)).toMatchObject({ trackId: '136367780', albumId: '18070411', startedAt: '2000', endedAt: '3000', duration: '4', listenedDuration: '4', breakSecond: '5', token: 'TK', device: 'web' })
    expect(form.get('sign')).toBe(reportSign('trackId=136367780&startedAt=2000&endedAt=3000&duration=4&breakSecond=5'))
  })
})
