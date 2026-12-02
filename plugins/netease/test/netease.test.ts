// 离线测试：eapi 加密、会话的请求形状、解析（小段内联 JSON，取自 docs/netease-web/samples 的结构），和 App 的 NetEaseTests 对应。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KeyValueStore } from '@iyt-source/kit'
import type { Track } from '@iyt-source/protocol'
import { decryptResponse, eapiParams, encrypt } from '../src/cipher.ts'
import { artistFacts, artistListParams, codeExpired, createNetEaseSource, dailyHeader, qrContent } from '../src/index.ts'
import {
  access, album, albumKind, blocks, comment, detailQualities, disc, generatedPlaylists, isLikedPlaylist, levelOf, LEVELS,
  listenLogs, lyrics, OFFERED_QUALITIES, plainCredits, playlist, playlistCategories, qualities, qualityOfLevel, searchResults,
  stream, suggestions, threadID, toplistGroups, track, tracks, unavailable, yrcToLrc,
} from '../src/parse.ts'
import { apiError, cookiesOf, credentialFromCookies, membership, NetEaseSession } from '../src/session.ts'

const store = () => new KeyValueStore(mkdtempSync(join(tmpdir(), 'netease-test-')))
const bare = (id: string, extra: Partial<Track> = {}): Track => ({
  id, title: '', artists: [], duration: 0, qualities: ['standard'],
  access: { isPlayable: true, isPreviewOnly: false, isMembersOnly: false, isUnavailable: false }, ...extra,
})

describe('eapi 加密', () => {
  it('和 App（研究脚本 ncm.py 的 eapi）给出一样的 params', () => {
    expect(eapiParams('/api/song/lyric/v1', '{"id":1}')).toBe(
      '04AE33D34A93FE3EC22DA8FA305D290AB337D0FE5F36D211DE0D338CC6AA89D096148678023FC35CD3DCB7B98CFE188417E7BF35FCA95203FD9020D1DEFE11C5260DD89415244B44C6CC548635B65A579B24A230BB4C3052DC60751B561DE5AA',
    )
  })

  it('解开加密的响应，明文原样', () => {
    const json = Buffer.from('{"code":200}')
    expect(decryptResponse(json).toString()).toBe('{"code":200}')
    expect(decryptResponse(encrypt(json)).toString()).toBe('{"code":200}')
  })
})

describe('会话', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('读登录写下的 cookie', () => {
    const cookies = cookiesOf([
      '__csrf=abc; Max-Age=1296010; Path=/; Domain=.music.163.com',
      'MUSIC_U=00F1; Max-Age=15552000; Path=/; Domain=.music.163.com',
      'MUSIC_R_U=00R2; Max-Age=15552000; Path=/api/login/token/refresh; Domain=.music.163.com',
      'MUSIC_SNS=; Max-Age=0; Path=/',
    ])
    expect(cookies).toEqual({ __csrf: 'abc', MUSIC_U: '00F1', MUSIC_R_U: '00R2' })
    const credential = credentialFromCookies(cookies, new Date(0))
    expect(credential).toEqual({ musicU: '00F1', refreshU: '00R2', csrf: 'abc', createdAt: '1970-01-01T00:00:00.000Z' })
    expect(credentialFromCookies({ __csrf: 'x' })).toBeUndefined()
  })

  it('设备 id 和凭证存在 store 里', () => {
    const kv = store()
    const first = new NetEaseSession(kv)
    expect(first.deviceID).toMatch(/^[0-9A-F]{52}$/)
    first.apply({ musicU: 'U', csrf: 'C', createdAt: new Date().toISOString() })
    const second = new NetEaseSession(kv)
    expect(second.deviceID).toBe(first.deviceID)
    expect(second.credential?.musicU).toBe('U')
    second.clear()
    expect(new NetEaseSession(kv).isLoggedIn).toBe(false)
  })

  it('请求是桌面客户端的 eapi：表单、cookie、header 字段；收下续的 __csrf', async () => {
    const session = new NetEaseSession(store())
    session.apply({ musicU: 'U', refreshU: 'R', csrf: 'old', createdAt: new Date().toISOString() })
    const calls: { url: string; init: RequestInit }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response('{"code":200,"ok":1}', { headers: [['set-cookie', '__csrf=new; Path=/'], ['set-cookie', 'NMTID=v1; Path=/']] })
    })
    expect((await session.call('/api/song/lyric/v1', { id: 1 })).ok).toBe(1)
    expect(calls[0].url).toBe('https://interface.music.163.com/eapi/song/lyric/v1')
    const headers = calls[0].init.headers as Record<string, string>
    expect(headers.cookie).toContain('MUSIC_U=U')
    expect(headers.cookie).toContain('__csrf=old')
    expect(headers.cookie).toContain('os=pc')
    expect(headers.cookie).not.toContain('MUSIC_R_U')
    expect(String(calls[0].init.body)).toMatch(/^params=[0-9A-F]+$/)
    expect(session.credential?.csrf).toBe('new')
    expect(session.cookieFields().NMTID).toBe('v1')
    expect(session.cookieFields(true).MUSIC_R_U).toBe('R')
  })

  it('接口的错误码：301 要登录，风控是 throttled', async () => {
    expect(apiError(301, undefined).code).toBe('login_required')
    expect(apiError(-460, '检测到您的网络环境存在风险').code).toBe('throttled')
    expect(apiError(8821, undefined).code).toBe('throttled')
    expect(apiError(404, '专辑下架').code).toBe('not_found')
    expect(apiError(250, 'x').code).toBe('unavailable')
    const session = new NetEaseSession(store())
    vi.stubGlobal('fetch', async () => new Response('{"code":-462,"message":"风控"}'))
    await expect(session.call('/api/x')).rejects.toMatchObject({ code: 'throttled' })
  })

  it('会员：最高的有效档和它能听的音质', () => {
    const now = Date.parse('2026-11-29T00:00:00Z')
    const vip = { associator: { vipCode: 100, expireTime: Date.parse('2027-01-01T00:00:00Z') }, musicPackage: { vipCode: 220, expireTime: 1 } }
    const result = membership(vip, now)
    expect(result.membership).toEqual({ tier: '黑胶VIP', active: true, endsAt: '2027-01-01T00:00:00.000Z' })
    expect(result.quality).toBe('hiResSurround')
    const expired = membership({ redplus: { vipCode: 1, expireTime: 1000 } }, now)
    expect(expired.membership?.active).toBe(false)
    expect(expired.quality).toBe('high')
    expect(membership(undefined).quality).toBe('high')
  })
})

