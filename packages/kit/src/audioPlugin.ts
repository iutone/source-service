// 音频源插件（docs/remote-source/AUDIO.md §2.3）：与视频的 SourcePlugin 并列，`kind` 区分。
// Ctx、账号模块、媒体网关与视频源共用。

import type {
  Album,
  AlbumDetail,
  AnchorProfile,
  ArtistDetail,
  AudiobookPage,
  AudiobookSearchKind,
  AudiobookSearchResults,
  AudiobookSearchSuggestion,
  AudioEpisode,
  AudioEpisodePage,
  AudioQuality,
  Artist,
  CategoryGroup,
  DiscoverSection,
  DiscoverShelf,
  EpisodeLocation,
  EpisodeOrder,
  EpisodeStreamQuality,
  EpisodeStreamResponse,
  LibraryOverview,
  ListenProgressRequest,
  ListenRecord,
  LyricsResponse,
  MusicCategory,
  MusicCommentPage,
  MusicCommentsRequest,
  MusicPage,
  MusicSearchKind,
  MusicSearchResults,
  MusicSearchSuggestion,
  Playlist,
  Program,
  ProgramCategory,
  ProgramDetail,
  Radio,
  Ranking,
  StreamResult,
  Toplist,
  ToplistGroup,
  Track,
  TrackCollection,
  TrackDetail,
} from '@iyt-source/protocol'
import type { AccountModule, Ctx, Logger, SourceInfo } from './plugin.ts'

// MARK: 音乐

export interface MusicDiscoverModule {
  home(ctx: Ctx): Promise<DiscoverSection[]>
  toplists?(ctx: Ctx): Promise<ToplistGroup[]>
  playlistCategories?(ctx: Ctx): Promise<CategoryGroup[]>
  /** `category` 省略为推荐。页码从 1 起。 */
  playlists?(category: string | undefined, page: number, ctx: Ctx): Promise<MusicPage<Playlist>>
  newReleaseRegions?(ctx: Ctx): Promise<MusicCategory[]>
  newTracks?(region: string | undefined, ctx: Ctx): Promise<Track[]>
  newAlbums?(region: string | undefined, page: number, ctx: Ctx): Promise<MusicPage<Album>>
  artistFilters?(ctx: Ctx): Promise<CategoryGroup[]>
  artists?(filter: Record<string, string>, page: number, ctx: Ctx): Promise<MusicPage<Artist>>
}

export interface MusicCatalogModule {
  playlist(id: string, ctx: Ctx): Promise<TrackCollection<Playlist>>
  album(id: string, ctx: Ctx): Promise<AlbumDetail>
  toplist(id: string, period: string | undefined, ctx: Ctx): Promise<TrackCollection<Toplist>>
  toplistPeriods?(id: string, ctx: Ctx): Promise<string[]>
  artist(id: string, ctx: Ctx): Promise<ArtistDetail>
  artistTracks?(id: string, order: 'popular' | 'latest', page: number, ctx: Ctx): Promise<MusicPage<Track>>
  artistAlbums?(id: string, page: number, ctx: Ctx): Promise<MusicPage<Album>>
  /** 补全 Track（只有 id / context 时）。 */
  tracks?(tracks: Track[], ctx: Ctx): Promise<Track[]>
  similarTracks?(track: Track, ctx: Ctx): Promise<Track[]>
  trackDetail?(track: Track, ctx: Ctx): Promise<TrackDetail>
  otherAlbums?(album: Album, ctx: Ctx): Promise<Album[]>
}

export interface MusicSearchModule {
  kinds: MusicSearchKind[]
  hotKeywords?(ctx: Ctx): Promise<string[]>
  suggestions?(text: string, ctx: Ctx): Promise<MusicSearchSuggestion[]>
  search(keyword: string, kind: MusicSearchKind, page: number, ctx: Ctx): Promise<MusicSearchResults>
}

export interface MusicStreamModule {
  /** 升序，写进 manifest。 */
  qualities: AudioQuality[]
  /** 账号能播的最高音质（会员等级决定）。 */
  maximumQuality?(ctx: Ctx): Promise<AudioQuality>
  /** 与 `tracks` 一一对应；需要服务端带头的地址用 `ctx.media` 注册后给出。 */
  streams(tracks: Track[], quality: AudioQuality, ctx: Ctx): Promise<StreamResult[]>
}

export interface MusicLyricsModule {
  lyrics(track: Track, ctx: Ctx): Promise<LyricsResponse>
}

export interface MusicRecommendModule {
  daily(ctx: Ctx): Promise<TrackCollection<Playlist>>
  radar?(page: number, ctx: Ctx): Promise<MusicPage<Track>>
}

