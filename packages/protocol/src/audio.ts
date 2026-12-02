// 音频源（音乐 / 有声书）的数据模型（docs/remote-source/AUDIO.md）。
// 字段与 App 的 MusicSourceAPI / AudiobookAPI 模型一一对应。Swift 里带关联值的枚举写成只有一个键的对象，
// 如 DiscoverSection.content = { "playlists": [...] }。`context` 是平台私有的透传字典，App 原样带回。

import type { AccountManifest, Brand, DateString, SourceState, SourceVisibility, URLString } from './types.ts'

export type AudioSourceKind = 'music' | 'audiobook'

export interface AudioSourceManifest {
  id: string
  name: string
  kind: AudioSourceKind
  visibility: SourceVisibility
  brand: Brand
  status: { state: SourceState; message?: string }
  account: AccountManifest
  features: MusicFeatures | AudiobookFeatures
}

/** 有哪个模块就是 true / 对象，没有是 false / null；App 据此隐藏入口。 */
export interface MusicFeatures {
  kind: 'music'
  discover: { toplists: boolean; categories: boolean; newReleases: boolean; artists: boolean } | null
  search: { suggestions: boolean; kinds: MusicSearchKind[] } | null
  lyrics: boolean
  recommend: boolean
  radio: boolean
  library: { write: boolean } | null
  listen: boolean
  comments: boolean
  /** 这个源提供的音质（升序），App 的音质菜单只列这些。 */
  qualities: AudioQuality[]
}

export interface AudiobookFeatures {
  kind: 'audiobook'
  discover: { recommendations: boolean; rankings: boolean } | null
  search: { suggestions: boolean; kinds: AudiobookSearchKind[] } | null
  library: { history: boolean; subscriptions: boolean } | null
  progress: boolean
}

// MARK: 音乐

/** `template` 里的 `{size}` 换成 `sizes` 中的一个；`sizes` 为空时 `template` 就是地址。 */
export interface Artwork {
  template: URLString
  sizes?: number[]
}

export interface ArtistRef { id: string; name: string }
export interface AlbumRef { id: string; name: string; artwork?: Artwork }

export type AudioQuality =
  | 'preview' | 'low' | 'standard' | 'high' | 'lossless' | 'hiRes' | 'hiResSurround' | 'master' | 'spatial'
  | 'spatialMultichannel'

export const AUDIO_QUALITIES: AudioQuality[] = [
  'preview', 'low', 'standard', 'high', 'lossless', 'hiRes', 'hiResSurround', 'master', 'spatial', 'spatialMultichannel',
]

export interface TrackAccess {
  isPlayable: boolean
  isPreviewOnly: boolean
  isMembersOnly: boolean
  isUnavailable: boolean
  requiresPurchase?: boolean
}

export type Context = Record<string, string>

export interface Track {
  id: string
  title: string
  subtitle?: string
  artists: ArtistRef[]
  album?: AlbumRef
  /** 秒。 */
  duration: number
  /** 有文件的音质，升序。 */
  qualities: AudioQuality[]
  access: TrackAccess
  musicVideoID?: string
  context?: Context
}

export type AlbumKind = 'album' | 'single' | 'ep' | 'live'

export interface Album {
  id: string
  title: string
  artists: ArtistRef[]
  artwork?: Artwork
  releaseDate?: string
  trackCount?: number
  company?: string
  genre?: string
  summary?: string
  kind?: AlbumKind
  context?: Context
}

export interface Artist {
  id: string
  name: string
  artwork?: Artwork
  fanCount?: number
  summary?: string
  context?: Context
}

export interface Playlist {
  id: string
  title: string
  artwork?: Artwork
  creatorName?: string
  creatorAvatar?: URLString
  playCount?: number
  favoriteCount?: number
  trackCount?: number
  summary?: string
  tags?: string[]
  updatedAt?: DateString
  isOwned?: boolean
  context?: Context
}

export interface Toplist {
  id: string
  title: string
  artwork?: Artwork
  updateText?: string
  period?: string
  preview?: string[]
  summary?: string
  context?: Context
}

export interface ToplistGroup { title: string; toplists: Toplist[] }

export interface Radio { id: string; title: string; artwork?: Artwork; context?: Context }

export interface MusicCategory { id: string; name: string }
export interface CategoryGroup { name: string; categories: MusicCategory[] }

