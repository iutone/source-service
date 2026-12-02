// IUTone 自建源：QQ音乐（音乐源）。照 IUMusic 的 `Music/Core/QQMusic` 移植：网页端的网关 `musics.fcg`（zzc 签名 +
// ag-1 加密，出错时退回明文的 `musicu.fcg`），几处用 QQ音乐 App 的 comm（首页信息流、每日30首）；扫码登录（QQ / 微信），
// 凭证存在服务端、过半寿命自动续期；`vkey` 取流，CDN 地址不需要特别的头，直接给 App（带 `expiresAt`）。
// 浏览不需登录；完整播放、每日30首、我的音乐要登录。研究文档见 docs/qqmusic-web/。
// 随镜像发布在 /app/plugins/qqmusic，默认不启用：在 config.yaml 的 sources 里按路径加上。
import { fileURLToPath } from 'node:url'
import type {
  Album, AlbumDetail, Artist, ArtistDetail, AudioQuality, CategoryGroup, DiscoverSection, DiscoverShortcut, LibraryOverview,
  LoginStep, LyricsResponse, MusicCategory, MusicCommentPage, MusicCommentsRequest, MusicPage, MusicSearchKind,
  MusicSearchResults, Playlist, Radio, StreamResult, Toplist, ToplistGroup, Track, TrackCollection, TrackDetail,
} from '@iyt-source/protocol'
import { AUDIO_QUALITIES } from '@iyt-source/protocol'
import { badRequest, SourceError, type Ctx, type MusicSourcePlugin } from '@iyt-source/kit'
import { bool, chunks, idOf, int, list, text } from './json.ts'
import { login, type LoginFlow } from './login.ts'
import { lyricsFrom } from './lyrics.ts'
import {
  albumDetail, artistFacts, artistWiki, basicPlaylist, cardPlaylist, commentPage, dailyCard, detailArtist, dissPlaylist,
  favoriteAlbum, favoritePlaylist, followedArtist, hotKeywords, indexArtist, isDailyCard, LEGACY_PAGE_SIZE, legacyTracks,
  libraryDissPlaylist, LIKED_DIR_ID, listAlbum, lyricMatch, memberArtist, newAlbum, ownPlaylist, page, parseCommentCursor,
  PlaylistKey, radio, searchAlbum, searchArtist, searchPlaylist, shelfTitle, similarArtist, songFacts,
  songID, songLabels, songType, suggestions, toplist, toplistPeriods, track, TrackKey, tracks as parseTracks, trialRange,
  mediaMID, artwork as imageTemplate, v2Tracks,
} from './parse.ts'
import {
  apiError, invalid, parseBody, qm, QQMusicAPIError, QQMusicSession, REFERER, STREAM_HOST, unwrap, type Channel,
  type QMRequest,
} from './session.ts'

export interface QQMusicOptions {
  name?: string
  /** 扫码用哪个：`qq`（默认）或 `wechat`。QQ 的码取不到时自动改用微信。两个是不同的 QQ音乐账号，除非在客户端绑定过。 */
  login?: LoginFlow
  /** 网关通道：`encrypted`（默认，同网页）、`signed`、`plain`（明文；取流、红心会被拒）。 */
  channel?: Channel
}

const PLAYLIST_PAGE = 30
const NEW_ALBUM_PAGE = 40
/** `GetSingerListIndex` 一页总是 80。 */
const ARTIST_PAGE = 80
/** `GetRecommendFeed` 到 400 为止。 */
const RECOMMEND_FEED_LIMIT = 400
/** 客户端信息流里账号的推荐那一架（猜你喜欢、每日30首…）。 */
const PICKS_SHELF = 301
/** MV 榜列的是视频。 */
const MV_TOPLIST = '201'
/** App 的 comm（CLIENT.md §1）：带它 `get_recommend_feed` 才给 App 首页（含每日30首）。 */
const CLIENT_COMM = { ct: 11, cv: 20_090_008, v: 20_090_008, tmeAppID: 'qqmusic' }
/** 新碟的地区（`get_new_album_area`）→ 新歌的类型（`get_new_song_info`）：两张表的编号不同。 */
const SONG_TYPE_BY_AREA: Record<string, number> = { 1: 1, 2: 6, 3: 2, 4: 4, 5: 3 }
const LATEST_SONG_TYPE = 5
const DEFAULT_ALBUM_AREA = 1
const SONG_BATCH = 1000
const TOPLIST_BATCH = 300
const TRACK_INFO_BATCH = 100
const ARTIST_TRACK_PAGE = 50
const ARTIST_ALBUM_PAGE = 80
const OTHER_ALBUMS = 12
const ARTIST_PREVIEW = 20
const DAILY_PERIODS = 60
/** `do_search_v2` 一页 10 首，不管要多少。 */
const TRACK_SEARCH_PAGE = 10
const SEARCH_PAGE = 30
const LEGACY_SEARCH = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp'
/** `do_search_v2` 拒绝匿名（和部分）调用时的码。 */
const SEARCH_REFUSED = 2001
const LIBRARY_PAGE = 30
const LIKED_BATCH = 100
const PERSONAL_RADIO = '99'
const RADIO_BATCH = 10
const COMMENT_MODULE = 'music.globalComment.CommentRead'
/** 更大的页会被拒（10000）。 */
const COMMENT_PAGE = 25
const REPLY_PAGE = 20
const LISTEN_REPORT = 'https://stat6.y.qq.com/pc/fcgi-bin/cgi_music_webreport.fcg'
/** 取流请求一次最多 100 个文件名。 */
const VKEY_BATCH = 100
/** 响应没给 `expiration` 时。 */
const DEFAULT_LIFETIME = 7200

/** 每个音质的明文文件，从高到低：`前缀 + media_mid + 扩展名`。 */
export const FILES: [AudioQuality, string, string][] = [
  ['spatialMultichannel', 'Q001', '.flac'],
  ['spatial', 'Q000', '.flac'],
  ['master', 'AI00', '.flac'],
  ['hiRes', 'RS01', '.flac'],
  ['lossless', 'F000', '.flac'],
  ['high', 'M800', '.mp3'],
  ['standard', 'C400', '.m4a'],
  ['low', 'C200', '.m4a'],
]
const QUALITIES: AudioQuality[] = FILES.map(([quality]) => quality).reverse()
const rank = (quality: AudioQuality) => AUDIO_QUALITIES.indexOf(quality)

/** 歌曲有的、不高于 `quality` 的音质，从高到低。没有目录数据时用每首都有的标准。 */
export function candidates(t: Track, quality: AudioQuality): AudioQuality[] {
  const known = t.qualities.length ? t.qualities : ['standard' as AudioQuality]
  return known.filter((q) => rank(q) <= rank(quality) && FILES.some(([offered]) => offered === q)).sort((a, b) => rank(b) - rank(a))
}

export function filename(quality: AudioQuality, t: Track): string {
  const [, prefix, suffix] = FILES.find(([q]) => q === quality)!
  return `${prefix}${mediaMID(t)}${suffix}`
}

/** 网页播放器的试听文件（`RS02` + media mid）。 */
export const previewFilename = (t: Track) => `RS02${mediaMID(t)}.mp3`
const hasPreview = (t: Track) => t.access.isPreviewOnly || trialRange(t) !== undefined
const fileKey = (mid: string, name: string) => `${mid}|${name}`

/** `CgiGetVkey` 的 data → 拿到地址的文件（`songmid|filename` → 地址、到期）。 */
export function grantedFiles(data: any, now = Date.now()): Map<string, { url: string; expiresAt: number }> {
  const expiration = int(data?.expiration)
  const lifetime = expiration && expiration > 0 ? expiration : DEFAULT_LIFETIME
  const result = new Map<string, { url: string; expiresAt: number }>()
  for (const info of list(data?.midurlinfo)) {
    const mid = text(info?.songmid)
    const name = text(info?.filename)
    const purl = text(info?.purl)
    if (!mid || !name || !purl) continue
    const url = /^https?:\/\//.test(purl) ? purl : STREAM_HOST + purl
    result.set(fileKey(mid, name), { url, expiresAt: now + lifetime * 1000 })
  }
  return result
}

