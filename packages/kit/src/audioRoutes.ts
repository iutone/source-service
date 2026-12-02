// 音频源的 manifest 与路由（docs/remote-source/AUDIO.md §2）。账号 / 登录 / 资源路由由 server.ts 与视频源共用。

import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  AUDIO_QUALITIES,
  type AccountManifest,
  type AudioEpisode,
  type AudioQuality,
  type AudioSourceManifest,
  type AudiobookFeatures,
  type AudiobookSearchKind,
  type Brand,
  type EpisodeOrder,
  type EpisodeStreamQuality,
  type EpisodeStreamRequest,
  type LikeRequest,
  type LikedStatesRequest,
  type ListenProgressRequest,
  type ListenRecord,
  type ListenRequest,
  type MusicCommentsRequest,
  type MusicFeatures,
  type MusicSearchKind,
  type Radio,
  type SourceVisibility,
  type StreamRequest,
  type SubscribeRequest,
  type Track,
  type Album,
} from '@iyt-source/protocol'
import { badRequest, SourceError } from './errors.ts'
import type { AudioSourcePlugin, AudiobookSourcePlugin, MusicSourcePlugin } from './audioPlugin.ts'
import type { Ctx } from './plugin.ts'

export function audioSourceManifest(
  id: string, plugin: AudioSourcePlugin, visibility: SourceVisibility, brand: Brand, account: AccountManifest, _ctx: Ctx,
): AudioSourceManifest {
  return {
    id,
    name: plugin.info.name,
    kind: plugin.kind,
    visibility,
    brand,
    status: plugin.info.status?.() ?? { state: 'ready' },
    account,
    features: plugin.kind === 'music' ? musicFeatures(plugin) : audiobookFeatures(plugin),
  }
}

function musicFeatures(plugin: MusicSourcePlugin): MusicFeatures {
  const discover = plugin.discover
  return {
    kind: 'music',
    discover: discover
      ? {
          toplists: Boolean(discover.toplists),
          categories: Boolean(discover.playlistCategories && discover.playlists),
          newReleases: Boolean(discover.newTracks || discover.newAlbums),
          artists: Boolean(discover.artists),
        }
      : null,
    search: plugin.search ? { suggestions: Boolean(plugin.search.suggestions), kinds: plugin.search.kinds } : null,
    lyrics: Boolean(plugin.lyrics),
    recommend: Boolean(plugin.recommend),
    radio: Boolean(plugin.radio),
    library: plugin.library ? { write: Boolean(plugin.library.setLiked) } : null,
    listen: Boolean(plugin.listen),
    comments: Boolean(plugin.comments),
    qualities: plugin.stream.qualities,
  }
}

function audiobookFeatures(plugin: AudiobookSourcePlugin): AudiobookFeatures {
  const discover = plugin.discover
  const library = plugin.library
  return {
    kind: 'audiobook',
    discover: discover ? { recommendations: Boolean(discover.recommendations), rankings: Boolean(discover.rankings) } : null,
    search: plugin.search ? { suggestions: Boolean(plugin.search.suggestions), kinds: plugin.search.kinds } : null,
    library: library ? { history: Boolean(library.history), subscriptions: Boolean(library.subscriptions) } : null,
    progress: Boolean(plugin.progress),
  }
}

type Entry = { id: string; plugin: AudioSourcePlugin; store: Ctx['store']; log: Ctx['log'] }

export interface AudioRouteHelpers {
  source(request: FastifyRequest): Entry
  context(request: FastifyRequest, entry: Entry): Ctx
}

const MUSIC_SEARCH_KINDS: MusicSearchKind[] = ['tracks', 'artists', 'albums', 'playlists', 'lyrics']
const AUDIOBOOK_SEARCH_KINDS: AudiobookSearchKind[] = ['programs', 'episodes', 'anchors']
const EPISODE_QUALITIES: EpisodeStreamQuality[] = ['low', 'standard', 'high']