describe('扫码登录', () => {
  it('扫过 2 分钟没确认、或总共 5 分钟换码', () => {
    const expired = (scanned: number | undefined, now: number) => codeExpired(0, scanned === undefined ? undefined : scanned * 1000, now * 1000)
    expect(expired(undefined, 200)).toBe(false)
    expect(expired(undefined, 301)).toBe(true)
    expect(expired(30, 140)).toBe(false)
    expect(expired(30, 151)).toBe(true)
    expect(qrContent('k')).toBe('https://music.163.com/login?codekey=k')
  })
})

describe('音质', () => {
  it('档位双向对应', () => {
    for (const { level, quality } of LEVELS) {
      expect(qualityOfLevel(level)).toBe(quality)
      expect(levelOf(quality)).toBe(level)
    }
    expect(qualityOfLevel('higher')).toBe('standard')
    expect(levelOf('low')).toBe('standard')
    expect(OFFERED_QUALITIES).toEqual(['standard', 'high', 'lossless', 'hiRes', 'hiResSurround', 'master', 'spatial', 'spatialMultichannel'])
  })

  it('目录的文件加上权限里的最高档', () => {
    expect(qualities({ h: { br: 320000 }, sq: { br: 900000 } }, { playMaxBrLevel: 'jymaster' })).toEqual(['standard', 'high', 'lossless', 'master'])
    expect(qualities({}, undefined)).toEqual(['standard'])
  })

  it('song/music/detail/get 列出每一档', () => {
    expect(detailQualities({ l: { br: 128000 }, h: { br: 320000 }, sq: { br: 900000 }, sk: { br: 1000 }, vi: { br: 1 }, hr: null })).toEqual(['standard', 'high', 'lossless', 'spatial'])
  })
})

