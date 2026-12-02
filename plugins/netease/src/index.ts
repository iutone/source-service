// IUTone 自建源：网易云音乐（音乐源，docs/remote-source/AUDIO.md）。照 iMusic 的 `Music/Core/NetEase` 移植：
// 每个请求都按桌面客户端的样子走 eapi（interface.music.163.com），扫码登录（网易云音乐 App 扫码），凭证存在服务端。
// 不登录也能浏览、搜索和播放免费歌曲（会员歌曲给试听片段），所以 `requiredFor: 'nothing'`。
// 播放地址（m7 / m8 / m701 / m702.music.126.net）不需要任何请求头，直接给 App，带 `expiresAt`。
// 随镜像发布在 /app/plugins/netease，默认不启用：在 config.yaml 的 sources 里按路径加上。
import { fileURLToPath } from 'node:url'
import type {
  AlbumDetail, Artist, ArtistDetail, AudioQuality, CategoryGroup, DiscoverSection, DiscoverShortcut, LibraryOverview,
  LoginStep, MusicCategory, MusicComment, MusicCommentPage, MusicCommentsRequest, MusicPage, Playlist, Radio, StreamResult,
  Toplist, Track, TrackCollection, TrackDetail,
} from '@iyt-source/protocol'
import { SourceError, type AudioSourceFactory, type Ctx, type MusicSourcePlugin } from '@iyt-source/kit'
import { bool, compact, int, list, text } from './json.ts'
import {
  album, artist, blocks, comment, dayString, detailQualities, disc, generatedPlaylists, isLikedPlaylist,
  levelOf, listenLogs, lyrics, OFFERED_QUALITIES, playlist, playlistCategories, prune, rank, ROWS_ELSEWHERE, searchResults,
  SEARCH_TYPES, squareArtwork, stream, suggestions, threadID, toplistGroups, tracks as parseTracks, track as parseTrack,
  unavailable, wideArtwork,
} from './parse.ts'
import { credentialFromCookies, idList, loginRequired, NetEaseSession, numberID } from './session.ts'

export interface NetEaseOptions {
  name?: string
}

const factory: AudioSourceFactory = (options) => createNetEaseSource(options as NetEaseOptions)
export default factory

// MARK: 常量（照 App 的各 Service）

const PLAYLIST_PAGE = 30
const NEW_ALBUM_PAGE = 30
const ARTIST_PAGE = 60
/** 首页新歌、推荐歌单一行的数目。 */
const ROW_SIZE = 30
/** `v3/song/detail` 一次最多一千首；小批并行更快。 */
const SONG_BATCH = 500
const PARALLEL_BATCHES = 4
const ARTIST_TRACK_PAGE = 50
const ARTIST_ALBUM_PAGE = 30
const OTHER_ALBUM_COUNT = 12
const SEARCH_PAGE = 30
const COMMENT_PAGE = 20
const LIBRARY_PAGE = 30
/** 取流一次最多的歌数（上限未知，50 稳妥）。 */
const STREAM_BATCH = 50

/** 每日推荐对 App 来说是个歌单：`catalog.playlist` 按这个 id 打开。 */
export const DAILY_PLAYLIST_ID = 'daily'
/** 私人FM 的几种模式，电台 id `fm:<mode>`。 */
export const RADIO_PREFIX = 'fm:'
export const RADIO_MODES = [
  { mode: 'DEFAULT', title: '私人FM' }, { mode: 'FAMILIAR', title: '熟悉模式' }, { mode: 'EXPLORE', title: '探索模式' },
]
/** 私人FM 一次最多给三首；一批是两次。 */
const RADIO_CALLS = 2

/** 新歌（`discovery/new/songs` 的 areaId）和新碟（`album/new` 的 area）的地区。 */
export const REGIONS: { category: MusicCategory; albumArea: string; songArea: number }[] = [
  { category: { id: 'zh', name: '华语' }, albumArea: 'ZH', songArea: 7 },
  { category: { id: 'ea', name: '欧美' }, albumArea: 'EA', songArea: 96 },
  { category: { id: 'jp', name: '日本' }, albumArea: 'JP', songArea: 8 },
  { category: { id: 'kr', name: '韩国' }, albumArea: 'KR', songArea: 16 },
]

/** 歌手库的筛选（接口没有列它们的调用，写死）：`artists` 的 filter 键是 `area` / `gender` / `initial`。 */
export const ARTIST_FILTERS: CategoryGroup[] = [
  {
    name: '地区',
    categories: [
      { id: '7', name: '华语' }, { id: '96', name: '欧美' }, { id: '8', name: '日本' }, { id: '16', name: '韩国' },
      { id: '0', name: '其他' },
    ],
  },
  { name: '类型', categories: [{ id: '1', name: '男歌手' }, { id: '2', name: '女歌手' }, { id: '3', name: '乐队组合' }] },
  {
    name: '首字母',
    categories: [...Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i)), '#'].map((letter) => ({ id: letter, name: letter })),
  },
]