export interface TrackCollection<Header> {
  header: Header
  tracks: Track[]
  /** 比 `tracks` 多时给出。 */
  totalCount?: number
}

export interface MusicPage<Item> { items: Item[]; hasMore: boolean; total?: number }

export interface ArtistDetail {
  artist: Artist
  banner?: Artwork
  otherName?: string
  facts?: { title: string; value: string }[]
  members?: Artist[]
  topTracks: Track[]
  albums: Album[]
  similar: Artist[]
  trackCount?: number
  albumCount?: number
}

export interface AlbumDetail {
  album: Album
  discs: { number: number; tracks: Track[] }[]
  typeName?: string
  language?: string
  recommendation?: string
  labels?: string[]
  awards?: string[]
  featuredTrackIDs?: string[]
}

export interface TrackDetail {
  track: Track
  facts?: { title: string; value: string }[]
  summary?: string
  labels?: string[]
  awards?: string[]
}

export type DiscoverContent =
  | { playlists: Playlist[] }
  | { tracks: Track[] }
  | { albums: Album[] }
  | { artists: Artist[] }
  | { shortcuts: DiscoverShortcut[] }

export interface DiscoverSection {
  id: string
  title: string
  content: DiscoverContent
  more?: 'recommendedPlaylists' | 'newAlbums' | 'newTracks'
}

export interface DiscoverShortcut {
  target: { radio: Radio } | { playlist: Playlist }
  role?: 'daily' | 'generated'
  badge?: string
  sample?: Track
}

export type MusicSearchKind = 'tracks' | 'artists' | 'albums' | 'playlists' | 'lyrics'

export interface MusicSearchSuggestion {
  kind: 'keyword' | 'track' | 'artist' | 'album'
  text: string
  id?: string
}

/** 键是请求的 kind（`lyrics` 的结果也是 Track）。 */
export type MusicSearchResults =
  | { tracks: MusicPage<Track> }
  | { artists: MusicPage<Artist> }
  | { albums: MusicPage<Album> }
  | { playlists: MusicPage<Playlist> }
  | { lyrics: MusicPage<Track> }

export interface StreamRequest {
  /** 完整的 Track（含 context），按服务给出时原样带回。 */
  tracks: Track[]
  quality: AudioQuality
}

export interface TrackStream {
  trackID: string
  url: URLString
  quality: AudioQuality
  expiresAt?: DateString
  /** 试听片段在整曲中的起止秒。 */
  previewRange?: [number, number]
}

export type StreamUnavailableReason = 'requiresLogin' | 'requiresMembership' | 'notAvailable'

/** 与请求的 tracks 一一对应。 */
export type StreamResult = { stream: TrackStream } | { unavailable: StreamUnavailableReason; message?: string }

export interface StreamResponse { results: StreamResult[] }

/**
 * 歌词。`lines` 是解析好的逐行（可带逐字时间、翻译、罗马音），平台有逐字歌词时给它，App 直接用；
 * 没有 `lines` 时 App 解析 `lrc`（LRC 文本），`translation` / `romanization` 是同样时间轴的另两份 LRC。
 */
export interface LyricsResponse {
  lrc: string
  translation?: string
  romanization?: string
  lines?: LyricLine[]
}

export interface LyricLine {
  /** 秒。 */
  start: number
  duration?: number
  text: string
  /** 逐字：每个字 / 词的起点和时长（秒，整曲时间）。 */
  words?: { text: string; start: number; duration: number }[]
  translation?: string
  romanization?: string
}

export interface LibraryOverview {
  likedTracks?: Playlist
  albumCount?: number
  playlistCount?: number
}

export interface LikeRequest { liked: boolean; tracks: Track[] }
export interface LikedStatesRequest { tracks: Track[] }
export interface LikedStates { states: Record<string, boolean> }

export interface ListenRequest { track: Track; playedSeconds: number; startedAt: DateString }

export type CommentTargetKind = 'track' | 'album' | 'playlist' | 'toplist'

export interface MusicCommentsRequest {
  target: { track: Track } | { album: Album } | { playlist: Playlist } | { toplist: Toplist }
  order: 'hot' | 'latest'
  cursor?: string
  /** 给出时取这条评论的回复。 */
  replyTo?: MusicComment
}

