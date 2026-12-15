// IUTone 自建源：喜马拉雅（有声书）。照 IUMusic 的 `Music/Core/Ximalaya` 移植：网页端接口，挑的都是风控（`xm-sign`）
// 不管的那些（docs/ximalaya-web/API.md §0）；扫码登录，凭证（`1&_token` cookie）存在服务端。
// 浏览、搜索和免费声音的播放不需要登录；听过、订阅、收听上报要登录；VIP 免费 / 已购的声音和最高音质（M4A 128k）要会员或购买。
// 播放地址是加密的，解密后是带签名的 CDN 直链，不需要 Referer / cookie，原样交给 App（不经媒体网关）。
// 随镜像发布在 /app/plugins/ximalaya，默认不启用：在 config.yaml 的 sources 里按路径加上。
import { fileURLToPath } from 'node:url'
import type {
  AnchorProfile, AudioEpisode, AudioEpisodePage, AudiobookPage, AudiobookSearchKind, AudiobookSearchResults,
  AudiobookSearchSuggestion, DiscoverShelf, EpisodeLocation, EpisodeOrder, EpisodeStreamQuality, EpisodeStreamResponse,
  ListenProgressRequest, ListenRecord, LoginStep, Program, ProgramCategory, ProgramDetail, Ranking,
} from '@iyt-source/protocol'
import { SourceError, type AudioSourceFactory, type AudiobookSourcePlugin, type Ctx } from '@iyt-source/kit'
import {
  HOST, XimalayaSession, bool, checked, cover, credentialUserID, decryptPlayURL, idOf, int, isNull, list, num, reportSign,
  sleep, text,
} from './api.ts'
import { anchor, episode, listenRecord, pickFile, programDetail, programs, qualityOf } from './parse.ts'

export interface XimalayaOptions {
  name?: string
}

/** 分类下的专辑、订阅每页多少个。 */
const PAGE_SIZE = 30
const ANCHOR_PAGE_SIZE = 30
const SEARCH_PAGE_SIZE = 20
/** 扫码：每 2 秒问一次；网页约三分钟换码，提前一点。 */
const POLL_INTERVAL = 2_000
const CODE_LIFETIME = 170_000
/** 扫码确认：`ret` 32000 等待扫码 / 确认，0 已确认（同时设登录 cookie）。 */
const QR_WAITING = 32000
/** 播放地址的签名有效期接口不说，按 3 小时算（被拒时 App 会再取）。 */
const STREAM_LIFETIME = 3 * 3600_000

/** IUMusic 给喜马拉雅用的颜色（MusicBranding：RGB 0.988 / 0.345 / 0.196）。 */
export const TINT = '#FC5832'

const factory: AudioSourceFactory = (options) => createXimalayaSource(options as XimalayaOptions)
export default factory

/** 扫码登录的二维码内容（`qrCode/gen` 返回的图片里编码的就是它，2026-11-06 解出）；自己画，和别的源的码一样。 */
export function qrContent(qrID: string): string {
  return `https://mobile.ximalaya.com/passport-sign-mobile/qrcode/login/${qrID}/qrcode-7172636f6465?to=%E5%96%9C%E9%A9%AC%E6%8B%89%E9%9B%85WEB`
}

/** 收听上报 `sign` 的原文。 */
export function reportPlain(fields: { trackId: string; startedAt: number; endedAt: number; duration: number; breakSecond: number }): string {
  return `trackId=${fields.trackId}&startedAt=${fields.startedAt}&endedAt=${fields.endedAt}&duration=${fields.duration}&breakSecond=${fields.breakSecond}`
}

/** 一页是否还有下一页：给了总数按总数算，否则看这页满没满。 */
function hasMore(page: number, pageSize: number, count: number, total: number | undefined): boolean {
  return total !== undefined ? page * pageSize < total : count === pageSize
}