export function registerAudioRoutes(app: FastifyInstance, A: string, helpers: AudioRouteHelpers): void {
  const query = (request: FastifyRequest) => request.query as Record<string, string | undefined>
  const body = <T>(request: FastifyRequest) => (request.body ?? {}) as T
  const required = (value: string | undefined, name: string): string => {
    if (value === undefined || value === '') throw badRequest(`缺少参数 ${name}`)
    return value
  }
  const page = (request: FastifyRequest) => Math.max(1, Number(query(request).page ?? 1) || 1)
  const need = <T>(module: T | undefined, what: string): T => {
    if (!module) throw new SourceError('not_found', `这个源不提供${what}`)
    return module
  }
  const tracksOf = (value: unknown): Track[] => {
    if (!Array.isArray(value)) throw badRequest('缺少 tracks')
    return value as Track[]
  }

  /** 音乐源：返回插件和 ctx；不是音乐源回 404。 */
  function music(request: FastifyRequest): { plugin: MusicSourcePlugin; ctx: Ctx } {
    const entry = helpers.source(request)
    if (entry.plugin.kind !== 'music') throw new SourceError('not_found', '这不是音乐源')
    return { plugin: entry.plugin, ctx: helpers.context(request, entry) }
  }
  function audiobook(request: FastifyRequest): { plugin: AudiobookSourcePlugin; ctx: Ctx } {
    const entry = helpers.source(request)
    if (entry.plugin.kind !== 'audiobook') throw new SourceError('not_found', '这不是有声书源')
    return { plugin: entry.plugin, ctx: helpers.context(request, entry) }
  }

  // MARK: 音乐 · 发现

  app.get(`${A}/music/discover/home`, async (request) => {
    const { plugin, ctx } = music(request)
    return need(plugin.discover, '发现页').home(ctx)
  })
  app.get(`${A}/music/discover/toplists`, async (request) => {
    const { plugin, ctx } = music(request)
    const discover = need(plugin.discover, '发现页')
    return need(discover.toplists?.bind(discover), '排行榜')(ctx)
  })
  app.get(`${A}/music/discover/categories`, async (request) => {
    const { plugin, ctx } = music(request)
    const discover = need(plugin.discover, '发现页')
    return need(discover.playlistCategories?.bind(discover), '歌单分类')(ctx)
  })
  app.get(`${A}/music/discover/playlists`, async (request) => {
    const { plugin, ctx } = music(request)
    const discover = need(plugin.discover, '发现页')
    return need(discover.playlists?.bind(discover), '歌单广场')(query(request).category, page(request), ctx)
  })
  app.get(`${A}/music/discover/regions`, async (request) => {
    const { plugin, ctx } = music(request)
    const discover = need(plugin.discover, '发现页')
    return discover.newReleaseRegions ? discover.newReleaseRegions(ctx) : []
  })
  app.get(`${A}/music/discover/new-tracks`, async (request) => {
    const { plugin, ctx } = music(request)
    const discover = need(plugin.discover, '发现页')
    return need(discover.newTracks?.bind(discover), '新歌')(query(request).region, ctx)
  })
  app.get(`${A}/music/discover/new-albums`, async (request) => {
    const { plugin, ctx } = music(request)
    const discover = need(plugin.discover, '发现页')
    return need(discover.newAlbums?.bind(discover), '新碟')(query(request).region, page(request), ctx)
  })
  app.get(`${A}/music/discover/artist-filters`, async (request) => {
    const { plugin, ctx } = music(request)
    const discover = need(plugin.discover, '发现页')
    return discover.artistFilters ? discover.artistFilters(ctx) : []
  })
  app.get(`${A}/music/discover/artists`, async (request) => {
    const { plugin, ctx } = music(request)
    const discover = need(plugin.discover, '发现页')
    const { page: _page, ...filter } = query(request)
    const clean = Object.fromEntries(Object.entries(filter).filter((pair): pair is [string, string] => Boolean(pair[1])))
    return need(discover.artists?.bind(discover), '歌手')(clean, page(request), ctx)
  })

  // MARK: 音乐 · 曲库

  app.get(`${A}/music/playlist`, async (request) => {
    const { plugin, ctx } = music(request)
    return plugin.catalog.playlist(required(query(request).id, 'id'), ctx)
  })
  app.get(`${A}/music/album`, async (request) => {
    const { plugin, ctx } = music(request)
    return plugin.catalog.album(required(query(request).id, 'id'), ctx)
  })
  app.post(`${A}/music/album/others`, async (request) => {
    const { plugin, ctx } = music(request)
    const album = body<{ album?: Album }>(request).album
    if (!album) throw badRequest('缺少 album')
    return plugin.catalog.otherAlbums ? plugin.catalog.otherAlbums(album, ctx) : []
  })
  app.get(`${A}/music/toplist`, async (request) => {
    const { plugin, ctx } = music(request)
    const q = query(request)
    return plugin.catalog.toplist(required(q.id, 'id'), q.period, ctx)
  })
  app.get(`${A}/music/toplist/periods`, async (request) => {
    const { plugin, ctx } = music(request)
    return plugin.catalog.toplistPeriods ? plugin.catalog.toplistPeriods(required(query(request).id, 'id'), ctx) : []
  })
  app.get(`${A}/music/artist`, async (request) => {
    const { plugin, ctx } = music(request)
    return plugin.catalog.artist(required(query(request).id, 'id'), ctx)
  })
  app.get(`${A}/music/artist/tracks`, async (request) => {
    const { plugin, ctx } = music(request)
    const q = query(request)
    const catalog = plugin.catalog
    return need(catalog.artistTracks?.bind(catalog), '歌手的歌')(required(q.id, 'id'), q.order === 'latest' ? 'latest' : 'popular', page(request), ctx)
  })
  app.get(`${A}/music/artist/albums`, async (request) => {
    const { plugin, ctx } = music(request)
    const catalog = plugin.catalog
    return need(catalog.artistAlbums?.bind(catalog), '歌手的专辑')(required(query(request).id, 'id'), page(request), ctx)
  })
  app.post(`${A}/music/tracks`, async (request) => {
    const { plugin, ctx } = music(request)
    const tracks = tracksOf(body<{ tracks?: Track[] }>(request).tracks)
    return plugin.catalog.tracks ? plugin.catalog.tracks(tracks, ctx) : tracks
  })
  app.post(`${A}/music/track/similar`, async (request) => {
    const { plugin, ctx } = music(request)
    const track = body<{ track?: Track }>(request).track
    if (!track) throw badRequest('缺少 track')
    return plugin.catalog.similarTracks ? plugin.catalog.similarTracks(track, ctx) : []
  })
  app.post(`${A}/music/track/detail`, async (request) => {
    const { plugin, ctx } = music(request)
    const track = body<{ track?: Track }>(request).track
    if (!track) throw badRequest('缺少 track')
    return plugin.catalog.trackDetail ? plugin.catalog.trackDetail(track, ctx) : { track }
  })

  // MARK: 音乐 · 搜索

  app.get(`${A}/music/search/hot`, async (request) => {
    const { plugin, ctx } = music(request)
    const search = need(plugin.search, '搜索')
    return search.hotKeywords ? search.hotKeywords(ctx) : []
  })
  app.get(`${A}/music/search/suggestions`, async (request, reply) => {
    const { plugin, ctx } = music(request)
    const search = need(plugin.search, '搜索')
    reply.header('cache-control', 'max-age=300')
    const text = query(request).q ?? ''
    return search.suggestions && text.trim() ? search.suggestions(text, ctx) : []
  })
  app.get(`${A}/music/search`, async (request) => {
    const { plugin, ctx } = music(request)
    const search = need(plugin.search, '搜索')
    const q = query(request)
    const kind = (q.kind ?? 'tracks') as MusicSearchKind
    if (!MUSIC_SEARCH_KINDS.includes(kind) || !search.kinds.includes(kind)) throw badRequest(`不支持的搜索类型：${kind}`)
    return search.search(required(q.q, 'q'), kind, page(request), ctx)
  })

  // MARK: 音乐 · 播放

  app.get(`${A}/music/stream/maximum`, async (request) => {
    const { plugin, ctx } = music(request)
    const qualities = plugin.stream.qualities
    return { quality: plugin.stream.maximumQuality ? await plugin.stream.maximumQuality(ctx) : qualities[qualities.length - 1] }
  })
  app.post(`${A}/music/stream`, async (request, reply) => {
    const { plugin, ctx } = music(request)
    const input = body<Partial<StreamRequest>>(request)
    const tracks = tracksOf(input.tracks)
    const quality = (input.quality ?? 'high') as AudioQuality
    if (!AUDIO_QUALITIES.includes(quality)) throw badRequest(`未知音质：${quality}`)
    reply.header('cache-control', 'no-store')
    const results = await plugin.stream.streams(tracks, quality, ctx)
    if (results.length !== tracks.length) throw new SourceError('internal', '取流结果与请求的歌数目不符')
    return { results }
  })
  app.post(`${A}/music/lyrics`, async (request) => {
    const { plugin, ctx } = music(request)
    const track = body<{ track?: Track }>(request).track
    if (!track) throw badRequest('缺少 track')
    return need(plugin.lyrics, '歌词').lyrics(track, ctx)
  })
  app.post(`${A}/music/listen`, async (request, reply) => {
    const { plugin, ctx } = music(request)
    const input = body<Partial<ListenRequest>>(request)
    if (!input.track) throw badRequest('缺少 track')
    if (plugin.listen) await plugin.listen.report(input.track, Number(input.playedSeconds ?? 0), new Date(input.startedAt ?? Date.now()), ctx)
    reply.code(204)
  })

  // MARK: 音乐 · 个人

  app.get(`${A}/music/recommend/daily`, async (request) => {
    const { plugin, ctx } = music(request)
    return need(plugin.recommend, '每日推荐').daily(ctx)
  })
  app.get(`${A}/music/recommend/radar`, async (request) => {
    const { plugin, ctx } = music(request)
    const recommend = need(plugin.recommend, '每日推荐')
    return need(recommend.radar?.bind(recommend), '雷达')(page(request), ctx)
  })
  app.get(`${A}/music/radios`, async (request) => {
    const { plugin, ctx } = music(request)
    const radio = need(plugin.radio, '电台')
    return radio.radios ? radio.radios(ctx) : []
  })
  app.get(`${A}/music/radios/featured`, async (request) => {
    const { plugin, ctx } = music(request)
    return need(plugin.radio, '电台').featured(ctx)
  })
  app.post(`${A}/music/radios/next`, async (request) => {
    const { plugin, ctx } = music(request)
    const radio = body<{ radio?: Radio }>(request).radio
    if (!radio) throw badRequest('缺少 radio')
    return need(plugin.radio, '电台').next(radio, ctx)
  })

  app.get(`${A}/music/library/overview`, async (request) => {
    const { plugin, ctx } = music(request)
    return need(plugin.library, '我的音乐').overview(ctx)
  })
  app.get(`${A}/music/library/liked`, async (request) => {
    const { plugin, ctx } = music(request)
    return need(plugin.library, '我的音乐').likedTracks(ctx)
  })
  app.get(`${A}/music/library/playlists`, async (request) => {
    const { plugin, ctx } = music(request)
    return need(plugin.library, '我的音乐').createdPlaylists(ctx)
  })
  const empty = { items: [], hasMore: false }
  app.get(`${A}/music/library/favorite-playlists`, async (request) => {
    const { plugin, ctx } = music(request)
    const library = need(plugin.library, '我的音乐')
    return library.favoritePlaylists ? library.favoritePlaylists(page(request), ctx) : empty
  })
  app.get(`${A}/music/library/favorite-albums`, async (request) => {
    const { plugin, ctx } = music(request)
    const library = need(plugin.library, '我的音乐')
    return library.favoriteAlbums ? library.favoriteAlbums(page(request), ctx) : empty
  })
  app.get(`${A}/music/library/followed-artists`, async (request) => {
    const { plugin, ctx } = music(request)
    const library = need(plugin.library, '我的音乐')
    return library.followedArtists ? library.followedArtists(page(request), ctx) : empty
  })
  app.post(`${A}/music/library/liked-states`, async (request) => {
    const { plugin, ctx } = music(request)
    const library = need(plugin.library, '我的音乐')
    const tracks = tracksOf(body<Partial<LikedStatesRequest>>(request).tracks)
    return { states: library.likedStates ? await library.likedStates(tracks, ctx) : {} }
  })
  app.post(`${A}/music/library/like`, async (request, reply) => {
    const { plugin, ctx } = music(request)
    const library = need(plugin.library, '我的音乐')
    const input = body<Partial<LikeRequest>>(request)
    await need(library.setLiked?.bind(library), '红心')(Boolean(input.liked), tracksOf(input.tracks), ctx)
    reply.code(204)
  })

  app.post(`${A}/music/comments`, async (request) => {
    const { plugin, ctx } = music(request)
    const input = body<Partial<MusicCommentsRequest>>(request)
    if (!input.target) throw badRequest('缺少 target')
    return need(plugin.comments, '评论').comments({ ...input, order: input.order === 'latest' ? 'latest' : 'hot' } as MusicCommentsRequest, ctx)
  })

  // MARK: 有声书

  app.get(`${A}/audiobook/discover/home`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    return need(plugin.discover, '发现页').home(ctx)
  })
  app.get(`${A}/audiobook/discover/recommendations`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    const discover = need(plugin.discover, '发现页')
    return discover.recommendations ? discover.recommendations(ctx) : []
  })
  app.get(`${A}/audiobook/discover/categories`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    return need(plugin.discover, '发现页').categories(ctx)
  })
  app.get(`${A}/audiobook/discover/category`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    return need(plugin.discover, '发现页').programs(required(query(request).id, 'id'), page(request), ctx)
  })
  app.get(`${A}/audiobook/discover/rankings`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    const discover = need(plugin.discover, '发现页')
    return discover.rankings ? discover.rankings(ctx) : []
  })

  app.get(`${A}/audiobook/program`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    return plugin.program.program(required(query(request).id, 'id'), ctx)
  })
  app.get(`${A}/audiobook/program/episodes`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    const q = query(request)
    const size = Math.min(200, Math.max(1, Number(q.size ?? 30) || 30))
    const order: EpisodeOrder = q.order === 'descending' ? 'descending' : 'ascending'
    return plugin.program.episodes(required(q.id, 'id'), page(request), size, order, ctx)
  })
  app.get(`${A}/audiobook/episode/location`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    const program = plugin.program
    return program.location ? program.location(required(query(request).id, 'id'), ctx) : null
  })
  app.get(`${A}/audiobook/anchor`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    const program = plugin.program
    return need(program.anchor?.bind(program), '主播')(required(query(request).id, 'id'), ctx)
  })
  app.get(`${A}/audiobook/anchor/programs`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    const program = plugin.program
    return need(program.anchorPrograms?.bind(program), '主播的节目')(required(query(request).id, 'id'), page(request), ctx)
  })

  app.get(`${A}/audiobook/search/hot`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    const search = need(plugin.search, '搜索')
    return search.hotKeywords ? search.hotKeywords(ctx) : []
  })
  app.get(`${A}/audiobook/search/suggestions`, async (request, reply) => {
    const { plugin, ctx } = audiobook(request)
    const search = need(plugin.search, '搜索')
    reply.header('cache-control', 'max-age=300')
    const text = query(request).q ?? ''
    return search.suggestions && text.trim() ? search.suggestions(text, ctx) : []
  })
  app.get(`${A}/audiobook/search`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    const search = need(plugin.search, '搜索')
    const q = query(request)
    const kind = (q.kind ?? 'programs') as AudiobookSearchKind
    if (!AUDIOBOOK_SEARCH_KINDS.includes(kind) || !search.kinds.includes(kind)) throw badRequest(`不支持的搜索类型：${kind}`)
    return search.search(required(q.q, 'q'), kind, page(request), ctx)
  })

  app.get(`${A}/audiobook/library/history`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    const library = need(plugin.library, '我的')
    return need(library.history?.bind(library), '收听历史')(ctx)
  })
  app.post(`${A}/audiobook/library/history/delete`, async (request, reply) => {
    const { plugin, ctx } = audiobook(request)
    const library = need(plugin.library, '我的')
    const record = body<{ record?: ListenRecord }>(request).record
    if (!record) throw badRequest('缺少 record')
    await need(library.deleteHistory?.bind(library), '删除历史')(record, ctx)
    reply.code(204)
  })
  app.get(`${A}/audiobook/library/subscriptions`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    const library = need(plugin.library, '我的')
    return need(library.subscriptions?.bind(library), '订阅')(page(request), ctx)
  })
  app.post(`${A}/audiobook/library/subscribe`, async (request, reply) => {
    const { plugin, ctx } = audiobook(request)
    const library = need(plugin.library, '我的')
    const input = body<Partial<SubscribeRequest>>(request)
    await need(library.setSubscribed?.bind(library), '订阅')(required(input.programID, 'programID'), Boolean(input.subscribed), ctx)
    reply.code(204)
  })

  app.get(`${A}/audiobook/stream/maximum`, async (request) => {
    const { plugin, ctx } = audiobook(request)
    return { quality: plugin.stream.maximumQuality ? await plugin.stream.maximumQuality(ctx) : 'high' }
  })
  app.post(`${A}/audiobook/stream`, async (request, reply) => {
    const { plugin, ctx } = audiobook(request)
    const input = body<Partial<EpisodeStreamRequest>>(request)
    const episode = input.episode as AudioEpisode | undefined
    if (!episode) throw badRequest('缺少 episode')
    const quality = (input.quality ?? 'high') as EpisodeStreamQuality
    if (!EPISODE_QUALITIES.includes(quality)) throw badRequest(`未知音质：${quality}`)
    reply.header('cache-control', 'no-store')
    return plugin.stream.stream(episode, quality, ctx)
  })
  app.post(`${A}/audiobook/progress`, async (request, reply) => {
    const { plugin, ctx } = audiobook(request)
    const input = body<Partial<ListenProgressRequest>>(request)
    if (!input.episode) throw badRequest('缺少 episode')
    if (plugin.progress) await plugin.progress(input as ListenProgressRequest, ctx)
    reply.code(204)
  })
}