export interface MusicComment {
  id: string
  authorName: string
  authorAvatar?: URLString
  isAuthorMember: boolean
  text: string
  imageURLs?: URLString[]
  likeCount: number
  replyCount: number
  date?: DateString
  location?: string
  replies?: MusicComment[]
  trackTime?: number
  /** 平台取回复要用的东西。 */
  context?: Context
}

export interface MusicCommentPage { comments: MusicComment[]; total?: number; next?: string }

// MARK: 有声书

/** `{size}` 由 App 按显示尺寸替换（100 / 180 / 290 / 640 / 1000）。 */
export interface Cover { template: URLString }

export interface AnchorRef { id: string; name: string }

export interface AnchorProfile {
  id: string
  name: string
  avatar?: Cover
  signature?: string
  followerCount?: number
}

export type ProgramStatus = 'ongoing' | 'finished' | 'unknown'

export interface Program {
  id: string
  title: string
  subtitle?: string
  cover?: Cover
  anchor?: AnchorRef
  summary?: string
  episodeCount?: number
  playCount?: number
  status: ProgramStatus
  isPaid: boolean
  isMembersFree: boolean
  category?: string
  latestEpisodeTitle?: string
}

export interface ProgramDetail {
  program: Program
  introduction?: string
  tags?: string[]
  isSubscribed: boolean
  subscriberCount?: number
  updatedAt?: DateString
  isPurchased: boolean
  score?: number
}

export interface EpisodeAccess {
  isAuthorized: boolean
  previewDuration: number
  isPaid: boolean
  isUnavailable: boolean
}

export interface AudioEpisode {
  id: string
  programID: string
  programTitle?: string
  title: string
  duration: number
  number?: number
  publishedAt?: DateString
  playCount?: number
  cover?: Cover
  anchor?: AnchorRef
  access: EpisodeAccess
  isVideo: boolean
}

export type EpisodeOrder = 'ascending' | 'descending'

export interface AudioEpisodePage {
  episodes: AudioEpisode[]
  page: number
  pageSize: number
  totalCount: number
  order: EpisodeOrder
}

export interface EpisodeLocation { page: number; pageSize: number; order: EpisodeOrder }

export interface AudiobookPage<Item> { items: Item[]; hasMore: boolean; totalCount?: number }

export interface ProgramCategory { id: string; title: string }
export interface DiscoverShelf { id: string; title: string; programs: Program[]; category?: ProgramCategory }
export interface Ranking { id: string; title: string; subtitle?: string; programs: Program[] }

export type AudiobookSearchKind = 'programs' | 'episodes' | 'anchors'
export interface AudiobookSearchSuggestion { keyword: string; program?: Program }
export type AudiobookSearchResults =
  | { programs: AudiobookPage<Program> }
  | { episodes: AudiobookPage<AudioEpisode> }
  | { anchors: AudiobookPage<AnchorProfile> }

export interface ListenRecord {
  program: Program
  episodeID: string
  episodeTitle: string
  position: number
  duration: number
  listenedAt: DateString
  isVideo?: boolean
}

export type EpisodeStreamQuality = 'low' | 'standard' | 'high'

export interface EpisodeStreamRequest { episode: AudioEpisode; quality: EpisodeStreamQuality }

export interface EpisodeStream {
  url: URLString
  quality: EpisodeStreamQuality
  isPreview?: boolean
  duration: number
  introDuration?: number
  outroDuration?: number
  expiresAt?: DateString
}

export type EpisodeUnavailableReason = 'requiresPurchase' | 'requiresMembership' | 'restricted' | 'video' | 'notFound'

export type EpisodeStreamResponse = { stream: EpisodeStream } | { unavailable: EpisodeUnavailableReason; message?: string }

export interface ListenProgressRequest {
  episode: AudioEpisode
  startedAt: DateString
  endedAt: DateString
  playedSeconds: number
  position: number
}

export interface SubscribeRequest { programID: string; subscribed: boolean }

// MARK: 具名的泛型实例（schema 与 fixtures 用）

export type PlaylistCollection = TrackCollection<Playlist>
export type ToplistCollection = TrackCollection<Toplist>
export type TrackPage = MusicPage<Track>
export type AlbumPage = MusicPage<Album>
export type ArtistPage = MusicPage<Artist>
export type PlaylistPage = MusicPage<Playlist>
export type ProgramPage = AudiobookPage<Program>
export interface MaximumQuality { quality: AudioQuality }
export interface MaximumEpisodeQuality { quality: EpisodeStreamQuality }