export function createXimalayaSource(options: XimalayaOptions = {}): AudiobookSourcePlugin {
  const sessions = new Map<string, XimalayaSession>()

  function use(ctx: Ctx): XimalayaSession {
    let session = sessions.get(ctx.store.directory)
    if (!session) {
      session = new XimalayaSession(ctx.store)
      sessions.set(ctx.store.directory, session)
    }
    return session
  }

  // MARK: 登录（XimalayaQRLogin）

  async function* login(ctx: Ctx): AsyncIterable<LoginStep> {
    const session = use(ctx)
    let refreshing = false
    for (;;) {
      let generated: any
      try {
        generated = checked((await session.send(HOST.passport, '/web/qrCode/gen', { query: { level: 'L' }, signal: ctx.signal })).json)
      } catch (error) {
        // 只有第一个码取不到才算失败；换码时取不到就过一会儿再试。
        if (!refreshing || ctx.signal.aborted) throw error
        yield { kind: 'waiting', message: '正在刷新二维码…' }
        await sleep(5_000, ctx.signal)
        continue
      }
      refreshing = true
      const qrID = text(generated?.qrId)
      if (!qrID) throw new SourceError('upstream_changed', '没有拿到登录码，请重试')
      const expires = Date.now() + CODE_LIFETIME
      yield {
        kind: 'showCode',
        content: qrContent(qrID),
        title: '用喜马拉雅 App 扫码',
        message: '打开手机上的喜马拉雅，扫码登录',
        expiresAt: new Date(expires).toISOString(),
      }
      while (Date.now() < expires) {
        await sleep(POLL_INTERVAL, ctx.signal)
        let result: Awaited<ReturnType<XimalayaSession['send']>>
        try {
          result = await session.send(HOST.passport, `/web/qrCode/check/${qrID}/${Date.now()}`, { signal: ctx.signal })
        } catch (error) {
          // 断网、休眠只跳过这一次，码留在屏幕上。
          if (ctx.signal.aborted) throw error
          continue
        }
        const ret = int(result.json?.ret)
        if (ret === QR_WAITING) continue
        // 别的码：已扫待确认，或过期（到时间换新码）。
        if (ret !== 0) continue
        const token = result.cookies['1&_token']
        if (!token) {
          yield { kind: 'failed', message: '登录成功，但没有拿到登录凭证，请重试', restartable: true }
          return
        }
        yield { kind: 'waiting', message: '登录成功，正在获取账号信息…' }
        session.apply({ token, createdAt: new Date().toISOString() })
        yield { kind: 'completed', profile: await session.refreshProfile(ctx.signal) }
        return
      }
    }
  }

  // MARK: 发现（XimalayaDiscoverService）

  async function home(ctx: Ctx): Promise<DiscoverShelf[]> {
    const data = (await use(ctx).get(HOST.web, '/revision/explore/v2/getRecommend', {}, ctx.signal))?.data ?? {}
    const shelves: DiscoverShelf[] = []
    for (const card of list(data.cards)) {
      const title = text(card?.title)
      if (!title) continue
      const items = programs(card.albumList)
      if (!items.length) continue
      const categoryID = idOf(card.categoryId)
      shelves.push({ id: `category-${categoryID ?? title}`, title, programs: items, ...(categoryID ? { category: { id: categoryID, title } } : {}) })
    }
    return shelves
  }

  async function recommendations(ctx: Ctx): Promise<Program[]> {
    const data = (await use(ctx).get(HOST.web, '/revision/explore/guessYouLike', {}, ctx.signal))?.data ?? {}
    return programs(data.recommendInfoList)
  }

  async function categories(ctx: Ctx): Promise<ProgramCategory[]> {
    const data = (await use(ctx).get(HOST.web, '/revision/category/v2/allCategory', {}, ctx.signal))?.data ?? {}
    return list(data.categories)
      .filter((json) => bool(json?.isDisplay) !== false)
      .sort((a, b) => (int(a.orderNum) ?? Number.MAX_SAFE_INTEGER) - (int(b.orderNum) ?? Number.MAX_SAFE_INTEGER))
      .flatMap((json) => {
        const id = idOf(json.id)
        const title = text(json.title)
        return id && title ? [{ id, title }] : []
      })
  }

  async function categoryPrograms(category: string, page: number, ctx: Ctx): Promise<AudiobookPage<Program>> {
    const data = (await use(ctx).get(HOST.web, '/revision/category/v2/albums', {
      categoryId: category, pageNum: String(page), pageSize: String(PAGE_SIZE), sort: '1',
    }, ctx.signal))?.data ?? {}
    const items = programs(data.albums)
    const total = int(data.total)
    return { items, hasMore: items.length > 0 && page * PAGE_SIZE < (total ?? 0), ...(total !== undefined ? { totalCount: total } : {}) }
  }

  /** `rank/v3/element`：网站的几个榜（精选、人气、热播、飙升 …），每个十个专辑。 */
  async function rankings(ctx: Ctx): Promise<Ranking[]> {
    const data = (await use(ctx).get(HOST.web, '/revision/rank/v3/element', { rankingId: '100006' }, ctx.signal))?.data ?? {}
    const result: Ranking[] = []
    for (const json of list(data.rankList)) {
      const id = idOf(json?.rankId)
      const title = text(json?.title)
      if (!id || !title) continue
      const items = programs(json.albums)
      if (!items.length) continue
      const subtitle = text(json.subtitle)
      result.push({ id, title, ...(subtitle ? { subtitle } : {}), programs: items })
    }
    return result
  }

  // MARK: 节目（XimalayaProgramService）

  async function programPage(id: string, ctx: Ctx): Promise<ProgramDetail> {
    const data = (await use(ctx).get(HOST.web, '/revision/album/v1/simple', { albumId: id }, ctx.signal))?.data
    if (isNull(data?.albumPageMainInfo)) throw new SourceError('not_found', '该节目已下架')
    return programDetail(id, data)
  }

  /**
   * 声音列表用 `mobile/others/ca/album/track/<专辑>/<正序>/<页>/<每页>`（网页的 `album/v1/getTracksList` 要风控的
   * `xm-sign`；`mobile/v1/album/track` 自 2026-12 起对所有专辑都回 `924 已下架`）。它不给 `orderNo`，集号按位置算。
   */
  async function episodes(programID: string, page: number, pageSize: number, order: EpisodeOrder, ctx: Ctx): Promise<AudioEpisodePage> {
    const ascending = order === 'ascending'
    const tracks = (await use(ctx).get(HOST.mobile,
      `/mobile/others/ca/album/track/${encodeURIComponent(programID)}/${ascending}/${page}/${pageSize}`, {}, ctx.signal))?.tracks ?? {}
    const rows = list(tracks.list)
    const total = int(tracks.totalCount) ?? rows.length
    const items: AudioEpisode[] = []
    rows.forEach((json, index) => {
      const item = episode(json, programID)
      if (!item) return
      if (item.number === undefined) {
        const offset = (page - 1) * pageSize + index
        item.number = ascending ? offset + 1 : total - offset
      }
      items.push(item)
    })
    return { episodes: items, page, pageSize, totalCount: total, order }
  }

  /** `track/simple` 的 `position`：这集在专辑里第几页（每页 30），按专辑自己的顺序（`sort` 0）或倒序。 */
  async function location(episodeID: string, ctx: Ctx): Promise<EpisodeLocation | null> {
    const data = (await use(ctx).get(HOST.web, '/revision/track/simple', { trackId: episodeID }, ctx.signal))?.data ?? {}
    const position = data.trackInfo?.position ?? {}
    const page = int(position.pageNum)
    const size = int(position.pageSize)
    if (!page || !size || page <= 0 || size <= 0) return null
    return { page, pageSize: size, order: int(position.sort) === 1 ? 'descending' : 'ascending' }
  }

  async function anchorProfile(id: string, ctx: Ctx): Promise<AnchorProfile> {
    const data = (await use(ctx).get(HOST.web, '/revision/user/basic', { uid: id }, ctx.signal))?.data
    const profile = anchor(data)
    if (!profile) throw new SourceError('not_found', '找不到这个主播')
    return profile
  }

  async function anchorPrograms(id: string, page: number, ctx: Ctx): Promise<AudiobookPage<Program>> {
    const data = (await use(ctx).get(HOST.web, '/revision/user/pub', {
      uid: id, page: String(page), pageSize: String(ANCHOR_PAGE_SIZE), keyWord: '', orderType: '2',
    }, ctx.signal))?.data ?? {}
    const items = programs(data.albumList)
    const total = int(data.totalCount)
    return {
      items,
      hasMore: items.length === ANCHOR_PAGE_SIZE && (total === undefined || page * ANCHOR_PAGE_SIZE < total),
      ...(total !== undefined ? { totalCount: total } : {}),
    }
  }

  // MARK: 搜索（XimalayaSearchService）：走搜索主机，网页自己的 `revision/search/main` 要 `xm-sign`。

  async function hotKeywords(ctx: Ctx): Promise<string[]> {
    const data = (await use(ctx).get(HOST.web, '/revision/search/hotWord', { size: '12' }, ctx.signal))?.data ?? {}
    return list(data.hots).map(text).filter((t): t is string => t !== undefined)
  }

  async function suggestions(input: string, ctx: Ctx): Promise<AudiobookSearchSuggestion[]> {
    const json = await use(ctx).get(HOST.search, '/suggest', { kw: input, paidFilter: 'false', scope: 'all' }, ctx.signal)
    const albums = list(json?.albumResultList).flatMap((item): AudiobookSearchSuggestion[] => {
      const id = idOf(item?.id)
      const title = text(item?.keyword)
      if (!id || !title) return []
      const art = cover(item.imgPath)
      const category = text(item.category)
      const suggested: Program = {
        id, title, status: 'unknown', isPaid: false, isMembersFree: false,
        ...(art ? { cover: art } : {}), ...(category ? { category } : {}),
      }
      return [{ keyword: title, program: suggested }]
    })
    const keywords = list(json?.queryResultList).flatMap((item) => {
      const keyword = text(item?.keyword)
      return keyword ? [{ keyword }] : []
    })
    return [...albums, ...keywords]
  }

  async function search(keyword: string, kind: AudiobookSearchKind, page: number, ctx: Ctx): Promise<AudiobookSearchResults> {
    const core = kind === 'programs' ? 'album' : kind === 'episodes' ? 'track' : 'user'
    const json = await use(ctx).get(HOST.search, '/front/v1', { kw: keyword, core, page: String(page), rows: String(SEARCH_PAGE_SIZE) }, ctx.signal)
    const response = json?.response ?? {}
    const docs = list(response.docs)
    const more = page < (int(response.totalPage) ?? 0)
    const total = int(response.numFound)
    const extra = total !== undefined ? { totalCount: total } : {}
    switch (kind) {
      case 'programs':
        return { programs: { items: programs(docs), hasMore: more, ...extra } }
      case 'episodes':
        return { episodes: { items: docs.map((doc) => episode(doc)).filter((e): e is AudioEpisode => e !== undefined), hasMore: more, ...extra } }
      case 'anchors':
        return { anchors: { items: docs.map(anchor).filter((a): a is AnchorProfile => a !== undefined), hasMore: more, ...extra } }
    }
  }

  // MARK: 我的（XimalayaLibraryService）：要登录。

  /** `track/history/listen`：今天、昨天、更早，每条有断点；按时间倒序，每个节目一条。 */
  async function history(ctx: Ctx): Promise<ListenRecord[]> {
    const session = use(ctx)
    session.requireLogin()
    const data = (await session.get(HOST.web, '/revision/track/history/listen', {}, ctx.signal))?.data ?? {}
    const records = ['today', 'yesterday', 'earlier']
      .flatMap((key) => list(data[key]).map(listenRecord).filter((r): r is ListenRecord => r !== undefined))
      .sort((a, b) => Date.parse(b.listenedAt) - Date.parse(a.listenedAt))
    const seen = new Set<string>()
    return records.filter((record) => !seen.has(record.program.id) && Boolean(seen.add(record.program.id)))
  }

  /** `my/deleteListened`，按记录的声音删（网页的做法，JSON 体；表单会被拒）。 */
  async function deleteHistory(record: ListenRecord, ctx: Ctx): Promise<void> {
    const session = use(ctx)
    session.requireLogin()
    await session.postJSON(HOST.web, '/revision/my/deleteListened', { delType: 1, trackId: Number(record.episodeID) || 0 }, ctx.signal)
  }

  async function subscriptions(page: number, ctx: Ctx): Promise<AudiobookPage<Program>> {
    const session = use(ctx)
    session.requireLogin()
    const data = (await session.get(HOST.web, '/revision/my/getSubscriptionSynthesize', {
      pageNum: String(page), pageSize: String(PAGE_SIZE),
    }, ctx.signal))?.data ?? {}
    const items = programs(data.albumsInfo)
    const total = int(data.totalCount)
    return { items, hasMore: hasMore(page, PAGE_SIZE, items.length, total), ...(total !== undefined ? { totalCount: total } : {}) }
  }

  /** 表单 POST（JSON 体会被拒）；不需要 `xm-sign`。 */
  async function setSubscribed(programID: string, subscribed: boolean, ctx: Ctx): Promise<void> {
    const session = use(ctx)
    session.requireLogin()
    const path = subscribed ? '/revision/subscription/setSubscriptionAlbum' : '/revision/subscription/cancelSubscriptionAlbum'
    await session.postForm(HOST.web, path, { albumId: programID }, ctx.signal)
  }

  // MARK: 播放（XimalayaStreamService）

  /** 会员能听 M4A 128k（`hqNeedVip`），别人最多 64k。服务重启后还没读过资料时先读一次。 */
  async function maximumQuality(ctx: Ctx): Promise<EpisodeStreamQuality> {
    const session = use(ctx)
    if (session.isLoggedIn && !session.profile) {
      try {
        await session.refreshProfile(ctx.signal)
      } catch (error) {
        ctx.log.warn('ximalaya profile failed', { error: String(error) })
      }
    }
    return session.isMember ? 'high' : 'standard'
  }

  async function stream(input: AudioEpisode, quality: EpisodeStreamQuality, ctx: Ctx): Promise<EpisodeStreamResponse> {
    if (input.isVideo) return { unavailable: 'video', message: '视频节目暂不支持播放' }
    const session = use(ctx)
    const { json } = await session.send(HOST.web, `/mobile-playpage/track/v3/baseInfo/${Date.now()}`, {
      query: { device: 'web', trackId: input.id, trackQualityLevel: quality === 'high' ? '2' : '1' },
      signal: ctx.signal,
    })
    const ret = int(json?.ret)
    if (ret === 927) return { unavailable: 'restricted', message: text(json?.msg) ?? '所在地区暂时无法收听' }
    if (ret === 924) return { unavailable: 'notFound', message: text(json?.msg) ?? '该节目已下架' }
    const info = session.check(json)?.trackInfo
    if (isNull(info)) return { unavailable: 'notFound', message: '该节目已下架' }
    if (bool(info.isVideo) === true) return { unavailable: 'video', message: '视频节目暂不支持播放' }
    const authorized = bool(info.isAuthorized) ?? true
    const file = pickFile(list(info.playUrlList), quality)
    const url = file ? decryptPlayURL(text(file.url) ?? '') : undefined
    if (!file || !url) {
      if (bool(info.isVipFree) === true || (int(info.vipFreeType) ?? 0) > 0) return { unavailable: 'requiresMembership', message: '会员专享' }
      return { unavailable: 'requiresPurchase', message: '购买后才能收听本集' }
    }
    const isPreview = !authorized
    return {
      stream: {
        url,
        quality: qualityOf(text(file.type) ?? ''),
        isPreview,
        duration: isPreview ? (num(info.sampleDuration) ?? 0) : (num(info.duration) ?? input.duration),
        introDuration: num(info.headSkip) ?? 0,
        outroDuration: num(info.tailSkip) ?? 0,
        expiresAt: new Date(Date.now() + STREAM_LIFETIME).toISOString(),
      },
    }
  }

  // MARK: 收听上报（XimalayaListenReporter）：尽力而为，失败不报给 App（本地断点为准）。

  async function countToken(session: XimalayaSession, episodeID: string, ctx: Ctx): Promise<string | undefined> {
    if (session.counted?.episodeID === episodeID) return session.counted.token
    const data = (await session.postForm(HOST.web, '/nyx/v2/track/count/web', { trackId: episodeID, device: 'web' }, ctx.signal))?.data
    const token = text(data?.token)
    if (token) session.counted = { episodeID, token }
    return token
  }

  async function progress(request: ListenProgressRequest, ctx: Ctx): Promise<void> {
    const session = use(ctx)
    if (!session.isLoggedIn || request.episode.isVideo) return
    try {
      const token = await countToken(session, request.episode.id, ctx)
      if (!token) return
      const startedAt = Date.parse(request.startedAt)
      const endedAt = Date.parse(request.endedAt)
      if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return
      const duration = Math.round(request.playedSeconds)
      const breakSecond = Math.round(request.position)
      const trackId = request.episode.id
      await session.postForm(HOST.web, '/nyx/v2/track/statistic/web', {
        trackId, albumId: request.episode.programID, startedAt: String(startedAt), endedAt: String(endedAt),
        duration: String(duration), listenedDuration: String(duration), breakSecond: String(breakSecond), token, device: 'web',
        sign: reportSign(reportPlain({ trackId, startedAt, endedAt, duration, breakSecond })),
      }, ctx.signal)
    } catch (error) {
      if (ctx.signal.aborted) return
      ctx.log.warn('ximalaya listen report failed', { error: String(error) })
    }
  }

  return {
    kind: 'audiobook',
    info: {
      name: options.name ?? '喜马拉雅',
      brand: { tint: TINT },
      assets: { logo: fileURLToPath(new URL('../assets/logo.png', import.meta.url)) },
    },

    account: {
      methods: ['qr'],
      // 浏览、搜索和免费声音都能匿名用（接口匿名可用，播放给 64k）；要账号的（听过、订阅、VIP / 已购声音）按调用报 login_required。
      requiredFor: 'nothing',
      async state(ctx) {
        const session = use(ctx)
        if (!session.credential) return { loggedIn: false }
        const cached = session.profile
        if (cached) return { loggedIn: true, profile: cached }
        try {
          return { loggedIn: true, profile: await session.refreshProfile(ctx.signal) }
        } catch (error) {
          if (error instanceof SourceError && error.code === 'login_required') return { loggedIn: false }
          // 一时连不上：还算登录着。
          ctx.log.warn('ximalaya profile failed', { error: String(error) })
          const fallback = session.staleProfile ?? { name: credentialUserID(session.credential!) ?? '喜马拉雅用户' }
          return { loggedIn: true, profile: fallback }
        }
      },
      begin(method, ctx) {
        if (method !== 'qr') throw new SourceError('bad_request', '喜马拉雅只支持扫码登录')
        return login(ctx)
      },
      async logout(ctx) {
        use(ctx).clear()
      },
    },

    discover: { home, recommendations, categories, programs: categoryPrograms, rankings },
    program: { program: programPage, episodes, location, anchor: anchorProfile, anchorPrograms },
    search: { kinds: ['programs', 'episodes', 'anchors'], hotKeywords, suggestions, search },
    library: { history, deleteHistory, subscriptions, setSubscribed },
    stream: { maximumQuality, stream },
    progress,
  }
}