/** 网页播放器的听歌上报地址；没有数字歌曲 id 时 undefined。 */
export function listenURL(t: Track, playedSeconds: number, startedAt: Date, uin: string | undefined, guid: string): string | undefined {
  const id = songID(t)
  if (!id) return undefined
  const fields: [string, string][] = [
    ['Count', '1'], ['Fqq', uin ?? '0'], ['Fguid', guid], ['Ffromtag1', '10050'], ['Ffromtag2', String(id)],
    ['Fsong_id', String(id)], ['Fplay_time', String(Math.max(0, Math.round(playedSeconds)))],
    ['Fstart_time', String(Math.floor(startedAt.getTime() / 1000))], ['Ftype', '3'], ['Fversion', '1'], ['Fid1', '0'],
  ]
  return `${LISTEN_REPORT}?${fields.map(([k, v]) => `${k}=${v}`).join('&')}`
}

/** "A"…"Z" → 1…26，"#" → 27，否则全部（-100）。 */
export function initialIndex(initial: string | undefined): number {
  const value = initial?.toUpperCase()
  if (!value || [...value].length !== 1) return -100
  if (value === '#') return 27
  if (value >= 'A' && value <= 'Z') return value.charCodeAt(0) - 64
  return Number.isInteger(Number(value)) ? Number(value) : -100
}

/** 19 位随机数字；服务器接受任何值。 */
const searchID = () => String(1 + Math.floor(Math.random() * 9)) + Array.from({ length: 18 }, () => Math.floor(Math.random() * 10)).join('')

const SEARCH_TYPE: Record<MusicSearchKind, number> = { tracks: 0, artists: 1, albums: 2, playlists: 3, lyrics: 7 }

/** 歌手库的筛选组：键（App 传回的 query 名）、名字、`GetSingerListIndex` 的 `tags` 字段。 */
const ARTIST_FILTERS = [
  { key: 'area', name: '地区', tag: 'area' },
  { key: 'gender', name: '性别', tag: 'sex' },
  { key: 'genre', name: '流派', tag: 'genre' },
  { key: 'initial', name: '首字母', tag: 'index' },
] as const

const numeric = (id: string | undefined) => (id && /^\d+$/.test(id) ? id : undefined)

interface State {
  session: QQMusicSession
  /** 已经开始过的电台：`firstplay` 只在第一批是 1。 */
  startedRadios: Set<string>
}

const factory = (options: Record<string, unknown>) => createQQMusicSource(options as QQMusicOptions)
export default factory