/** `v1/artist/list` 的参数：`area`、`type`（性别）取筛选的 id；`initial` 是小写字母的编码，`#` 是 0。 */
export function artistListParams(filter: Record<string, string>, offset: number): Record<string, unknown> {
  let initial = -1
  const letter = filter.initial
  if (letter) initial = letter === '#' ? 0 : letter.toLowerCase().charCodeAt(0)
  const gender = filter.gender ?? filter.type
  return {
    type: gender && /^-?\d+$/.test(gender) ? Number(gender) : -1,
    area: filter.area && /^-?\d+$/.test(filter.area) ? Number(filter.area) : -1,
    initial, offset, limit: ARTIST_PAGE, total: true,
  }
}

/** 扫码：每 2 秒问一次。扫过后服务端有时一直回「已扫码」（802），所以扫码后 2 分钟没确认、或总共 5 分钟就换码。 */
const POLL_INTERVAL = 2_000
export const SCANNED_LIFETIME = 120_000
export const CODE_LIFETIME = 300_000

export function codeExpired(created: number, scannedAt: number | undefined, now: number): boolean {
  if (scannedAt !== undefined && now - scannedAt > SCANNED_LIFETIME) return true
  return now - created > CODE_LIFETIME
}

export const qrContent = (key: string) => `https://music.163.com/login?codekey=${key}`

const QR_TITLE = '网易云音乐扫码登录'
const QR_MESSAGE = '打开手机上的网易云音乐，扫一扫二维码'

/** 每日推荐当歌单的头：封面是第一首歌的。 */
export function dailyHeader(tracks: Track[]): Playlist {
  return prune({
    id: DAILY_PLAYLIST_ID, title: '每日推荐', artwork: tracks[0]?.album?.artwork, creatorName: '网易云音乐', trackCount: tracks.length,
  })
}

const PERSONAL_RADIO: Radio = { id: `${RADIO_PREFIX}DEFAULT`, title: '私人FM' }

/** 歌手资料里的身份和简短的段落（主要成就…），一段一行；长的留在简介里。 */
export function artistFacts(sections: any[], identities: string[]): { title: string; value: string }[] {
  const facts: { title: string; value: string }[] = []
  if (identities.length > 0) facts.push({ title: '身份', value: identities.join(' / ') })
  for (const section of sections) {
    const title = text(section?.ti)
    const value = text(section?.txt)
    if (!title || !value || title === '人物简介' || [...value].length > 400) continue
    facts.push({ title, value })
  }
  return facts
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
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

/** 失败只丢掉这一块：首页、歌手页的可选部分。 */
async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work()
  } catch {
    return undefined
  }
}

const pageOffset = (page: number, size: number) => (Math.max(page, 1) - 1) * size