describe('歌曲', () => {
  const song = {
    name: '孤勇者', id: 1901371647, ar: [{ id: 2116, name: '陈奕迅' }],
    al: { id: 137142551, name: '孤勇者', picUrl: 'http://p3.music.126.net/HX==/1.jpg' },
    alia: ['动画剧集《英雄联盟：双城之战》中文主题曲'], dt: 256000, fee: 1, mv: 14686114,
    l: { br: 128000 }, h: { br: 320000 }, sq: { br: 900000 }, hr: { br: 1700000 },
  }
  const privilege = { id: 1901371647, fee: 1, st: 0, pl: 320000, maxBrLevel: 'hires' }

  it('新结构的歌曲和它的权限', () => {
    const parsed = tracks([song], [privilege])[0]
    expect(parsed).toMatchObject({
      id: '1901371647', title: '孤勇者', subtitle: '动画剧集《英雄联盟：双城之战》中文主题曲',
      artists: [{ id: '2116', name: '陈奕迅' }], duration: 256, musicVideoID: '14686114', context: { fee: '1' },
      qualities: ['standard', 'high', 'lossless', 'hiRes'],
    })
    expect(parsed.access).toMatchObject({ isPlayable: true, isMembersOnly: true, isUnavailable: false })
    expect(parsed.album?.artwork?.template).toBe('https://p3.music.126.net/HX==/1.jpg?param={size}y{size}')
  })

  it('旧结构（私人FM）和嵌套的 songData', () => {
    const old = { id: 5, name: '旧', artists: [{ id: 1, name: 'A' }], album: { id: 9, name: 'B', picUrl: 'https://p1/x.jpg' }, duration: 1000, hMusic: { bitrate: 320000 }, privilege: { st: 0, pl: 1, fee: 0, playMaxBrLevel: 'hires' } }
    const parsed = track(old)!
    expect(parsed.artists[0].name).toBe('A')
    expect(parsed.album?.id).toBe('9')
    expect(parsed.qualities).toContain('hiRes')
    expect(track({ songData: { id: 1, name: 'x' }, songPrivilege: { st: -200, pl: 0, fee: 0 } })?.access.isUnavailable).toBe(true)
    expect(track({ name: 'no id' })).toBeUndefined()
  })

  it('拆开的标题', () => {
    expect(track({ id: 1, name: '晴天(深情版)', mainTitle: '晴天', additionalTitle: '(深情版)' })).toMatchObject({ title: '晴天', subtitle: '(深情版)' })
    expect(track({ id: 1, name: 'x', tns: ['译名'] })?.subtitle).toBe('译名')
  })

  it('权限', () => {
    const gone = access({}, { st: -200, pl: 0, fee: 0 })
    expect(gone.isUnavailable && !gone.isPreviewOnly).toBe(true)
    const trial = access({}, { st: 0, pl: 0, fee: 1 })
    expect(trial.isPreviewOnly && trial.isMembersOnly && !trial.isUnavailable).toBe(true)
    const bought = access({}, { st: 0, pl: 0, fee: 4 })
    expect(bought.requiresPurchase && bought.isPreviewOnly).toBe(true)
    expect(access({}, { st: 0, pl: 999000, fee: 8 }).isPlayable).toBe(true)
    expect(access({ fee: 1 }, undefined)).toEqual({ isPlayable: true, isPreviewOnly: false, isMembersOnly: true, isUnavailable: false })
  })
})