export function createQQMusicSource(options: QQMusicOptions = {}): MusicSourcePlugin {
  const states = new Map<string, State>()
  const flow: LoginFlow = options.login === 'wechat' ? 'wechat' : 'qq'

  function use(ctx: Ctx): State {
    let state = states.get(ctx.store.directory)
    if (!state) {
      state = { session: new QQMusicSession(ctx.store, options.channel ?? 'encrypted'), startedRadios: new Set() }
      states.set(ctx.store.directory, state)
    }
    return state
  }

  const call = (ctx: Ctx, request: QMRequest, comm?: Record<string, unknown>) => use(ctx).session.call(request, { comm, signal: ctx.signal })
  const callAll = (ctx: Ctx, requests: QMRequest[], comm?: Record<string, unknown>) => use(ctx).session.callAll(requests, { comm, signal: ctx.signal })
  const ownEuin = (ctx: Ctx) => use(ctx).session.credential?.encryptedUin

  // MARK: 首页

  function recommendedPlaylist(json: any, ctx: Ctx): Playlist | undefined {
    const playlist = basicPlaylist(json?.Playlist?.basic, ownEuin(ctx))
    const source = text(json?.WhereFrom)
    if (playlist && source) playlist.context = { ...playlist.context, [PlaylistKey.source]: source }
    return playlist
  }

  /** 推荐架上的一张卡：电台（type 700）或歌单（type 500：每日30首、算法歌单），和卡上那首歌的 id。 */
  function shortcut(card: any): { shortcut: DiscoverShortcut; sampleID?: number } | undefined {
    const badge = text(list(card?.card_extra_info?.PlaylistExt)[0]?.LayerTitle)
    const sampleID = int(card?.extra_info?.songid)
    const type = int(card?.type)
    if (type === 700) {
      const id = idOf(card.id)
      const title = text(card.title)
      if (!id || !title) return undefined
      const station: Radio = { id, title, ...(imageTemplate(card.cover) ? { artwork: imageTemplate(card.cover) } : {}) }
      return { shortcut: { target: { radio: station }, ...(badge ? { badge } : {}) }, sampleID }
    }
    if (type === 500) {
      if (idOf(card.id) === '0') return undefined
      const playlist = cardPlaylist(card)
      if (!playlist) return undefined
      const ugc = text(card.miscellany?.recomUgc)
      if (ugc) playlist.context = { ...playlist.context, [PlaylistKey.recommendUgc]: ugc }
      return {
        shortcut: { target: { playlist }, role: isDailyCard(card) ? 'daily' : 'generated', ...(badge ? { badge } : {}) },
        sampleID,
      }
    }
    return undefined
  }

  /** App 首页信息流的第一页：账号的推荐（301 架），然后它的歌曲行和歌单行。出错不抛：网页的模块就够一个首页。 */
  async function clientFeed(ctx: Ctx): Promise<{ picks?: DiscoverSection; rows: DiscoverSection[] }> {
    let data: any
    try {
      data = await call(ctx, qm('music.recommend.RecommendFeed', 'get_recommend_feed', { direction: 0, page: 1, s_num: 0, v_cache: [] }), CLIENT_COMM)
    } catch (error) {
      if (ctx.signal.aborted) throw error
      return { rows: [] }
    }
    let picks: { title: string; entries: { shortcut: DiscoverShortcut; sampleID?: number }[] } | undefined
    const rows: { id: string; title: string; playlists: Playlist[]; songIDs: number[] }[] = []
    for (const shelf of list(data?.v_shelf)) {
      const shelfID = int(shelf?.id) ?? 0
      const cards = list(shelf?.v_niche).flatMap((niche) => list(niche?.v_card))
      if (shelfID === PICKS_SHELF) {
        const entries = cards.flatMap((card) => shortcut(card) ?? [])
        if (entries.length) picks = { title: shelfTitle(shelf), entries }
        continue
      }
      const playlists = cards.filter((card) => int(card?.type) === 500).flatMap((card) => cardPlaylist(card) ?? [])
      const songIDs = cards.filter((card) => int(card?.type) === 200).flatMap((card) => int(card?.id) ?? [])
      if (!playlists.length && !songIDs.length) continue
      rows.push({ id: `feed-${shelfID}-${rows.length}`, title: shelfTitle(shelf), playlists, songIDs })
    }
    // 歌曲行和推荐卡上的歌只有 id：一次补全（≤ 100）。
    const ids = [...(picks?.entries.flatMap((entry) => entry.sampleID ?? []) ?? []), ...rows.flatMap((row) => row.songIDs)].slice(0, 100)
    const byID = new Map<number, Track>()
    if (ids.length) {
      try {
        const info = await call(ctx, qm('music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo', { ids, types: ids.map(() => 0) }))
        for (const t of parseTracks(info?.tracks)) {
          const id = songID(t)
          if (id) byID.set(id, t)
        }
      } catch (error) {
        if (ctx.signal.aborted) throw error
      }
    }
    const section: DiscoverSection | undefined = picks && {
      id: 'for-you',
      title: picks.title || '为你推荐',
      content: {
        shortcuts: picks.entries.map(({ shortcut: entry, sampleID }) => {
          const sample = sampleID !== undefined ? byID.get(sampleID) : undefined
          return sample ? { ...entry, sample } : entry
        }),
      },
    }
    const sections = rows.flatMap((row): DiscoverSection[] => {
      if (row.playlists.length) return [{ id: row.id, title: row.title, content: { playlists: row.playlists } }]
      const songs = row.songIDs.flatMap((id) => byID.get(id) ?? [])
      return songs.length ? [{ id: row.id, title: row.title, content: { tracks: songs } }] : []
    })
    return { picks: section, rows: sections }
  }

  // MARK: 目录

  function dissRequest(tid: string, begin: number, onlySongs: boolean, guid: string): QMRequest {
    return qm('music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {
      disstid: Number(tid), userinfo: 1, tag: 1, orderlist: 1, song_begin: begin, song_num: SONG_BATCH,
      onlysonglist: onlySongs ? 1 : 0, enc_host_uin: '', guid,
    })
  }

  /** `uniform_get_Dissinfo` 把自己的失败（不存在：-100006）放在成功的模块里。 */
  function checked(data: any): any {
    const code = int(data?.code)
    if (code !== undefined && code !== 0) throw apiError(code, text(data?.msg) ?? '歌单不存在或无权访问')
    return data
  }

  /** 一个歌单的全部歌曲（`song_num: 0`，主人没锁时不登录也能读）。 */
  async function loadDiss(ctx: Ctx, tid: string): Promise<{ dirinfo: any; tracks: Track[]; total?: number }> {
    const data = checked(await call(ctx, qm('music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {
      disstid: Number(tid) || 0, song_begin: 0, song_num: 0, userinfo: 1, orderlist: 1, enc_host_uin: '',
    })))
    return { dirinfo: data?.dirinfo, tracks: parseTracks(data?.songlist), total: int(data?.total_song_num) ?? int(data?.dirinfo?.songnum) }
  }

  const albumKey = (id: string) => (numeric(id) ? { albumMid: '', albumID: Number(id) } : { albumMid: id, albumID: 0 })
  const albumSongs = (key: Record<string, unknown>, begin: number) =>
    qm('music.musichallAlbum.AlbumSongList', 'GetAlbumSongList', { ...key, begin, num: SONG_BATCH, order: 2 })
  const toplistRequest = (topID: number, period: string | undefined, offset: number, num: number) =>
    qm('musicToplist.ToplistInfoServer', 'GetDetail', { topid: topID, offset, num, period: period ?? '' })
  const artistTracksRequest = (mid: string, order: 'popular' | 'latest', begin: number, num: number) =>
    qm('musichall.song_list_server', 'GetSingerSongList', { singerMid: mid, order: order === 'popular' ? 1 : 0, begin, num })
  const artistAlbumsRequest = (mid: string, begin: number, num: number) =>
    qm('music.musichallAlbum.AlbumListServer', 'GetAlbumList', { singerMid: mid, order: 0, begin, num, songNumTag: 0, singerID: 0 })

  async function songDetail(ctx: Ctx, id: string): Promise<Track> {
    const param = numeric(id) ? { song_id: Number(id), song_type: 0 } : { song_mid: id }
    const data = await call(ctx, qm('music.pf_song_detail_svr', 'get_song_detail_yqq', param))
    const parsed = track(data?.track_info)
    if (!parsed) throw new SourceError('not_found', '歌曲不存在')
    return parsed
  }

  /** 关联接口要的数字 id；只知道 mid 的先查一次。 */
  async function songIDOf(ctx: Ctx, t: Track): Promise<number> {
    const known = songID(t)
    if (known) return known
    const id = songID(await songDetail(ctx, t.id))
    if (!id) throw invalid('缺少歌曲 id')
    return id
  }

  // MARK: 搜索

  /** `client_search_cp`（免登录）：歌曲（`t=0`）或歌词（`t=7`），老结构，最多 600。 */
  async function legacySearch(ctx: Ctx, query: string, type: number, pageNumber: number): Promise<MusicPage<Track>> {
    const url = `${LEGACY_SEARCH}?${new URLSearchParams({ w: query, p: String(pageNumber), n: String(LEGACY_PAGE_SIZE), t: String(type), format: 'json' })}`
    const response = await use(ctx).session.fetch(url, { headers: { referer: REFERER } }, ctx.signal)
    const body = new Uint8Array(await response.arrayBuffer())
    if (!response.ok) throw invalid(`HTTP ${response.status}`)
    const json = parseBody(body)
    const code = int(json?.code)
    if (code !== undefined && code !== 0) throw apiError(code)
    return legacyTracks(json?.data, type === 7)
  }

  // MARK: 取流

  /** 每对（歌、文件）的 `CgiGetVkey`，100 个一组，所有组一次网关请求；被拒的文件不在结果里。 */
  async function grant(ctx: Ctx, files: { track: Track; name: string }[]): Promise<Map<string, { url: string; expiresAt: number }>> {
    const { session } = use(ctx)
    const uin = session.credential?.musicID ?? '0'
    const requests = chunks(files, VKEY_BATCH).map((batch) => qm('vkey.GetVkeyServer', 'CgiGetVkey', {
      guid: session.guid, uin, loginflag: 1, platform: '20', songmid: batch.map((f) => f.track.id),
      songtype: batch.map((f) => songType(f.track)), filename: batch.map((f) => f.name),
    }))
    const granted = new Map<string, { url: string; expiresAt: number }>()
    for (const result of await session.callAll(requests, { signal: ctx.signal })) {
      if (result.ok) {
        for (const [key, value] of grantedFiles(result.data)) if (!granted.has(key)) granted.set(key, value)
      } else if (result.error.code === 'login_required' && session.isLoggedIn) {
        throw result.error
      }
      // 被拒的一组留给试听 / 不可播。
    }
    return granted
  }

  function unavailable(ctx: Ctx, t: Track): StreamResult {
    if (!use(ctx).session.isLoggedIn) return { unavailable: 'requiresLogin' }
    // 单独售卖、会员不包含的（它们和会员歌一样带 pay_play）。
    if (t.access.requiresPurchase) return { unavailable: 'notAvailable', message: '数字专辑，在 QQ 音乐购买后才能播放' }
    if (t.access.isMembersOnly) return { unavailable: 'requiresMembership' }
    return { unavailable: 'notAvailable', message: t.access.isUnavailable ? '这首歌暂无版权' : '暂时无法播放这首歌' }
  }

  // MARK: 我的

  async function ownPlaylists(ctx: Ctx): Promise<Playlist[]> {
    const credential = use(ctx).session.requireLogin()
    const data = await call(ctx, qm('music.musicasset.PlaylistBaseRead', 'GetPlaylistByUin', { uin: credential.musicID, bWithoutStatus: false }))
    return list(data?.v_playlist).flatMap((item) => ownPlaylist(item) ?? [])
  }

  const isLiked = (p: Playlist) => p.context?.[PlaylistKey.dirID] === String(LIKED_DIR_ID)
  /** 不含「我喜欢」和其他特殊目录（202…209：QQ空间音乐、上传…）。 */
  const isCreated = (p: Playlist) => {
    const dir = Number(p.context?.[PlaylistKey.dirID])
    return Number.isFinite(dir) && !(dir >= LIKED_DIR_ID && dir <= 209)
  }

  function rememberEuin(ctx: Ctx, euin: string) {
    const { session } = use(ctx)
    const credential = session.credential
    if (!credential || credential.encryptedUin || euin.endsWith('*')) return
    session.learnedEncryptedUin = { musicID: credential.musicID, euin }
    session.apply({ ...credential, encryptedUin: euin })
  }

  /** 收藏列表按 euin 读：凭证里的，否则「我喜欢」的 `dirinfo.encrypt_uin`（主人就是这个账号），学到后存进凭证。 */
  async function encryptedUin(ctx: Ctx): Promise<string> {
    const { session } = use(ctx)
    const credential = session.requireLogin()
    if (credential.encryptedUin) return credential.encryptedUin
    const learned = session.learnedEncryptedUin
    if (learned && learned.musicID === credential.musicID) return learned.euin
    const liked = (await ownPlaylists(ctx)).find(isLiked)
    if (!liked) throw invalid('无法确定账号的 euin')
    const data = await call(ctx, qm('music.srfDissInfo.aiDissInfo', 'uniform_get_Dissinfo', {
      disstid: Number(liked.id) || 0, song_begin: 0, song_num: 1, onlysonglist: 0,
    }))
    const euin = text(data?.dirinfo?.encrypt_uin)
    if (!euin || euin.endsWith('*')) throw invalid('无法确定账号的 euin')
    rememberEuin(ctx, euin)
    return euin
  }

  const offset = (pageNumber: number) => Math.max(pageNumber - 1, 0) * LIBRARY_PAGE

  function libraryPage<Item>(data: any, key: string, parse: (json: any) => Item | undefined): MusicPage<Item> {
    const items = list(data?.[key]).flatMap((item) => parse(item) ?? [])
    return page(items, (int(data?.hasmore) ?? 0) !== 0 && items.length > 0, int(data?.total))
  }

  /** 写操作把失败放在 `data` 里的 `retCode` 或数字 `result`。 */
  function checkWrite(data: any) {
    for (const key of ['retCode', 'result', 'code']) {
      const code = int(data?.[key])
      if (code !== undefined && code !== 0) throw apiError(code, text(data?.msg) ?? text(data?.reason))
    }
  }

  // MARK: 评论

  /** `BizType` / `BizId`（SONG.md §5）：数字 id。 */
  async function biz(ctx: Ctx, target: MusicCommentsRequest['target']): Promise<[number, string]> {
    if ('track' in target) {
      const id = songID(target.track)?.toString() ?? numeric(target.track.id)
      if (!id) throw badRequest('歌曲缺少数字 id')
      return [1, id]
    }
    if ('album' in target) {
      const album = target.album
      const known = ['albumID', 'albumId', 'id'].map((key) => album.context?.[key]).find(Boolean) ?? numeric(album.id)
      if (known) return [2, known]
      const data = await call(ctx, qm('music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', { albumMid: album.id, albumID: 0 }))
      const id = idOf(data?.basicInfo?.albumID)
      if (!id) throw new SourceError('not_found', `专辑 ${album.id}`)
      return [2, id]
    }
    if ('playlist' in target) {
      const id = numeric(target.playlist.id) ?? target.playlist.context?.tid ?? target.playlist.context?.dissid
      if (!id) throw badRequest('歌单缺少数字 id')
      return [3, id]
    }
    const id = numeric(target.toplist.id) ?? target.toplist.context?.topID
    if (!id) throw badRequest('榜单缺少数字 id')
    return [4, id]
  }

  // MARK: 插件

  return {
    kind: 'music',
    info: {
      name: options.name ?? 'QQ音乐',
      brand: { tint: '#31C27C', tabIconIsWordmark: false },
      assets: {
        logo: fileURLToPath(new URL('../assets/logo.png', import.meta.url)),
        // IUMusic 的 QQ音乐首页标签图标（@3x），按模板图渲染。
        tabIcon: fileURLToPath(new URL('../assets/tab.png', import.meta.url)),
      },
    },

    account: {
      methods: ['qr'],
      // 浏览、搜歌、歌词、评论都不需登录；匿名取流只给试听片段。
      requiredFor: 'play',
      async state(ctx) {
        const { session } = use(ctx)
        const credential = session.credential
        if (!credential) return { loggedIn: false }
        const cached = session.profile
        if (cached) return { loggedIn: true, profile: cached }
        try {
          return { loggedIn: true, profile: await session.refreshProfile(ctx.signal) }
        } catch (error) {
          if (error instanceof SourceError && error.code === 'login_required') {
            session.clear()
            return { loggedIn: false }
          }
          // 读不到账号不算退出：凭证还在。
          return { loggedIn: true, profile: { name: credential.musicID } }
        }
      },
      begin(_method, ctx): AsyncIterable<LoginStep> {
        return login(use(ctx).session, flow, ctx.signal, (error) => {
          ctx.log.warn('qqmusic: QQ login code unavailable, using WeChat', { error: String(error) })
        })
      },
      async logout(ctx) {
        const state = use(ctx)
        state.session.clear()
        state.startedRadios.clear()
      },
    },

    discover: {
      /** 网页首页的行（推荐歌单、新歌首发、新碟首发）一次网关请求，App 信息流另一次（comm 不同）。一个模块失败只少它的行。 */
      async home(ctx) {
        const feed = clientFeed(ctx)
        const web = await callAll(ctx, [
          qm('music.playlist.PlaylistSquare', 'GetRecommendFeed', { From: 0, Size: PLAYLIST_PAGE }),
          qm('newsong.NewSongServer', 'get_new_song_info', { type: LATEST_SONG_TYPE }),
          qm('newalbum.NewAlbumServer', 'get_new_album_info', { area: DEFAULT_ALBUM_AREA, start: 0, sin: 0, num: NEW_ALBUM_PAGE }),
        ])
        const { picks, rows } = await feed
        const sections: DiscoverSection[] = []
        if (picks) sections.push(picks)
        if (web[0].ok) {
          const playlists = list(web[0].data?.List).flatMap((item) => recommendedPlaylist(item, ctx) ?? [])
          if (playlists.length) sections.push({ id: 'recommend-playlists', title: '推荐歌单', content: { playlists }, more: 'recommendedPlaylists' })
        }
        sections.push(...rows)
        if (web[1].ok) {
          const songs = parseTracks(web[1].data?.songlist)
          if (songs.length) sections.push({ id: 'new-tracks', title: '新歌首发', content: { tracks: songs }, more: 'newTracks' })
        }
        if (web[2].ok) {
          const albums = list(web[2].data?.albums).flatMap((item) => newAlbum(item) ?? [])
          if (albums.length) sections.push({ id: 'new-albums', title: '新碟首发', content: { albums }, more: 'newAlbums' })
        }
        return sections
      },

      /** `ToplistInfoServer.GetAll`，不含 MV 榜。 */
      async toplists(ctx): Promise<ToplistGroup[]> {
        const data = await call(ctx, qm('musicToplist.ToplistInfoServer', 'GetAll', {}))
        return list(data?.group).flatMap((group) => {
          const toplists = list(group?.toplist).flatMap((item) => toplist(item) ?? []).filter((t) => t.id !== MV_TOPLIST)
          return toplists.length ? [{ title: text(group.groupName) ?? '', toplists }] : []
        })
      },

      /** `GetAllTag`，不含账号的「最近常用」；AI 分类（`source` 1）加 `ai:` 前缀，另一个接口列。 */
      async playlistCategories(ctx): Promise<CategoryGroup[]> {
        const data = await call(ctx, qm('music.playlist.PlaylistSquare', 'GetAllTag', {}))
        return list(data?.v_group).flatMap((group) => {
          if (int(group?.group_id) === 0) return []
          const categories = list(group.v_item).flatMap((item): MusicCategory[] => {
            const id = idOf(item?.id)
            const name = text(item?.name)
            return id && name ? [{ id: int(item.source) === 1 ? `ai:${id}` : id, name }] : []
          })
          return categories.length ? [{ name: text(group.group_name) ?? '', categories }] : []
        })
      },

      /** 无分类：推荐（`GetRecommendFeed`，个性化，最多 400）；分类：`get_category_content`；AI 分类：`get_ai_category_content`（一页 12）。 */
      async playlists(category, pageNumber, ctx): Promise<MusicPage<Playlist>> {
        const index = Math.max(pageNumber, 1) - 1
        if (!category) {
          const from = index * PLAYLIST_PAGE
          if (from >= RECOMMEND_FEED_LIMIT) return { items: [], hasMore: false }
          const data = await call(ctx, qm('music.playlist.PlaylistSquare', 'GetRecommendFeed', { From: from, Size: PLAYLIST_PAGE }))
          const items = list(data?.List).flatMap((item) => recommendedPlaylist(item, ctx) ?? [])
          const limit = int(data?.FromLimit) ?? RECOMMEND_FEED_LIMIT
          return { items, hasMore: (bool(data?.HasMore) ?? false) && items.length > 0 && from + PLAYLIST_PAGE < limit }
        }
        const isAI = category.startsWith('ai:')
        const id = Number(isAI ? category.slice(3) : category) || 0
        const param = { caller: '1', category_id: id, size: PLAYLIST_PAGE, page: index, use_page: 1 }
        const data = await call(ctx, isAI
          ? qm('music.playlist.AiPlCategory', 'get_ai_category_content', param)
          : qm('music.playlist.PlayListCategory', 'get_category_content', param))
        const raw = list(data?.content?.v_item)
        const items = raw.flatMap((item) => basicPlaylist(item?.basic, ownEuin(ctx)) ?? [])
        const total = int(data?.content?.total_cnt)
        const seen = index * (isAI ? 12 : PLAYLIST_PAGE) + raw.length
        return page(items, raw.length > 0 && (total === undefined || seen < total), total)
      },

      /** 新碟的地区（内地 / 港台 / 欧美 / 韩国 / 日本）；新歌按自己的类型对应。 */
      async newReleaseRegions(ctx): Promise<MusicCategory[]> {
        const data = await call(ctx, qm('newalbum.NewAlbumServer', 'get_new_album_area', {}))
        return list(data?.area).flatMap((area): MusicCategory[] => {
          const id = idOf(area?.id)
          const name = text(area?.name)
          return id && name ? [{ id, name }] : []
        })
      },

      /** 一个地区的新歌一次全给（58–100 首）。 */
      async newTracks(region, ctx) {
        const type = (region ? SONG_TYPE_BY_AREA[region] : undefined) ?? LATEST_SONG_TYPE
        const data = await call(ctx, qm('newsong.NewSongServer', 'get_new_song_info', { type }))
        return parseTracks(data?.songlist)
      },

      /** `get_new_album_info`：按 `start` 翻页（`sin` 没用）。 */
      async newAlbums(region, pageNumber, ctx): Promise<MusicPage<Album>> {
        const start = (Math.max(pageNumber, 1) - 1) * NEW_ALBUM_PAGE
        const area = Number(region) || DEFAULT_ALBUM_AREA
        const data = await call(ctx, qm('newalbum.NewAlbumServer', 'get_new_album_info', { area, start, sin: 0, num: NEW_ALBUM_PAGE }))
        const raw = list(data?.albums)
        const total = int(data?.total)
        const more = raw.length > 0 && (total !== undefined ? start + raw.length < total : raw.length === NEW_ALBUM_PAGE)
        return page(raw.flatMap((item) => newAlbum(item) ?? []), more, total)
      },

      /**
       * `GetSingerListIndex` 的 `tags`，不含「全部」（-100）；首字母的 id 是字母本身。组名是地区 / 性别 / 流派 / 首字母，
       * 查询时的键是 `area` / `gender` / `genre` / `initial`（App 的 `ArtistFilter`；用组名当键也认）。
       */
      async artistFilters(ctx): Promise<CategoryGroup[]> {
        const data = await call(ctx, artistListRequest({}, 0))
        return ARTIST_FILTERS.flatMap(({ name, tag }) => {
          const categories = list(data?.tags?.[tag]).flatMap((item): MusicCategory[] => {
            const id = int(item?.id)
            const label = text(item?.name)
            if (id === undefined || id === -100 || !label) return []
            return [{ id: tag === 'index' ? label : String(id), name: label }]
          })
          return categories.length ? [{ name, categories }] : []
        })
      },

      /** 一页 80，按 `sin` 翻（`cur_page` 没用）。 */
      async artists(filter, pageNumber, ctx): Promise<MusicPage<Artist>> {
        const sin = (Math.max(pageNumber, 1) - 1) * ARTIST_PAGE
        const data = await call(ctx, artistListRequest(filter, sin))
        const raw = list(data?.singerlist)
        const total = int(data?.total)
        return page(raw.flatMap((item) => indexArtist(item) ?? []), raw.length > 0 && total !== undefined && sin + raw.length < total, total)
      },
    },

    catalog: {
      /** `uniform_get_Dissinfo`：头和前 1000 首，其余一次再取。`total_song_num` 两次调用会差一，以拿到的歌为准。 */
      async playlist(id, ctx): Promise<TrackCollection<Playlist>> {
        if (!/^\d+$/.test(id)) throw badRequest(`歌单 id 无效：${id}`)
        const { session } = use(ctx)
        const first = checked(await call(ctx, dissRequest(id, 0, false, session.guid)))
        const header = dissPlaylist(first?.dirinfo, { musicID: session.credential?.musicID, euin: session.credential?.encryptedUin })
        if (!header) throw invalid('缺少歌单信息')
        const songs = list(first?.songlist)
        const total = int(first?.total_song_num) ?? songs.length
        if (songs.length > 0 && total > songs.length) {
          const step = Math.min(songs.length, SONG_BATCH)
          const begins: number[] = []
          for (let begin = songs.length; begin < total; begin += step) begins.push(begin)
          for (const result of await callAll(ctx, begins.map((begin) => dissRequest(id, begin, true, session.guid)))) {
            songs.push(...list(checked(unwrap(result))?.songlist))
          }
        }
        const items = parseTracks(songs)
        header.trackCount = items.length
        return { header, tracks: items, totalCount: items.length }
      },

      /** `GetAlbumDetail` + `GetAlbumSongList` 一次请求，1000 首以后的再一次；没有这张专辑是 104400。 */
      async album(id, ctx): Promise<AlbumDetail> {
        const key = albumKey(id)
        const [detail, firstSongs] = await callAll(ctx, [
          qm('music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', key),
          albumSongs(key, 0),
        ])
        const info = unwrap(detail)
        const first = unwrap(firstSongs)
        const songs = list(first?.songList)
        const total = int(first?.totalNum) ?? songs.length
        if (songs.length > 0 && total > songs.length) {
          const step = Math.min(songs.length, SONG_BATCH)
          const begins: number[] = []
          for (let begin = songs.length; begin < total; begin += step) begins.push(begin)
          for (const result of await callAll(ctx, begins.map((begin) => albumSongs(key, begin)))) songs.push(...list(unwrap(result)?.songList))
        }
        const parsed = albumDetail(info, songs, total)
        if (!parsed) throw invalid('缺少专辑信息')
        return parsed
      },

      /** `OtherAlbumList`：这张专辑歌手的其他专辑，最热的在前。 */
      async otherAlbums(album, ctx) {
        const data = await call(ctx, qm('music.musichallAlbum.OtherAlbumList', 'OtherAlbumList', { ...albumKey(album.id), num: OTHER_ALBUMS, order: 1 }))
        const artist = album.artists.length === 1 ? album.artists[0] : undefined
        return list(data?.albumList).flatMap((item) => listAlbum(item, artist) ?? []).filter((a) => a.id !== album.id)
      },

      /** `ToplistInfoServer.GetDetail`：一期一次给全；空 period 是最新一期。日榜 `yyyy-MM-dd`，周榜 `yyyy_w`。 */
      async toplist(id, period, ctx): Promise<TrackCollection<Toplist>> {
        const topID = Number(id)
        if (!Number.isInteger(topID)) throw badRequest(`榜单 id 无效：${id}`)
        const data = await call(ctx, toplistRequest(topID, period, 0, TOPLIST_BATCH))
        const header = toplist(data?.data)
        if (!header) throw invalid('缺少榜单信息')
        const songs = list(data?.songInfoList)
        const total = int(data?.data?.totalNum) ?? songs.length
        if (songs.length >= TOPLIST_BATCH && total > songs.length) {
          const rest = await call(ctx, toplistRequest(topID, header.period ?? period, songs.length, total - songs.length))
          songs.push(...list(rest?.songInfoList))
        }
        return { header, tracks: parseTracks(songs), totalCount: total }
      },

      async toplistPeriods(id, ctx) {
        const topID = Number(id)
        if (!Number.isInteger(topID)) throw badRequest(`榜单 id 无效：${id}`)
        const data = await call(ctx, toplistRequest(topID, undefined, 0, 0))
        return toplistPeriods(data?.data, DAILY_PERIODS)
      },

      /** 歌手页一次请求：详情（含百科、组合成员）、热歌、一页专辑、相似歌手、粉丝数。只有详情是必须的。 */
      async artist(id, ctx): Promise<ArtistDetail> {
        const [detailResult, songsResult, albumsResult, similarResult, fansResult] = await callAll(ctx, [
          qm('music.musichallSinger.SingerInfoInter', 'GetSingerDetail', { singer_mids: [id], ex_singer: 1, wiki_singer: 1, group_singer: 1, pic: 1, photos: 0 }),
          artistTracksRequest(id, 'popular', 0, ARTIST_PREVIEW),
          artistAlbumsRequest(id, 0, ARTIST_ALBUM_PAGE),
          qm('music.SimilarSingerSvr', 'GetSimilarSingerList', { singerMid: id, num: ARTIST_PREVIEW }),
          qm('Concern.ConcernSystemServer', 'cgi_qry_concern_num', { vec_userinfo: [{ userid: id, usertype: 1 }] }),
        ])
        const detail = list(unwrap(detailResult)?.singer_list)[0]
        const fans = fansResult.ok ? int(fansResult.data?.map_singer_num?.[id]?.user_fansnum) : undefined
        const artist = detailArtist(detail, fans)
        if (!artist) throw new SourceError('not_found', '歌手不存在')
        const wiki = artistWiki(detail?.wiki)
        if (wiki.biography && wiki.biography.length > (artist.summary?.length ?? 0)) artist.summary = wiki.biography
        const ref = { id: artist.id, name: artist.name }
        const songs = songsResult.ok ? songsResult.data : undefined
        const albums = albumsResult.ok ? albumsResult.data : undefined
        const banner = imageTemplate(detail?.pic?.big_black)
        const otherName = text(detail?.ex_info?.foreign_name)
        const facts = artistFacts(wiki.facts, detail?.ex_info?.birthday)
        const members = list(detail?.group_list).flatMap((item) => memberArtist(item) ?? [])
        const trackCount = int(songs?.totalNum)
        const albumCount = int(albums?.total)
        return {
          artist,
          ...(banner ? { banner } : {}),
          ...(otherName ? { otherName } : {}),
          ...(facts.length ? { facts } : {}),
          ...(members.length ? { members } : {}),
          topTracks: parseTracks(songs?.songList),
          albums: list(albums?.albumList).flatMap((item) => listAlbum(item, ref) ?? []),
          similar: similarResult.ok ? list(similarResult.data?.singerlist).flatMap((item) => similarArtist(item) ?? []) : [],
          ...(trackCount !== undefined ? { trackCount } : {}),
          ...(albumCount !== undefined ? { albumCount } : {}),
        }
      },

      /** `GetSingerSongList`：`begin` + `num`（≤ 100）。 */
      async artistTracks(id, order, pageNumber, ctx): Promise<MusicPage<Track>> {
        const begin = (Math.max(pageNumber, 1) - 1) * ARTIST_TRACK_PAGE
        const data = await call(ctx, artistTracksRequest(id, order, begin, ARTIST_TRACK_PAGE))
        const raw = list(data?.songList)
        const total = int(data?.totalNum)
        const more = raw.length > 0 && (total !== undefined ? begin + raw.length < total : raw.length === ARTIST_TRACK_PAGE)
        return page(parseTracks(raw), more, total)
      },

      /** `GetAlbumList`，最新的在前：`begin` + `num`（≤ 80）。 */
      async artistAlbums(id, pageNumber, ctx): Promise<MusicPage<Album>> {
        const begin = (Math.max(pageNumber, 1) - 1) * ARTIST_ALBUM_PAGE
        const data = await call(ctx, artistAlbumsRequest(id, begin, ARTIST_ALBUM_PAGE))
        const raw = list(data?.albumList)
        const total = int(data?.total)
        const singer = text(raw[0]?.singerName)
        const ref = singer ? { id, name: singer } : undefined
        const more = raw.length > 0 && (total !== undefined ? begin + raw.length < total : raw.length === ARTIST_ALBUM_PAGE)
        return page(raw.flatMap((item) => listAlbum(item, ref) ?? []), more, total)
      },

      /** `CgiGetTrackInfo` 100 首一组，一次网关请求：有 `songID` 的按它，否则按 mid。按输入顺序返回，找不到的去掉。 */
      async tracks(input, ctx) {
        if (input.length === 0) return []
        const byID = input.flatMap((t) => songID(t) ?? [])
        const byMID = input.filter((t) => songID(t) === undefined).map((t) => t.id)
        const requests = [
          ...chunks(byID, TRACK_INFO_BATCH).map((slice) => qm('music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo', { ids: slice, types: slice.map(() => 0) })),
          ...chunks(byMID, TRACK_INFO_BATCH).map((slice) => qm('music.trackInfo.UniformRuleCtrl', 'CgiGetTrackInfo', { mids: slice, types: slice.map(() => 0) })),
        ]
        const fresh = (await callAll(ctx, requests)).flatMap((result) => parseTracks(unwrap(result)?.tracks))
        const freshByID = new Map<number, Track>()
        const freshByMID = new Map<string, Track>()
        for (const t of fresh) {
          const id = songID(t)
          if (id && !freshByID.has(id)) freshByID.set(id, t)
          if (!freshByMID.has(t.id)) freshByMID.set(t.id, t)
        }
        return input.flatMap((t) => {
          const id = songID(t)
          return (id ? freshByID.get(id) : undefined) ?? freshByMID.get(t.id) ?? []
        })
      },

      /** `TrackRelationServer.GetSimilarSongs`：20 首，登录后个性化。 */
      async similarTracks(t, ctx) {
        const id = await songIDOf(ctx, t)
        const data = await call(ctx, qm('music.recommend.TrackRelationServer', 'GetSimilarSongs', { songid: id, songtype: songType(t) }))
        return list(data?.vecSong).flatMap((item) => track(item?.track) ?? [])
      },

      /** `get_song_detail_yqq` 的 `info` 各块和 `GetSongLabels`，一次请求；标签失败就不要标签。 */
      async trackDetail(t, ctx): Promise<TrackDetail> {
        const id = await songIDOf(ctx, t)
        const [detailResult, labelsResult] = await callAll(ctx, [
          qm('music.pf_song_detail_svr', 'get_song_detail_yqq', { song_id: id, song_type: songType(t) }),
          qm('music.recommend.TrackRelationServer', 'GetSongLabels', { songid: id }),
        ])
        const data = unwrap(detailResult)
        const { facts, summary } = songFacts(data)
        const labels = labelsResult.ok ? songLabels(labelsResult.data?.labels) : undefined
        return {
          track: track(data?.track_info) ?? t,
          facts,
          ...(summary ? { summary } : {}),
          ...(labels ? { labels: labels.labels, awards: labels.awards } : {}),
        }
      },
    },

    search: {
      kinds: ['tracks', 'artists', 'albums', 'playlists', 'lyrics'],
      async hotKeywords(ctx) {
        return hotKeywords(await call(ctx, qm('music.musicsearch.HotkeyService', 'GetHotkeyForQQMusicMobile', {
          searchid: searchID(), remoteplace: 'txt.yqq.top', from: 'yqqweb',
        })))
      },
      async suggestions(input, ctx) {
        const query = input.trim()
        if (!query) return []
        return suggestions(await call(ctx, qm('music.smartboxCgi.SmartBoxCgi', 'GetSmartBoxResult', {
          query, search_id: searchID(), num_per_page: 10, page_idx: 1,
        })))
      },
      /**
       * 登录后歌曲用 App 的 `do_search_v2`，其他用网页的 `DoSearchForQQMusicDesktop`。匿名搜索那里已被拒（2001 / 空），
       * 所以不登录时歌曲和歌词走老的 `client_search_cp`，其他种类要登录。
       */
      async search(keyword, kind, pageNumber, ctx): Promise<MusicSearchResults> {
        const query = keyword.trim()
        const p = Math.max(pageNumber, 1)
        if (!use(ctx).session.isLoggedIn) {
          if (kind === 'tracks') return { tracks: await legacySearch(ctx, query, 0, p) }
          if (kind === 'lyrics') return { lyrics: await legacySearch(ctx, query, 7, p) }
          throw new SourceError('login_required', '登录QQ音乐后才能搜索歌手、专辑和歌单')
        }
        if (kind === 'tracks') {
          // 游标是这一页之前的歌数，任何一页都能直接要。
          const param: Record<string, unknown> = {
            searchid: searchID(), search_type: 100, query, page_num: TRACK_SEARCH_PAGE, page_id: p, highlight: true, grp: true,
          }
          if (p > 1) param.page_start = { song: (p - 1) * TRACK_SEARCH_PAGE }
          try {
            return { tracks: v2Tracks(await call(ctx, qm('music.adaptor.SearchAdaptor', 'do_search_v2', param))) }
          } catch (error) {
            if (!(error instanceof QQMusicAPIError && error.apiCode === SEARCH_REFUSED)) throw error
            return { tracks: await legacySearch(ctx, query, 0, p) }
          }
        }
        const data = await call(ctx, qm('music.search.SearchCgiService', 'DoSearchForQQMusicDesktop', {
          query, search_type: SEARCH_TYPE[kind], page_num: p, num_per_page: SEARCH_PAGE, searchid: searchID(), remoteplace: 'txt.yqq.center',
        }))
        const body = data?.body ?? {}
        const next = int(data?.meta?.nextpage) ?? -1
        const total = int(data?.meta?.sum)
        const paged = <Item>(items: Item[]) => page(items, next > 0 && items.length > 0, total)
        switch (kind) {
          case 'lyrics':
            return {
              lyrics: paged(list(body.song?.list).flatMap((item) => {
                const parsed = track(item)
                if (!parsed) return []
                const match = lyricMatch(item)
                if (match) parsed.context = { ...parsed.context, [TrackKey.lyricMatch]: match }
                return [parsed]
              })),
            }
          case 'artists': return { artists: paged(list(body.singer?.list).flatMap((item) => searchArtist(item) ?? [])) }
          case 'albums': return { albums: paged(list(body.album?.list).flatMap((item) => searchAlbum(item) ?? [])) }
          case 'playlists': return { playlists: paged(list(body.songlist?.list).flatMap((item) => searchPlaylist(item) ?? [])) }
          default: return { tracks: paged(parseTracks(body.song?.list)) }
        }
      },
    },

    stream: {
      qualities: QUALITIES,
      /** 账号会员能播的最高音质（上次读资料时的）；每首歌以服务器给不给地址为准，给不了就往下降。 */
      async maximumQuality(ctx) {
        const { session } = use(ctx)
        if (!session.isLoggedIn) return 'standard'
        if (!session.profile) {
          try {
            await session.refreshProfile(ctx.signal)
          } catch (error) {
            if (ctx.signal.aborted) throw error
          }
        }
        return session.maximumQuality
      },
      /**
       * 一次请求要每首歌从请求的音质往下所有可能的文件，拿到地址（`purl` 非空）的最高一个胜出；一个都没给的，有试听就给试听
       * 片段（`RS02`）。用 `vkey.GetVkeyServer.CgiGetVkey`（每个通道都答，地址约 22 小时有效）。CDN 地址不用特别的头。
       */
      async streams(input, quality, ctx): Promise<StreamResult[]> {
        if (input.length === 0) return []
        const results: (StreamResult | undefined)[] = input.map(() => undefined)
        if (quality !== 'preview') {
          const wanted = input.map((t) => candidates(t, quality))
          const granted = await grant(ctx, input.flatMap((t, i) => wanted[i].map((q) => ({ track: t, name: filename(q, t) }))))
          input.forEach((t, i) => {
            for (const candidate of wanted[i]) {
              const file = granted.get(fileKey(t.id, filename(candidate, t)))
              if (file) {
                results[i] = { stream: { trackID: t.id, url: file.url, quality: candidate, expiresAt: new Date(file.expiresAt).toISOString() } }
                break
              }
            }
          })
        }
        const previews = input.flatMap((t, i) => (results[i] === undefined && hasPreview(t) ? [i] : []))
        if (previews.length) {
          const granted = await grant(ctx, previews.map((i) => ({ track: input[i], name: previewFilename(input[i]) })))
          for (const i of previews) {
            const t = input[i]
            const file = granted.get(fileKey(t.id, previewFilename(t)))
            if (!file) continue
            const range = trialRange(t)
            results[i] = {
              stream: {
                trackID: t.id, url: file.url, quality: 'preview', expiresAt: new Date(file.expiresAt).toISOString(),
                ...(range ? { previewRange: range } : {}),
              },
            }
          }
        }
        return input.map((t, i) => results[i] ?? unavailable(ctx, t))
      },
    },

    lyrics: {
      /** `PlayLyricInfo.GetPlayLyricInfo`，不需登录：先要逐字的 QRC（含翻译、罗马音，全加密），没有 QRC 的再要 Base64 的 LRC。 */
      async lyrics(t, ctx): Promise<LyricsResponse> {
        const param = (qrc: boolean): Record<string, unknown> => {
          const flag = qrc ? 1 : 0
          const id = songID(t)
          return {
            qrc: flag, crypt: flag, trans: 1, roma: 1, type: 0, lrc_t: 0, qrc_t: 0, trans_t: 0, roma_t: 0,
            ...(id ? { songId: id } : { songMid: t.id }),
          }
        }
        const encrypted = lyricsFrom(await call(ctx, qm('music.musichallSong.PlayLyricInfo', 'GetPlayLyricInfo', param(true))))
        if (encrypted) return encrypted
        return lyricsFrom(await call(ctx, qm('music.musichallSong.PlayLyricInfo', 'GetPlayLyricInfo', param(false)))) ?? { lrc: '' }
      },
    },

    recommend: {
      /** 每日30首：App 首页信息流（type 500）的卡片指向一个每天重建的个人歌单，歌来自这个歌单；头是卡片的标题、封面、推荐理由。 */
      async daily(ctx): Promise<TrackCollection<Playlist>> {
        use(ctx).session.requireLogin()
        const feed = await call(ctx, qm('music.recommend.RecommendFeed', 'get_recommend_feed', { direction: 0, page: 1, s_num: 0, v_cache: [] }), CLIENT_COMM)
        const card = dailyCard(feed)
        const tid = idOf(card?.id)
        if (!card || !tid) throw new SourceError('not_found', '首页没有每日30首')
        const diss = await loadDiss(ctx, tid)
        const header: Playlist = libraryDissPlaylist(diss.dirinfo, false) ?? { id: tid, title: '', context: { [PlaylistKey.tid]: tid } }
        header.title = text(card.title) ?? header.title
        header.artwork = imageTemplate(card.cover) ?? header.artwork
        const reason = text(card.miscellany?.rcmd_reason)
        if (reason) header.summary = reason
        header.trackCount = diss.total ?? diss.tracks.length
        return { header, tracks: diss.tracks, totalCount: header.trackCount }
      },
      /** 私人雷达 `TrackRelationServer.GetRadarSong`：一页 10 首，`Page` 从 1 起。 */
      async radar(pageNumber, ctx): Promise<MusicPage<Track>> {
        const data = await call(ctx, qm('music.recommend.TrackRelationServer', 'GetRadarSong', {
          Page: Math.max(pageNumber, 1), ReqType: 0, FavSongs: [], EntranceSongs: [],
        }))
        const items = list(data?.VecSongs).flatMap((item) => track(item?.Track) ?? [])
        return { items, hasMore: (bool(data?.HasMore) ?? false) && items.length > 0 }
      },
    },

    radio: {
      /** `pf.radiosvr.GetRadiolist`：各组（热门、心情、曲风…）和电台。 */
      async radios(ctx): Promise<CategoryGroup[]> {
        return (await radioGroups(ctx)).map((group) => ({ name: group.title, categories: group.radios.map((r) => ({ id: r.id, name: r.title })) }))
      },
      /** 第一组（热门）；登录后猜你喜欢放第一个，没登录就不要它（它拒绝匿名调用）。 */
      async featured(ctx): Promise<Radio[]> {
        const radios = [...((await radioGroups(ctx))[0]?.radios ?? [])]
        const index = radios.findIndex((r) => r.id === PERSONAL_RADIO)
        const personal = index >= 0 ? radios.splice(index, 1)[0] : undefined
        if (use(ctx).session.isLoggedIn) radios.unshift(personal ?? { id: PERSONAL_RADIO, title: '猜你喜欢' })
        return radios
      },
      /** 登录后猜你喜欢走 `MbTrackRadioSvr.get_radio_track`，其他电台走 `GetRadiosonglist`。偶尔一批是空的，再要一次。 */
      async next(station, ctx) {
        const state = use(ctx)
        let items: Track[] = []
        for (let attempt = 0; attempt < 2 && items.length === 0; attempt++) {
          const first = !state.startedRadios.has(station.id)
          state.startedRadios.add(station.id)
          const param = { id: Number(station.id) || 0, firstplay: first ? 1 : 0, num: RADIO_BATCH }
          // 网页电台播放器的 comm 只带这两个。
          const comm = { ct: 24, cv: 0 }
          if (station.id === PERSONAL_RADIO && state.session.isLoggedIn) {
            items = parseTracks((await call(ctx, qm('music.radioProxy.MbTrackRadioSvr', 'get_radio_track', param), comm))?.tracks)
          } else {
            items = parseTracks((await call(ctx, qm('pf.radiosvr', 'GetRadiosonglist', param), comm))?.track_list)
          }
        }
        // 完全不能播的去掉，和网页播放器一样。
        return items.filter((t) => !t.access.isUnavailable)
      },
    },

    library: {
      /** 「我喜欢」和它的歌数，收藏的专辑、歌单的总数（各要 1 条），一次请求。数不出来的是 undefined。 */
      async overview(ctx): Promise<LibraryOverview> {
        const credential = use(ctx).session.requireLogin()
        const euin = await encryptedUin(ctx)
        const [own, albums, playlists] = await callAll(ctx, [
          qm('music.musicasset.PlaylistBaseRead', 'GetPlaylistByUin', { uin: credential.musicID, bWithoutStatus: false }),
          qm('music.musicasset.AlbumFavRead', 'CgiGetAlbumFavInfo', { euin, offset: 0, size: 1 }),
          qm('music.musicasset.PlaylistFavRead', 'CgiGetPlaylistFavInfo', { uin: euin, offset: 0, size: 1 }),
        ])
        const mine = list(unwrap(own)?.v_playlist).flatMap((item) => ownPlaylist(item) ?? [])
        const liked = mine.find(isLiked)
        const total = (result: typeof albums) => (result.ok && (int(result.data?.code) ?? 0) === 0 ? int(result.data?.total) : undefined)
        const albumCount = total(albums)
        const saved = total(playlists)
        // 歌单数是收藏的加自己建的。
        const playlistCount = saved === undefined ? undefined : saved + mine.filter(isCreated).length
        return {
          ...(liked ? { likedTracks: liked } : {}),
          ...(albumCount !== undefined ? { albumCount } : {}),
          ...(playlistCount !== undefined ? { playlistCount } : {}),
        }
      },
      /** 「我喜欢」：`GetPlaylistByUin`（`dirId` 201）的 tid，再读整个歌单，最新的在前。 */
      async likedTracks(ctx): Promise<TrackCollection<Playlist>> {
        const liked = (await ownPlaylists(ctx)).find(isLiked)
        if (!liked) throw new SourceError('not_found', '没有“我喜欢”歌单')
        const diss = await loadDiss(ctx, liked.id)
        const euin = text(diss.dirinfo?.encrypt_uin)
        if (euin) rememberEuin(ctx, euin)
        const header = { ...liked, trackCount: diss.total ?? liked.trackCount }
        return { header, tracks: diss.tracks, ...(header.trackCount !== undefined ? { totalCount: header.trackCount } : {}) }
      },
      async createdPlaylists(ctx) {
        return (await ownPlaylists(ctx)).filter(isCreated)
      },
      /** `PlaylistFavRead.CgiGetPlaylistFavInfo`，按 euin。 */
      async favoritePlaylists(pageNumber, ctx) {
        const euin = await encryptedUin(ctx)
        try {
          const data = await call(ctx, qm('music.musicasset.PlaylistFavRead', 'CgiGetPlaylistFavInfo', { uin: euin, offset: offset(pageNumber), size: LIBRARY_PAGE }))
          return libraryPage(data, 'v_list', favoritePlaylist)
        } catch (error) {
          // 偏移到了末尾以后这里是错误（专辑回空页）。
          if (error instanceof QQMusicAPIError && error.apiCode === 80053) return { items: [], hasMore: false }
          throw error
        }
      },
      /** `AlbumFavRead.CgiGetAlbumFavInfo`，按 euin。 */
      async favoriteAlbums(pageNumber, ctx) {
        const euin = await encryptedUin(ctx)
        const data = await call(ctx, qm('music.musicasset.AlbumFavRead', 'CgiGetAlbumFavInfo', { euin, offset: offset(pageNumber), size: LIBRARY_PAGE }))
        return libraryPage(data, 'v_list', favoriteAlbum)
      },
      /** `RelationList.GetFollowSingerList`：`HostUin` 空就是登录的账号。 */
      async followedArtists(pageNumber, ctx) {
        use(ctx).session.requireLogin()
        const data = await call(ctx, qm('music.concern.RelationList', 'GetFollowSingerList', { From: offset(pageNumber), Size: LIBRARY_PAGE, HostUin: '' }))
        const items = list(data?.List).flatMap((item) => followedArtist(item) ?? [])
        return page(items, bool(data?.HasMore) ?? false, int(data?.Total))
      },
      /** `SongFavRead.IsSongFanByMid`，按批；没答的算没红心。 */
      async likedStates(input, ctx) {
        use(ctx).session.requireLogin()
        const mids = [...new Set(input.map((t) => t.id))]
        const states: Record<string, boolean> = {}
        for (const batch of chunks(mids, LIKED_BATCH)) {
          const data = await call(ctx, qm('music.musicasset.SongFavRead', 'IsSongFanByMid', { v_songMid: batch }))
          for (const mid of batch) states[mid] = bool(data?.m_fan?.[mid]) ?? false
        }
        return states
      },
      /** 红心是往目录 201 加 / 删歌（`PlaylistDetailWrite.AddSonglist` / `DelSonglist`），歌按数字 id + 类型。只能走签名通道。 */
      async setLiked(liked, input, ctx) {
        const { session } = use(ctx)
        session.requireLogin()
        const songs = input.flatMap((t) => {
          const id = songID(t)
          return id ? [{ songType: songType(t), songId: id }] : []
        })
        if (songs.length === 0) throw badRequest('歌曲缺少数字 id')
        try {
          checkWrite(await call(ctx, qm('music.musicasset.PlaylistDetailWrite', liked ? 'AddSonglist' : 'DelSonglist', { dirId: LIKED_DIR_ID, v_songInfo: songs })))
        } catch (error) {
          // 明文通道拒绝加歌（500026）：说明是退到明文的缘故。
          const reason = session.plainFallbackReason
          if (error instanceof QQMusicAPIError && reason) {
            ctx.log.warn('qqmusic: write refused on the plain channel', { error: error.message, fallbackReason: reason })
          }
          throw error
        }
      },
    },

    listen: {
      /** 网页播放器的听歌上报（PLAYER.md §5）：一个图片 GET。尽力而为，失败不管。 */
      async report(t, playedSeconds, startedAt, ctx) {
        const { session } = use(ctx)
        const url = listenURL(t, playedSeconds, startedAt, session.credential?.musicID, session.guid)
        if (!url) return
        try {
          await (await session.fetch(url, {}, ctx.signal)).arrayBuffer()
        } catch {
          // 上报失败不影响播放。
        }
      },
    },

    comments: {
      /** 按 `PageNum` 和上一页最后一条的 `SeqNo` 翻页（SONG.md §5）；最热的第一页以置顶评论开头。回复按时间，一页至多 20。 */
      async comments(request, ctx): Promise<MusicCommentPage> {
        const position = parseCommentCursor(request.cursor)
        if (request.replyTo) {
          const data = await call(ctx, qm(COMMENT_MODULE, 'GetReplyCommentList', {
            RootCmId: request.replyTo.id, LastCommentSeqNo: position.seqNo, PageSize: REPLY_PAGE, LastRankScore: position.rankScore,
            RankType: 0, PicEnable: 1, PageNum: position.page,
          }))
          return commentPage(data, position, request.replyTo.id)
        }
        const [type, id] = await biz(ctx, request.target)
        const base = { BizType: type, BizId: id, LastCommentSeqNo: position.seqNo, PageSize: COMMENT_PAGE, PageNum: position.page, PicEnable: 1 }
        const data = request.order === 'latest'
          ? await call(ctx, qm(COMMENT_MODULE, 'GetNewCommentList', { ...base, FromCommentId: '', WithHot: 0, LastTotal: 0, LastTotalVer: '0' }))
          : await call(ctx, qm(COMMENT_MODULE, 'GetHotCommentList', { ...base, HotType: 1, WithAirborne: 0 }))
        return commentPage(data, position)
      },
    },
  }

  async function radioGroups(ctx: Ctx): Promise<{ title: string; radios: Radio[] }[]> {
    // `ct` 在两处都是字符串，和网页一样。
    const data = await call(ctx, qm('pf.radiosvr', 'GetRadiolist', { ct: '24' }), { ct: '24' })
    return list(data?.radio_list).flatMap((group) => {
      const title = text(group?.title)
      const radios = list(group?.list).flatMap((item) => radio(item) ?? [])
      return title && radios.length ? [{ title, radios }] : []
    })
  }
}

/** 歌手库的请求；筛选的键见 `artistFilters`。 */
export function artistListRequest(filter: Record<string, string>, sin: number): QMRequest {
  const value = (key: string, name: string) => filter[key] ?? filter[name]
  const pick = (key: string, name: string) => {
    const n = Number(value(key, name))
    return value(key, name) !== undefined && Number.isInteger(n) ? n : -100
  }
  return qm('music.musichallSinger.SingerList', 'GetSingerListIndex', {
    area: pick('area', '地区'),
    sex: filter.sex !== undefined ? pick('sex', '性别') : pick('gender', '性别'),
    genre: pick('genre', '流派'),
    index: initialIndex(filter.initial ?? filter.index ?? filter['首字母']),
    sin,
    cur_page: Math.floor(sin / ARTIST_PAGE) + 1,
  })
}