export function createNetEaseSource(options: NetEaseOptions = {}): MusicSourcePlugin {
  const sessions = new Map<string, NetEaseSession>()

  function use(ctx: Ctx): NetEaseSession {
    let session = sessions.get(ctx.store.directory)
    if (!session) {
      session = new NetEaseSession(ctx.store)
      sessions.set(ctx.store.directory, session)
    }
    return session
  }

  // MARK: 登录

  async function* login(ctx: Ctx): AsyncIterable<LoginStep> {
    const session = use(ctx)
    for (;;) {
      const key = text((await session.call('/api/login/qrcode/unikey', { type: 1 }, ctx.signal))?.unikey)
      if (!key) throw new SourceError('upstream_changed', '无法生成登录二维码')
      const content = qrContent(key)
      const created = Date.now()
      const expiresAt = new Date(created + CODE_LIFETIME).toISOString()
      yield { kind: 'showCode', content, title: QR_TITLE, message: QR_MESSAGE, expiresAt }
      let scannedAt: number | undefined
      let confirmed: Record<string, string> | undefined
      polling: for (;;) {
        await sleep(POLL_INTERVAL, ctx.signal)
        if (codeExpired(created, scannedAt, Date.now())) break
        let result
        try {
          result = await session.send('/api/login/qrcode/client/login', { key, type: 1 }, { signal: ctx.signal })
        } catch (error) {
          // 断网、休眠只跳过这一次；码还在屏幕上。
          if (ctx.signal.aborted) throw error
          continue
        }
        const code = int(result.json?.code)
        switch (code) {
          case 801:
            continue
          case 802: {
            if (scannedAt !== undefined) continue
            scannedAt = Date.now()
            const nickname = text(result.json?.nickname)
            const message = `${nickname ? `${nickname} ` : ''}已扫码，请在手机上确认。手机上提示二维码过期的话，刷新后重新扫码`
            yield { kind: 'showCode', content, title: QR_TITLE, message, expiresAt }
            continue
          }
          case 803:
            confirmed = result.cookies
            break polling
          case 800:
            break polling
          default:
            throw new SourceError('unavailable', text(result.json?.message) ?? `扫码登录失败（${code ?? '?'}）`, { retryable: false })
        }
      }
      if (!confirmed) continue
      const credential = credentialFromCookies(confirmed)
      if (!credential) throw new SourceError('upstream_changed', '登录成功但没有返回凭证')
      session.apply(credential)
      const profile = await session.refreshProfile(ctx.signal)
      yield { kind: 'completed', profile }
      return
    }
  }

  /** 资料（缓存的，过期了再读）；会员等级决定能播的最高音质。 */
  async function ensureProfile(session: NetEaseSession, ctx: Ctx): Promise<void> {
    if (session.isLoggedIn && !session.profile) await attempt(() => session.refreshProfile(ctx.signal))
  }

  // MARK: 歌单与歌曲

  /** `v3/song/detail` 分批，几批并行；不认识的 id 丢掉，顺序不变。 */
  async function songs(ids: string[], ctx: Ctx): Promise<Track[]> {
    const session = use(ctx)
    const batches: string[][] = []
    for (let start = 0; start < ids.length; start += SONG_BATCH) batches.push(ids.slice(start, start + SONG_BATCH))
    const results: Track[][] = []
    for (let group = 0; group < batches.length; group += PARALLEL_BATCHES) {
      const pages = await Promise.all(batches.slice(group, group + PARALLEL_BATCHES).map(async (batch) => {
        const c = JSON.stringify(batch.map((id) => ({ id: numberID(id) })))
        const data = await session.call('/api/v3/song/detail', { c }, ctx.signal)
        return parseTracks(data?.songs, data?.privileges)
      }))
      results.push(...pages)
    }
    const byID = new Map<string, Track>()
    for (const item of results.flat()) if (!byID.has(item.id)) byID.set(item.id, item)
    return compact(ids, (id) => byID.get(id))
  }

  /** `v3/discovery/recommend/songs`：约 30 首，每天 6 点更新。 */
  async function daily(ctx: Ctx): Promise<TrackCollection<Playlist>> {
    const session = use(ctx)
    if (!session.isLoggedIn) throw loginRequired()
    const data = (await session.call('/api/v3/discovery/recommend/songs', {}, ctx.signal))?.data
    const items = parseTracks(data?.dailySongs, data?.privileges)
    return { header: dailyHeader(items), tracks: items, totalCount: items.length }
  }

  /**
   * `v6/playlist/detail` 给全部 id（`trackIds`），但大歌单只带一部分完整歌曲：其余按 `v3/song/detail` 补，保持歌单顺序。
   * 每日推荐按自己的 id 打开。
   */
  async function playlistDetail(id: string, ctx: Ctx): Promise<TrackCollection<Playlist>> {
    if (id === DAILY_PLAYLIST_ID) return daily(ctx)
    const session = use(ctx)
    const data = await session.call('/api/v6/playlist/detail', { id: numberID(id), n: 1000, s: 8 }, ctx.signal)
    const json = data?.playlist
    const header = playlist(json, session.userID)
    if (!header) throw new SourceError('not_found', '找不到这个歌单')
    const ids = compact(list(json.trackIds), (entry) => text(entry?.id))
    let items = parseTracks(json.tracks, data?.privileges)
    const known = new Set(items.map((item) => item.id))
    const missing = ids.filter((trackID) => !known.has(trackID))
    if (missing.length > 0) {
      const more = await songs(missing, ctx)
      const byID = new Map<string, Track>()
      for (const item of [...items, ...more]) if (!byID.has(item.id)) byID.set(item.id, item)
      items = compact(ids, (trackID) => byID.get(trackID))
    }
    header.trackCount = Math.max(header.trackCount ?? 0, items.length)
    return { header, tracks: items, totalCount: header.trackCount }
  }

  /** `v1/album/<id>`：专辑和每首歌（带权限）；按歌曲的 `cd` 分碟。 */
  async function albumDetail(id: string, ctx: Ctx): Promise<AlbumDetail> {
    const data = await use(ctx).call(`/api/v1/album/${numberID(id)}`, {}, ctx.signal)
    const header = album(data?.album)
    if (!header) throw new SourceError('not_found', '找不到这张专辑')
    const entries = compact(list(data.songs), (song) => {
      const item = parseTrack(song)
      return item ? { disc: disc(song.cd), track: item } : undefined
    })
    header.trackCount = entries.length
    const discs = new Map<number, Track[]>()
    for (const entry of entries) discs.set(entry.disc, [...(discs.get(entry.disc) ?? []), entry.track])
    const json = data.album
    const labels = compact(list(json.tags), text)
    const awards = compact(list(json.awardTags), (tag) => text(tag?.name) ?? text(tag))
    return prune({
      album: header,
      discs: [...discs.keys()].sort((a, b) => a - b).map((number) => ({ number, tracks: discs.get(number) ?? [] })),
      typeName: text(json.subType) ?? text(json.type),
      labels: labels.length > 0 ? labels : undefined,
      awards: awards.length > 0 ? awards : undefined,
    })
  }

  // MARK: 资料库

  /** `user/playlist`：自己的歌单（我喜欢在最前）和收藏的，在一个列表里。 */
  async function allPlaylists(ctx: Ctx): Promise<Playlist[]> {
    const session = use(ctx)
    if (!session.isLoggedIn) throw loginRequired()
    if (!session.userID) await session.refreshProfile(ctx.signal)
    const userID = session.requireUserID()
    const data = await session.call('/api/user/playlist', { uid: numberID(userID), limit: 1000, offset: 0, includeVideo: true }, ctx.signal)
    return compact(list(data?.playlist), (json) => playlist(json, userID))
  }

  async function savedPage<Item>(path: string, page: number, parse: (json: any) => Item | undefined, ctx: Ctx): Promise<MusicPage<Item>> {
    const session = use(ctx)
    if (!session.isLoggedIn) throw loginRequired()
    const data = await session.call(path, { offset: pageOffset(page, LIBRARY_PAGE), limit: LIBRARY_PAGE, total: true }, ctx.signal)
    return prune({ items: compact(list(data?.data), parse), hasMore: bool(data?.hasMore) ?? false, total: int(data?.count) })
  }

  // MARK: 评论

  /**
   * `v2/resource/comments`：最热 `sortType` 2，最新 3。游标是 `"<页码>|<服务端游标>"`：页码，和服务端说的下一页
   * （最热的 `normalHot#2`，最新的最后一条时间）。
   */
  async function comments(request: MusicCommentsRequest, ctx: Ctx): Promise<MusicCommentPage> {
    const session = use(ctx)
    const thread = threadID(request.target)
    if (request.replyTo) return replies(request.replyTo, thread, request.cursor, ctx)
    const separator = request.cursor?.indexOf('|') ?? -1
    const page = request.cursor ? Number(separator >= 0 ? request.cursor.slice(0, separator) : request.cursor) || 1 : 1
    const serverCursor: string | number = request.cursor && separator >= 0 ? request.cursor.slice(separator + 1) : request.order === 'latest' ? '0' : -1
    const data = (await session.call('/api/v2/resource/comments', {
      threadId: thread, pageNo: page, pageSize: COMMENT_PAGE, cursor: serverCursor,
      sortType: request.order === 'hot' ? 2 : 3, showInner: true,
    }, ctx.signal))?.data
    const items = compact(list(data?.comments), comment)
    const more = (bool(data?.hasMore) ?? false) && items.length > 0
    const cursor = text(data?.cursor)
    return prune({ comments: items, total: int(data?.totalCount), next: more && cursor ? `${page + 1}|${cursor}` : undefined })
  }

  /** `resource/comment/floor/get`：按最后一条回复的时间翻页。 */
  async function replies(parent: MusicComment, thread: string, cursor: string | undefined, ctx: Ctx): Promise<MusicCommentPage> {
    const time = cursor && /^\d+$/.test(cursor) ? Number(cursor) : -1
    const data = (await use(ctx).call('/api/resource/comment/floor/get', {
      parentCommentId: numberID(parent.id), threadId: thread, time, limit: COMMENT_PAGE,
    }, ctx.signal))?.data
    const items = compact(list(data?.comments), comment)
    const more = (bool(data?.hasMore) ?? false) && items.length > 0
    return prune({ comments: items, total: int(data?.totalCount), next: more ? text(data?.time) : undefined })
  }

  // MARK: 插件

  return {
    kind: 'music',
    info: {
      name: options.name ?? '网易云音乐',
      brand: { tint: '#FE2501', tabIconIsWordmark: false },
      assets: {
        logo: fileURLToPath(new URL('../assets/logo.png', import.meta.url)),
        tabIcon: fileURLToPath(new URL('../assets/tab.png', import.meta.url)),
      },
    },

    account: {
      methods: ['qr'],
      requiredFor: 'nothing',
      async state(ctx) {
        const session = use(ctx)
        if (!session.isLoggedIn) return { loggedIn: false }
        const cached = session.profile
        if (cached) return { loggedIn: true, profile: cached }
        try {
          const profile = await session.refreshProfile(ctx.signal)
          void session.renew()
          return { loggedIn: true, profile }
        } catch (error) {
          if (error instanceof SourceError && error.code === 'login_required') return { loggedIn: false }
          // 一时读不到账号：还算登录着。
          const stale = session.staleProfile
          return stale ? { loggedIn: true, profile: stale } : { loggedIn: true }
        }
      },
      begin(method, ctx) {
        if (method !== 'qr') throw new SourceError('bad_request', '网易云音乐只支持扫码登录')
        return login(ctx)
      },
      async logout(ctx) {
        use(ctx).clear()
      },
    },

    discover: {
      /**
       * 并行，每块失败只丢掉自己的行：登录后客户端首页的 block、今天的推荐（每日推荐、私人FM）、推荐歌单、新歌、新碟。
       */
      async home(ctx) {
        const session = use(ctx)
        const loggedIn = session.isLoggedIn
        const call = (path: string, params: Record<string, unknown> = {}) => attempt(() => session.call(path, params, ctx.signal))
        const [blockData, dailyData, fm, recommended, newSongs, newAlbums] = await Promise.all([
          loggedIn ? call('/api/homepage/block/page', { refresh: true, cursor: null }) : undefined,
          loggedIn ? call('/api/v3/discovery/recommend/songs') : undefined,
          loggedIn ? call('/api/v1/radio/get', { mode: 'DEFAULT', subMode: '', limit: 3 }) : undefined,
          call('/api/personalized/playlist', { limit: ROW_SIZE, total: true, n: 1000 }),
          call('/api/personalized/newsong', { type: 'recommend', limit: ROW_SIZE, areaId: 0 }),
          call('/api/album/new', { area: 'ALL', offset: 0, limit: NEW_ALBUM_PAGE, total: true }),
        ])
        const parsedBlocks = blockData ? blocks(blockData) : []
        const sections: DiscoverSection[] = []
        const picks: DiscoverShortcut[] = []
        if (dailyData) {
          const items = parseTracks(dailyData.data?.dailySongs, dailyData.data?.privileges)
          picks.push(prune({ target: { playlist: dailyHeader(items) }, role: 'daily' as const, badge: '每日', sample: items[0] }))
        }
        if (fm) picks.push(prune({ target: { radio: PERSONAL_RADIO }, sample: compact(list(fm.data), (json) => parseTrack(json))[0] }))
        for (const item of generatedPlaylists(parsedBlocks)) picks.push({ target: { playlist: item }, role: 'generated' })
        if (picks.length > 0) sections.push({ id: 'for-you', title: '为你推荐', content: { shortcuts: picks } })

        // 登录后用客户端自己的推荐歌单，否则匿名的。
        const own = parsedBlocks.find((block) => block.code === 'HOMEPAGE_BLOCK_PLAYLIST_RCMD')
        if (own && 'playlists' in own.content && own.content.playlists.length > 0) {
          sections.push({ id: 'recommend-playlists', title: own.title, content: own.content })
        } else if (recommended) {
          const items = compact(list(recommended.result), (json) => playlist(json))
          if (items.length > 0) sections.push({ id: 'recommend-playlists', title: '推荐歌单', content: { playlists: items } })
        }
        for (const block of parsedBlocks) {
          if (!ROWS_ELSEWHERE.has(block.code)) sections.push({ id: block.code, title: block.title, content: block.content })
        }
        if (newSongs) {
          const items = compact(list(newSongs.result), (json) => parseTrack(json?.song))
          if (items.length > 0) sections.push({ id: 'new-tracks', title: '新歌速递', content: { tracks: items }, more: 'newTracks' })
        }
        if (newAlbums) {
          const items = compact(list(newAlbums.albums), album)
          if (items.length > 0) sections.push({ id: 'new-albums', title: '新碟上架', content: { albums: items }, more: 'newAlbums' })
        }
        return sections
      },

      async toplists(ctx) {
        return toplistGroups(await use(ctx).call('/api/toplist/detail/v2', {}, ctx.signal))
      },

      async playlistCategories(ctx) {
        return playlistCategories(await use(ctx).call('/api/playlist/catalogue', {}, ctx.signal))
      },

      /** `playlist/list` 按分类名，最热在前；省略是「全部」。 */
      async playlists(category, page, ctx) {
        const data = await use(ctx).call('/api/playlist/list', {
          cat: category ?? '全部', order: 'hot', limit: PLAYLIST_PAGE, offset: pageOffset(page, PLAYLIST_PAGE), total: true,
        }, ctx.signal)
        const items = compact(list(data?.playlists), (json) => playlist(json))
        return prune({ items, hasMore: bool(data?.more) ?? items.length > 0, total: int(data?.total) })
      },

      async newReleaseRegions() {
        return REGIONS.map((region) => region.category)
      },

      /** `discovery/new/songs`（一次约一百首）。 */
      async newTracks(region, ctx) {
        const area = REGIONS.find((entry) => entry.category.id === region)?.songArea ?? 0
        const data = await use(ctx).call('/api/v1/discovery/new/songs', { areaId: area, total: true }, ctx.signal)
        return compact(list(data?.data), (json) => parseTrack(json))
      },

      async newAlbums(region, page, ctx) {
        const area = REGIONS.find((entry) => entry.category.id === region)?.albumArea ?? 'ALL'
        const offset = pageOffset(page, NEW_ALBUM_PAGE)
        const data = await use(ctx).call('/api/album/new', { area, offset, limit: NEW_ALBUM_PAGE, total: true }, ctx.signal)
        const items = compact(list(data?.albums), album)
        const total = int(data?.total)
        return prune({ items, hasMore: items.length > 0 && (total !== undefined ? offset + items.length < total : true), total })
      },

      async artistFilters() {
        return ARTIST_FILTERS
      },

      async artists(filter, page, ctx) {
        const data = await use(ctx).call('/api/v1/artist/list', artistListParams(filter, pageOffset(page, ARTIST_PAGE)), ctx.signal)
        return { items: compact(list(data?.artists), artist), hasMore: bool(data?.more) ?? false }
      },
    },

    catalog: {
      playlist: playlistDetail,

      album: albumDetail,

      /** 榜单就是歌单。 */
      async toplist(id, _period, ctx) {
        const list = await playlistDetail(id, ctx)
        const header: Toplist = prune({
          id, title: list.header.title, artwork: list.header.artwork,
          updateText: list.header.updatedAt ? `${dayString(new Date(list.header.updatedAt))} 更新` : undefined,
          summary: list.header.summary,
        })
        return prune({ header, tracks: list.tracks, totalCount: list.totalCount })
      },

      /** 榜单不留往期。 */
      async toplistPeriods() {
        return []
      },

      /**
       * 歌手页并行取：头部（横幅、别名）、热门 50 首、专辑、分段的简介、相似歌手（要登录）、粉丝数。只有头部和歌是必须的。
       */
      async artist(id, ctx) {
        const session = use(ctx)
        const number = numberID(id)
        const optional = (path: string, params: Record<string, unknown>) => attempt(() => session.call(path, params, ctx.signal))
        const [head, main, albums, introduction, similar, fans] = await Promise.all([
          session.call('/api/artist/head/info/get', { id: number }, ctx.signal),
          session.call(`/api/v1/artist/${number}`, {}, ctx.signal),
          optional(`/api/artist/albums/${number}`, { offset: 0, limit: ARTIST_ALBUM_PAGE, total: true }),
          optional('/api/artist/introduction', { id: number }),
          optional('/api/discovery/simiArtist', { artistid: number }),
          optional('/api/artist/follow/count/get', { id: number }),
        ])
        const headJSON = head?.data?.artist ?? {}
        const info: Artist | undefined = artist(main?.artist) ?? artist(headJSON)
        if (!info) throw new SourceError('not_found', '找不到这位歌手')
        info.artwork = squareArtwork(text(headJSON.avatar) ?? text(main?.artist?.picUrl)) ?? info.artwork
        const fanCount = int(fans?.data?.fansCnt)
        if (fanCount !== undefined) info.fanCount = fanCount
        const sections = list(introduction?.introduction)
        const biography = text(sections.find((section) => text(section?.ti) === '人物简介')?.txt)
        const summary = compact([text(introduction?.briefDesc) ?? info.summary, biography], (value) => value).join('\n\n')
        if (summary) info.summary = summary
        else delete info.summary
        const otherNames = compact([...list(headJSON.transNames), ...list(headJSON.alias)], text)
        const facts = artistFacts(sections, compact(list(headJSON.identities), text))
        const detail: ArtistDetail = prune({
          artist: prune(info),
          banner: wideArtwork(headJSON.cover, 1280),
          otherName: otherNames.length > 0 ? otherNames.join(' / ') : undefined,
          facts: facts.length > 0 ? facts : undefined,
          topTracks: compact(list(main?.hotSongs), (json) => parseTrack(json)),
          albums: compact(list(albums?.hotAlbums), album),
          similar: compact(list(similar?.artists), artist),
          trackCount: int(main?.artist?.musicSize) ?? int(headJSON.musicSize),
          albumCount: int(main?.artist?.albumSize) ?? int(headJSON.albumSize),
        })
        return detail
      },

      /** `v1/artist/songs`：`hot` 或 `time` 排序。 */
      async artistTracks(id, order, page, ctx) {
        const data = await use(ctx).call('/api/v1/artist/songs', {
          id: numberID(id), private_cloud: 'true', work_type: 1, order: order === 'popular' ? 'hot' : 'time',
          offset: pageOffset(page, ARTIST_TRACK_PAGE), limit: ARTIST_TRACK_PAGE,
        }, ctx.signal)
        return prune({ items: compact(list(data?.songs), (json) => parseTrack(json)), hasMore: bool(data?.more) ?? false, total: int(data?.total) })
      },

      async artistAlbums(id, page, ctx) {
        const data = await use(ctx).call(`/api/artist/albums/${numberID(id)}`, {
          offset: pageOffset(page, ARTIST_ALBUM_PAGE), limit: ARTIST_ALBUM_PAGE, total: true,
        }, ctx.signal)
        return prune({ items: compact(list(data?.hotAlbums), album), hasMore: bool(data?.more) ?? false, total: int(data?.artist?.albumSize) })
      },

      async tracks(input, ctx) {
        return songs(input.map((item) => item.id), ctx)
      },

      /** `v1/discovery/simiSong`；没登录时是空的。 */
      async similarTracks(input, ctx) {
        const data = await use(ctx).call('/api/v1/discovery/simiSong', { songid: numberID(input.id), limit: 50, offset: 0 }, ctx.signal)
        return compact(list(data?.songs), (json) => parseTrack(json))
      },

      /**
       * 目录里有的（专辑、发行时间、唱片公司、别名）；客户端的歌曲百科不解析。另外按 `song/music/detail/get` 补全歌曲的全部音质
       * （目录只列普通档位和最高一档；App 内置的 NetEase 用 `qualities(of:)` 单独问，协议没有这个调用）。
       */
      async trackDetail(input, ctx) {
        const session = use(ctx)
        const [fresh, detail] = await Promise.all([
          attempt(async () => (await songs([input.id], ctx))[0]),
          attempt(() => session.call('/api/song/music/detail/get', { songId: input.id }, ctx.signal)),
        ])
        const result: Track = { ...(fresh ?? input) }
        const levels = detailQualities(detail?.data)
        if (levels.length > 0) result.qualities = levels
        const facts: { title: string; value: string }[] = []
        if (result.album?.name) facts.push({ title: '专辑', value: result.album.name })
        if (result.album?.id) {
          const info = await attempt(() => albumDetail(result.album!.id, ctx))
          if (info?.album.releaseDate) facts.push({ title: '发行时间', value: info.album.releaseDate })
          if (info?.album.company) facts.push({ title: '唱片公司', value: info.album.company })
        }
        const detailResult: TrackDetail = { track: result }
        if (facts.length > 0) detailResult.facts = facts
        if (result.subtitle) detailResult.labels = [result.subtitle]
        return detailResult
      },

      /** 专辑第一位歌手的其他专辑，最新在前，不含它自己。 */
      async otherAlbums(input, ctx) {
        const first = input.artists[0]
        if (!first || !/^\d+$/.test(first.id)) return []
        const data = await use(ctx).call(`/api/artist/albums/${first.id}`, { offset: 0, limit: OTHER_ALBUM_COUNT + 1, total: true }, ctx.signal)
        return compact(list(data?.hotAlbums), album).filter((entry) => entry.id !== input.id)
      },
    },

    search: {
      kinds: ['tracks', 'artists', 'albums', 'playlists', 'lyrics'],

      async hotKeywords(ctx) {
        const data = await use(ctx).call('/api/hotsearchlist/get', {}, ctx.signal)
        return compact(list(data?.data), (entry) => text(entry?.searchWord))
      },

      /** 关键词和按 id 的歌曲、歌手、专辑并行问；哪个失败都只少它那部分。 */
      async suggestions(input, ctx) {
        const query = input.trim()
        if (!query) return []
        const session = use(ctx)
        const [keywords, items] = await Promise.all([
          attempt(() => session.call('/api/search/suggest/keyword', { s: query }, ctx.signal)),
          attempt(() => session.call('/api/search/suggest/web', { s: query }, ctx.signal)),
        ])
        return suggestions(keywords, items)
      },

      /** `cloudsearch/pc` 按类型。 */
      async search(keyword, kind, page, ctx) {
        const offset = pageOffset(page, SEARCH_PAGE)
        const data = await use(ctx).call('/api/cloudsearch/pc', {
          s: keyword.trim(), type: SEARCH_TYPES[kind], offset, limit: SEARCH_PAGE, total: true,
        }, ctx.signal)
        return searchResults(data?.result, kind, offset)
      },
    },

    stream: {
      qualities: OFFERED_QUALITIES,

      async maximumQuality(ctx) {
        const session = use(ctx)
        await ensureProfile(session, ctx)
        return session.maximumQuality
      },

      /**
       * `song/enhance/player/url/v1` 按请求的档位；服务端降到歌曲和账号有的最好一档，并说是哪档（`level`）。地址 20 分钟有效。
       * 账号不能完整播放的歌回的是试听片段（`freeTrialInfo`）。
       */
      async streams(input, quality, ctx) {
        if (input.length === 0) return []
        const session = use(ctx)
        const asked: AudioQuality = rank(quality) < rank('standard') ? 'standard' : quality
        const found = new Map<string, any>()
        for (let start = 0; start < input.length; start += STREAM_BATCH) {
          const batch = input.slice(start, start + STREAM_BATCH)
          const data = await session.call('/api/song/enhance/player/url/v1', {
            ids: idList(batch.map((item) => String(numberID(item.id)))), level: levelOf(asked),
            encodeType: quality === 'spatialMultichannel' ? 'mp4' : 'flac',
          }, ctx.signal)
          // 不按请求的顺序。
          for (const item of list(data?.data)) {
            const id = text(item?.id)
            if (id) found.set(id, item)
          }
        }
        const now = new Date()
        return input.map((item): StreamResult => {
          const entry = found.get(item.id)
          const granted = entry ? stream(entry, item.id, now) : undefined
          return granted ? { stream: granted } : unavailable(item, entry, session.isLoggedIn)
        })
      },
    },

    lyrics: {
      async lyrics(input, ctx) {
        const data = await use(ctx).call('/api/song/lyric/v1', {
          id: input.id, cp: false, tv: 0, lv: 0, rv: 0, kv: 0, yv: 0, ytv: 0, yrv: 0,
        }, ctx.signal)
        return lyrics(data)
      },
    },

    recommend: {
      daily,

      /** 私人雷达：首页第一个算法歌单（block 按账号给出它），一次给全。 */
      async radar(page, ctx) {
        if (page > 1) return { items: [], hasMore: false }
        const session = use(ctx)
        if (!session.isLoggedIn) throw loginRequired()
        const parsed = blocks(await session.call('/api/homepage/block/page', { refresh: false, cursor: null }, ctx.signal))
        const radar = generatedPlaylists(parsed)[0]
        if (!radar) throw new SourceError('not_found', '还没有私人雷达')
        const collection = await playlistDetail(radar.id, ctx)
        return { items: collection.tracks, hasMore: false, total: collection.tracks.length }
      },
    },

    radio: {
      /** 网易云自己的「电台」是播客，所以没有电台列表。 */
      async radios() {
        return []
      },

      /** 私人FM 的几种模式，登录后才有。 */
      async featured(ctx) {
        if (!use(ctx).isLoggedIn) return []
        return RADIO_MODES.map(({ mode, title }) => ({ id: `${RADIO_PREFIX}${mode}`, title }))
      },

      /** `v1/radio/get` 按电台的模式问两次；完全不能播的丢掉。 */
      async next(radio, ctx) {
        const session = use(ctx)
        if (!session.isLoggedIn) throw loginRequired()
        const mode = radio.id.startsWith(RADIO_PREFIX) ? radio.id.slice(RADIO_PREFIX.length) : 'DEFAULT'
        const result: Track[] = []
        for (let call = 0; call < RADIO_CALLS; call++) {
          const data = await session.call('/api/v1/radio/get', { mode, subMode: '', limit: 3 }, ctx.signal)
          for (const item of compact(list(data?.data), (json) => parseTrack(json))) {
            if (!result.some((existing) => existing.id === item.id)) result.push(item)
          }
        }
        return result.filter((item) => !item.access.isUnavailable)
      },
    },

    library: {
      /** 我喜欢和几个数目，并行：歌单（自己的和收藏的在一个列表里）、`subcount`、收藏的专辑（只要一张，为了它的数目）。 */
      async overview(ctx): Promise<LibraryOverview> {
        const session = use(ctx)
        const [counts, albums, playlists] = await Promise.all([
          attempt(() => session.call('/api/subcount', {}, ctx.signal)),
          attempt(() => session.call('/api/album/sublist', { offset: 0, limit: 1, total: true }, ctx.signal)),
          allPlaylists(ctx),
        ])
        const subscribed = int(counts?.subPlaylistCount)
        return prune({
          likedTracks: playlists.find(isLikedPlaylist),
          albumCount: int(albums?.count),
          // 歌单数是收藏的加上自己建的。
          playlistCount: subscribed !== undefined
            ? subscribed + playlists.filter((entry) => entry.isOwned && !isLikedPlaylist(entry)).length
            : undefined,
        })
      },

      async likedTracks(ctx) {
        const liked = (await allPlaylists(ctx)).find(isLikedPlaylist)
        if (!liked) throw new SourceError('not_found', '没有找到“我喜欢的音乐”')
        return playlistDetail(liked.id, ctx)
      },

      async createdPlaylists(ctx) {
        return (await allPlaylists(ctx)).filter((entry) => entry.isOwned && !isLikedPlaylist(entry))
      },

      /** 收藏的歌单和自己的在同一个列表里：这里分页。 */
      async favoritePlaylists(page, ctx) {
        const saved = (await allPlaylists(ctx)).filter((entry) => !entry.isOwned)
        const start = pageOffset(page, LIBRARY_PAGE)
        const items = saved.slice(start, start + LIBRARY_PAGE)
        return { items, hasMore: start + items.length < saved.length, total: saved.length }
      },

      async favoriteAlbums(page, ctx) {
        return savedPage('/api/album/sublist', page, album, ctx)
      },

      async followedArtists(page, ctx) {
        return savedPage('/api/artist/sublist', page, artist, ctx)
      },

      /** `song/like/check`：问的 id 里红心了的。 */
      async likedStates(input, ctx) {
        const session = use(ctx)
        if (!session.isLoggedIn) throw loginRequired()
        const ids = [...new Set(input.map((item) => item.id))]
        if (ids.length === 0) return {}
        const data = await session.call('/api/song/like/check', { trackIds: idList(ids.map((id) => String(numberID(id)))) }, ctx.signal)
        const liked = new Set(compact(list(data?.ids), text))
        return Object.fromEntries(ids.map((id) => [id, liked.has(id)]))
      },

      /** `radio/like`，一首一首地（网页的 weapi 回 -460）。 */
      async setLiked(liked, input, ctx) {
        const session = use(ctx)
        if (!session.isLoggedIn) throw loginRequired()
        for (const item of input) {
          await session.call('/api/radio/like', {
            alg: 'itembased', trackId: String(numberID(item.id)), like: liked ? 'true' : 'false', time: '3',
          }, ctx.signal)
        }
      },
    },

    listen: {
      /** 客户端的播放日志（`feedback/weblog`），一首一条；尽力而为。 */
      async report(input, playedSeconds, _startedAt, ctx) {
        const session = use(ctx)
        if (!session.isLoggedIn || !/^\d+$/.test(input.id)) return
        await attempt(() => session.call('/api/feedback/weblog', { logs: listenLogs(input, playedSeconds) }, ctx.signal))
      },
    },

    comments: { comments },
  }
}