describe('专辑、歌单、榜单、歌手', () => {
  it('专辑和它的类型、碟号', () => {
    const parsed = album({ id: 18915, name: '叶惠美', artist: { id: 6452, name: '周杰伦' }, picUrl: 'https://p1/a.jpg', publishTime: 1059580800000, size: 11, company: '杰威尔', type: '专辑', subType: '录音室版' })
    expect(parsed).toMatchObject({ id: '18915', title: '叶惠美', artists: [{ id: '6452', name: '周杰伦' }], releaseDate: '2003-07-31', trackCount: 11, kind: 'album' })
    expect(albumKind('Single', '录音室版')).toBe('single')
    expect(albumKind('EP/Single', undefined)).toBe('ep')
    expect(albumKind('专辑', '现场版')).toBe('live')
    expect(disc('01')).toBe(1)
    expect(disc('CD2')).toBe(2)
    expect(disc(undefined)).toBe(1)
  })

  it('账号的我喜欢', () => {
    const liked = playlist({ id: 1, name: 'x喜欢的音乐', specialType: 5, creator: { userId: 10000001, nickname: 'x' }, trackCount: 3, updateTime: 1700000000000 }, '10000001')!
    expect(isLikedPlaylist(liked)).toBe(true)
    expect(liked.updatedAt).toBe('2023-11-14T22:13:20.000Z')
    expect(isLikedPlaylist(playlist({ id: 1, name: 'x', specialType: 5, creator: { userId: 10000001 } })!)).toBe(false)
    expect(playlist({ id: 2, name: '推荐', picUrl: 'https://p/a.jpg', copywriter: '编辑推荐', playcount: 9 })).toMatchObject({ summary: '编辑推荐', playCount: 9, isOwned: false })
  })

  it('榜单分组：第一组的重复留在后面的组', () => {
    const groups = toplistGroups({
      data: [
        { name: '榜单推荐', list: [{ id: 3778678, name: '热歌榜' }] },
        { name: '官方榜', list: [{ id: 3778678, name: '热歌榜', tracks: [{ first: '晴天', second: '周杰伦' }] }, { id: 19723756, name: '飙升榜' }] },
        { name: '专辑', list: [{ id: 1, name: '专辑榜', targetType: 'ALBUM' }] },
      ],
    })
    expect(groups.map((group) => group.title)).toEqual(['官方榜'])
    expect(groups[0].toplists[0].preview).toEqual(['晴天 - 周杰伦'])
  })

  it('歌单分类按组', () => {
    expect(playlistCategories({ categories: { 1: '风格', 0: '语种' }, sub: [{ name: '华语', category: 0 }, { name: '流行', category: 1 }] }))
      .toEqual([{ name: '语种', categories: [{ id: '华语', name: '华语' }] }, { name: '风格', categories: [{ id: '流行', name: '流行' }] }])
  })

  it('歌手资料和筛选参数', () => {
    expect(artistFacts([{ ti: '人物简介', txt: '长' }, { ti: '主要成就', txt: '金曲奖' }], ['歌手'])).toEqual([
      { title: '身份', value: '歌手' }, { title: '主要成就', value: '金曲奖' },
    ])
    expect(artistListParams({ area: '7', gender: '2', initial: 'Z' }, 60)).toMatchObject({ area: 7, type: 2, initial: 122, offset: 60 })
    expect(artistListParams({ initial: '#' }, 0)).toMatchObject({ area: -1, type: -1, initial: 0 })
  })

  it('首页 block：歌单、歌曲，算法歌单进为你推荐', () => {
    const parsed = blocks({
      data: {
        blocks: [
          { blockCode: 'HOMEPAGE_BLOCK_MGC_PLAYLIST', uiElement: { subTitle: { title: '雷达' } }, creatives: [{ resources: [{ resourceType: 'list', resourceId: 7, uiElement: { mainTitle: { title: '私人雷达' }, image: { imageUrl: 'https://p/r.jpg' } }, resourceExtInfo: { specialType: 300 } }] }] },
          { blockCode: 'HOMEPAGE_BLOCK_STYLE_RCMD', uiElement: { subTitle: { title: '猜你喜欢' } }, creatives: [{ resources: [{ resourceType: 'song', resourceExtInfo: { songData: { id: 1, name: '歌' }, songPrivilege: { st: 0, pl: 1 } } }] }] },
          { blockCode: 'HOMEPAGE_BLOCK_PODCAST', creatives: [] },
        ],
      },
    })
    expect(parsed.map((block) => block.code)).toEqual(['HOMEPAGE_BLOCK_MGC_PLAYLIST', 'HOMEPAGE_BLOCK_STYLE_RCMD'])
    expect(generatedPlaylists(parsed)[0]).toMatchObject({ id: '7', title: '私人雷达', context: { specialType: '300' } })
    expect('tracks' in parsed[1].content && parsed[1].content.tracks[0].title).toBe('歌')
    expect(dailyHeader([]).id).toBe('daily')
  })
})

describe('搜索与评论', () => {
  it('按歌词搜到的歌：匹配的那句当副标题', () => {
    const results = searchResults({ songs: [{ id: 186016, name: '晴天', lyrics: ['故事的小黄花', '<b>刮风这天</b>我试过握着你手'] }], songCount: 31 }, 'lyrics', 0)
    expect('lyrics' in results && results.lyrics).toMatchObject({ hasMore: true, total: 31 })
    expect('lyrics' in results && results.lyrics.items[0].subtitle).toBe('刮风这天我试过握着你手')
  })

  it('联想：关键词在前，然后歌、歌手、专辑', () => {
    const result = suggestions(
      { result: { allMatch: [{ keyword: '周杰伦' }] } },
      { result: { songs: [{ id: 186016, name: '晴天', artists: [{ name: '周杰伦' }] }], artists: [{ id: 6452, name: '周杰伦' }], albums: [{ id: 18915, name: '叶惠美', artist: { name: '周杰伦' } }] } },
    )
    expect(result).toEqual([
      { kind: 'keyword', text: '周杰伦' }, { kind: 'track', text: '晴天 - 周杰伦', id: '186016' },
      { kind: 'artist', text: '周杰伦', id: '6452' }, { kind: 'album', text: '叶惠美 - 周杰伦', id: '18915' },
    ])
  })

  it('评论和线程 id', () => {
    const parsed = comment({
      commentId: 4956438, content: '好听', likedCount: 9, time: 1413530574252, user: { nickname: '听众', avatarUrl: 'http://p1/a.jpg', vipRights: { associator: { rights: true } } },
      showFloorComment: { replyCount: 14 }, ipLocation: { location: '广东' }, pictures: [{ originUrl: 'https://p/i.jpg' }],
    })
    expect(parsed).toEqual({
      id: '4956438', authorName: '听众', authorAvatar: 'https://p1/a.jpg', isAuthorMember: true, text: '好听', imageURLs: ['https://p/i.jpg'],
      likeCount: 9, replyCount: 14, date: '2014-10-17T07:22:54.252Z', location: '广东',
    })
    expect(threadID({ track: bare('1') })).toBe('R_SO_4_1')
    expect(threadID({ album: { id: '2', title: '', artists: [] } })).toBe('R_AL_3_2')
    expect(threadID({ toplist: { id: '3', title: '' } })).toBe('A_PL_0_3')
  })
})