export interface MusicRadioModule {
  radios?(ctx: Ctx): Promise<CategoryGroup[]>
  featured(ctx: Ctx): Promise<Radio[]>
  next(radio: Radio, ctx: Ctx): Promise<Track[]>
}

export interface MusicLibraryModule {
  overview(ctx: Ctx): Promise<LibraryOverview>
  likedTracks(ctx: Ctx): Promise<TrackCollection<Playlist>>
  createdPlaylists(ctx: Ctx): Promise<Playlist[]>
  favoritePlaylists?(page: number, ctx: Ctx): Promise<MusicPage<Playlist>>
  favoriteAlbums?(page: number, ctx: Ctx): Promise<MusicPage<Album>>
  followedArtists?(page: number, ctx: Ctx): Promise<MusicPage<Artist>>
  likedStates?(tracks: Track[], ctx: Ctx): Promise<Record<string, boolean>>
  /** 有它 manifest 的 `library.write` 才是 true。 */
  setLiked?(liked: boolean, tracks: Track[], ctx: Ctx): Promise<void>
}

export interface MusicListenModule {
  report(track: Track, playedSeconds: number, startedAt: Date, ctx: Ctx): Promise<void>
}

export interface MusicCommentsModule {
  comments(request: MusicCommentsRequest, ctx: Ctx): Promise<MusicCommentPage>
}

export interface MusicSourcePlugin {
  kind: 'music'
  info: SourceInfo
  account?: AccountModule
  discover?: MusicDiscoverModule
  catalog: MusicCatalogModule
  search?: MusicSearchModule
  stream: MusicStreamModule
  lyrics?: MusicLyricsModule
  recommend?: MusicRecommendModule
  radio?: MusicRadioModule
  library?: MusicLibraryModule
  listen?: MusicListenModule
  comments?: MusicCommentsModule
  close?(): Promise<void>
}

// MARK: 有声书

export interface AudiobookDiscoverModule {
  home(ctx: Ctx): Promise<DiscoverShelf[]>
  recommendations?(ctx: Ctx): Promise<Program[]>
  categories(ctx: Ctx): Promise<ProgramCategory[]>
  programs(category: string, page: number, ctx: Ctx): Promise<AudiobookPage<Program>>
  rankings?(ctx: Ctx): Promise<Ranking[]>
}

export interface ProgramModule {
  program(id: string, ctx: Ctx): Promise<ProgramDetail>
  episodes(programID: string, page: number, pageSize: number, order: EpisodeOrder, ctx: Ctx): Promise<AudioEpisodePage>
  location?(episodeID: string, ctx: Ctx): Promise<EpisodeLocation | null>
  anchor?(id: string, ctx: Ctx): Promise<AnchorProfile>
  anchorPrograms?(id: string, page: number, ctx: Ctx): Promise<AudiobookPage<Program>>
}

export interface AudiobookSearchModule {
  kinds: AudiobookSearchKind[]
  hotKeywords?(ctx: Ctx): Promise<string[]>
  suggestions?(text: string, ctx: Ctx): Promise<AudiobookSearchSuggestion[]>
  search(keyword: string, kind: AudiobookSearchKind, page: number, ctx: Ctx): Promise<AudiobookSearchResults>
}

export interface AudiobookLibraryModule {
  history?(ctx: Ctx): Promise<ListenRecord[]>
  deleteHistory?(record: ListenRecord, ctx: Ctx): Promise<void>
  subscriptions?(page: number, ctx: Ctx): Promise<AudiobookPage<Program>>
  setSubscribed?(programID: string, subscribed: boolean, ctx: Ctx): Promise<void>
}

export interface EpisodeStreamModule {
  maximumQuality?(ctx: Ctx): Promise<EpisodeStreamQuality>
  stream(episode: AudioEpisode, quality: EpisodeStreamQuality, ctx: Ctx): Promise<EpisodeStreamResponse>
}

export interface AudiobookSourcePlugin {
  kind: 'audiobook'
  info: SourceInfo
  account?: AccountModule
  discover?: AudiobookDiscoverModule
  program: ProgramModule
  search?: AudiobookSearchModule
  library?: AudiobookLibraryModule
  stream: EpisodeStreamModule
  progress?(request: ListenProgressRequest, ctx: Ctx): Promise<void>
  close?(): Promise<void>
}

export type AudioSourcePlugin = MusicSourcePlugin | AudiobookSourcePlugin

export type AudioSourceFactory = (options: Record<string, unknown>, env: { dataDir: string; log: Logger }) => AudioSourcePlugin | Promise<AudioSourcePlugin>

export function isAudioPlugin(plugin: object): plugin is AudioSourcePlugin {
  const kind = (plugin as { kind?: unknown }).kind
  return kind === 'music' || kind === 'audiobook'
}