describe('歌词', () => {
  it('制作人员的 JSON 行改成 LRC 行', () => {
    expect(plainCredits('{"t":1500,"c":[{"tx":"作词: "},{"tx":"唐恬"}]}')).toBe('[00:01.500]作词: 唐恬')
  })

  it('有 lrc 用 lrc，加上翻译；没有时把 yrc 改成逐行', () => {
    expect(lyrics({ lrc: { lyric: '[00:01.00]a' }, tlyric: { lyric: '[00:01.00]甲' }, romalrc: { lyric: '' } }))
      .toEqual({ lrc: '[00:01.00]a', translation: '[00:01.00]甲' })
    expect(yrcToLrc('[1000,2000](1000,500,0)晴(1500,500,0)天')).toBe('[00:01.000]晴天')
    expect(lyrics({ lrc: { lyric: '' }, yrc: { lyric: '[61500,2000](61500,500,0)你好' } }).lrc).toBe('[01:01.500]你好')
    expect(lyrics({})).toEqual({ lrc: '' })
  })
})

describe('取流', () => {
  it('拿到的文件：档位、寿命', () => {
    const now = new Date(1_000_000_000)
    expect(stream({ id: 1, url: 'http://m701.music.126.net/a.flac', level: 'jyeffect', expi: 1200 }, '1', now)).toEqual({
      trackID: '1', url: 'http://m701.music.126.net/a.flac', quality: 'hiResSurround', expiresAt: new Date(1_000_000_000 + 1_200_000).toISOString(),
    })
  })

  it('试听片段', () => {
    const trial = stream({ id: 1, url: 'http://m701.music.126.net/a.mp3', level: 'standard', expi: 1200, freeTrialInfo: { start: 0, end: 45 } }, '1', new Date())
    expect(trial?.quality).toBe('preview')
    expect(trial?.previewRange).toEqual([0, 45])
    expect(stream({ id: 1, url: null, code: 404 }, '1', new Date())).toBeUndefined()
  })

  it('拿不到的原因', () => {
    expect(unavailable(bare('1'), { code: 404 }, true)).toMatchObject({ unavailable: 'notAvailable' })
    expect(unavailable(bare('1'), { code: 200 }, false)).toEqual({ unavailable: 'requiresLogin' })
    const members = bare('1', { access: { isPlayable: false, isPreviewOnly: true, isMembersOnly: true, isUnavailable: false } })
    expect(unavailable(members, { code: 200 }, true)).toEqual({ unavailable: 'requiresMembership' })
  })

  it('插件把请求的音质映射成档位，结果和请求一一对应', async () => {
    const plugin = createNetEaseSource()
    const bodies: string[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body))
      return new Response(JSON.stringify({ code: 200, data: [
        { id: 2, url: null, code: 404 },
        { id: 1, url: 'http://m701.music.126.net/a.flac', level: 'lossless', expi: 1200, code: 200 },
      ] }))
    })
    const ctx = { sourceId: 'netease', store: store(), signal: new AbortController().signal, log: console } as any
    const results = await plugin.stream.streams([bare('1'), bare('2')], 'lossless', ctx)
    expect(results[0]).toMatchObject({ stream: { trackID: '1', quality: 'lossless' } })
    expect(results[1]).toMatchObject({ unavailable: 'notAvailable' })
    expect(bodies).toHaveLength(1)
    vi.unstubAllGlobals()
  })
})

describe('听歌记录', () => {
  it('听完是 playend，切走是 ui', () => {
    const logs = (seconds: number) => JSON.parse(listenLogs(bare('186016', { duration: 269 }), seconds))[0].json
    expect(logs(268)).toMatchObject({ id: 186016, type: 'song', time: 268, end: 'playend' })
    expect(logs(30.4)).toMatchObject({ time: 30, end: 'ui' })
  })
})
