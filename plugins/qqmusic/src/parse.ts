// 响应 → 协议模型。照 App 的 `QMParse`、`QMCatalogParse`（含专辑页）、`QQMusicLibraryParse` 和各服务里的解析移植
// （docs/qqmusic-web/DISCOVER.md、SONG.md、MINE.md、CLIENT.md）。
import type {
  Album, AlbumDetail, AlbumKind, Artist, ArtistRef, Artwork, AudioQuality, MusicComment, MusicCommentPage, MusicPage,
  MusicSearchSuggestion, Playlist, Radio, Toplist, Track, TrackAccess,
} from '@iyt-source/protocol'
import { compact, date, dayString, idOf, int, isNull, isoDate, list, num, plain, str, text, unescapeHTML } from './json.ts'
import { ARTWORK_SIZES, httpsURL } from './session.ts'

/** `Track.context` 的键（与 App 的 `TrackKey` 一致）。 */
export const TrackKey = {
  /** 数字歌曲 id（`songid`）：红心、歌词、评论、听歌上报。 */
  songID: 'songID',
  /** `track.type`（普通歌曲 0）。 */
  type: 'type',
  /** `file.media_mid`：音频文件名由它拼出。 */
  mediaMID: 'mediaMID',
  /** 试听片段，毫秒："begin,end"。 */
  trial: 'trial',
  /** 伴唱文件的 media mid（`vs[9]`）。 */
  accompanimentMID: 'accompanimentMID',
  /** 歌词搜索命中的句子（App 的 `Track.lyricMatchKey`）。 */
  lyricMatch: 'search.lyricMatch',
} as const

/** 歌单 `context` 的键（App 的 `PlaylistKey` / `CatalogKey`）。 */
export const PlaylistKey = {
  dirID: 'dirID',
  tid: 'tid',
  pictureURL: 'pictureURL',
  tagIDs: 'tagIDs',
  isPublic: 'isPublic',
  creatorID: 'creatorID',
  source: 'source',
  recommendUgc: 'recommendUgc',
} as const

export const CatalogKey = {
  albumID: 'albumID',
  singerID: 'singerID',
  albumType: 'albumType',
  language: 'language',
  foreignName: 'foreignName',
  birthday: 'birthday',
  updateType: 'updateType',
  listenCount: 'listenCount',
  entryCount: 'entryCount',
  headerImage: 'headerImage',
} as const

/** 「我喜欢」的目录号。 */
export const LIKED_DIR_ID = 201

// MARK: 图片

/** 专辑封面 `T002R{size}x{size}M000{albumMid}.jpg`。 */
export function albumArtwork(mid: string | undefined): Artwork | undefined {
  if (!mid) return undefined
  return { template: `https://y.qq.com/music/photo_new/T002R{size}x{size}M000${mid}.jpg`, sizes: ARTWORK_SIZES }
}

/** 歌手照片 `T001R{size}x{size}M000{singerMid}.jpg`。 */
export function artistArtwork(mid: string | undefined): Artwork | undefined {
  if (!mid) return undefined
  return { template: `https://y.qq.com/music/photo_new/T001R{size}x{size}M000${mid}.jpg`, sizes: ARTWORK_SIZES }
}

/** 完整地址给的图（歌单封面、头像）：https，不能选尺寸。 */
export function imageArtwork(value: unknown): Artwork | undefined {
  const url = httpsURL(value)
  return url ? { template: url } : undefined
}

/** 地址里带尺寸的图片服务器地址（`T002R300x300M000….jpg`）做成模板；别的原样。 */
export function artwork(value: unknown): Artwork | undefined {
  const url = httpsURL(value)
  if (!url) return undefined
  if (!url.includes('/music/photo_new/') || !/R\d+x\d+M/.test(url)) return { template: url }
  return { template: url.replace(/R\d+x\d+M/, 'R{size}x{size}M'), sizes: ARTWORK_SIZES }
}

// MARK: 歌曲

/** 有文件的音质（`file.size_*` > 0），从低到高。 */
export function qualities(json: any): AudioQuality[] {
  const file = json?.file ?? {}
  const has = (...keys: string[]) => keys.some((key) => (int(file[key]) ?? int(json?.[key]) ?? 0) > 0)
  const extra = list(file.size_new).map((value) => int(value) ?? 0)
  const result: AudioQuality[] = []
  if (has('size_48aac', 'size_24aac')) result.push('low')
  if (has('size_96aac', 'size_128mp3', 'size128')) result.push('standard')
  if (has('size_320mp3', 'size320')) result.push('high')
  if (has('size_flac', 'sizeflac', 'size_ape', 'sizeape')) result.push('lossless')
  if (has('size_hires')) result.push('hiRes')
  if (extra[0] > 0) result.push('master')
  if (extra[1] > 0) result.push('spatial')
  if (extra[2] > 0) result.push('spatialMultichannel')
  return result
}

/**
 * 权限：`action.switch`（去掉第 0 位后从低到高：play_lq、play_hq、play_sq…，第 13 位试听），`pay.pay_play` /
 * `action.icons` 第 18 位（VIP 标）。没有 switch 算能播。
 */
export function access(json: any): TrackAccess {
  const action = json?.action ?? {}
  const switchValue = int(action.switch) ?? int(json?.switch)
  const isMembersOnly = (int(json?.pay?.pay_play) ?? int(json?.pay?.payplay) ?? 0) === 1
    || (Math.floor((int(action.icons) ?? 0) / 2 ** 18) & 1) === 1
  if (!switchValue) return { isPlayable: true, isPreviewOnly: false, isMembersOnly, isUnavailable: false, requiresPurchase: false }
  const bit = (index: number) => Math.floor(switchValue / 2 ** (index + 1)) % 2 === 1
  const playable = bit(0) || bit(1) || bit(2)
  const preview = !playable && bit(13)
  // 数字专辑的歌带价格（分）；没买时 switch 什么都不给。
  const price = (int(json?.pay?.price_album) ?? 0) + (int(json?.pay?.price_track) ?? 0)
  return {
    isPlayable: playable, isPreviewOnly: preview, isMembersOnly, isUnavailable: !playable && !preview,
    requiresPurchase: !playable && price > 0,
  }
}

export function artistRefs(value: unknown): ArtistRef[] {
  return list(value).flatMap((singer): ArtistRef[] => {
    const name = text(singer?.name) ?? text(singer?.title) ?? text(singer?.singerName)
    if (!name) return []
    return [{ id: text(singer?.mid) ?? text(singer?.singerMid) ?? name, name: unescapeHTML(name) }]
  })
}

/** 一首歌：新结构（`mid` / `name` / `singer[]` / `album{}` / `file{}` / `action{}`）或老结构（`songmid` / `songname` /
 *  `albummid` / `size320`…）；没有 id 时 undefined。 */
export function track(json: any): Track | undefined {
  if (!json || typeof json !== 'object') return undefined
  // 有的列表包了一层。
  for (const key of ['songInfo', 'track_info', 'songinfo']) {
    if (!isNull(json[key])) return track(json[key])
  }
  const mid = text(json.mid) ?? text(json.songmid)
  if (!mid) return undefined
  const title = unescapeHTML(text(json.title) ?? text(json.name) ?? text(json.songname) ?? '')
  const singers = list(json.singer).flatMap((singer): ArtistRef[] => {
    const name = text(singer?.name) ?? text(singer?.title)
    if (!name) return []
    return [{ id: text(singer?.mid) ?? idOf(singer?.id) ?? name, name: unescapeHTML(name) }]
  })
  const album = json.album ?? {}
  const pmid = text(album.pmid)
  const albumMID = text(album.mid) ?? (pmid ? pmid.split('_')[0] : undefined) ?? text(json.albummid)
  const albumName = text(album.title) ?? text(album.name) ?? text(json.albumname)

  const file = json.file ?? {}
  const context: Record<string, string> = { [TrackKey.mediaMID]: text(file.media_mid) ?? text(json.strMediaMid) ?? mid }
  const songID = idOf(json.id) ?? idOf(json.songid)
  if (songID) context[TrackKey.songID] = songID
  context[TrackKey.type] = String(int(json.type) ?? 0)
  const accompaniment = text(list(json.vs)[9])
  if (accompaniment) context[TrackKey.accompanimentMID] = accompaniment
  const begin = int(file.try_begin)
  const end = int(file.try_end)
  if (begin !== undefined && end !== undefined && end > begin) context[TrackKey.trial] = `${begin},${end}`

  const subtitle = plain(json.subtitle)
  const mv = text(json.mv?.vid) ?? text(json.vid)
  return {
    id: mid,
    title,
    ...(subtitle ? { subtitle } : {}),
    artists: singers,
    ...(albumMID ? { album: { id: albumMID, name: unescapeHTML(albumName ?? ''), artwork: albumArtwork(albumMID) ?? artistArtwork(singers[0]?.id) } } : {}),
    duration: int(json.interval) ?? 0,
    qualities: qualities(json),
    access: access(json),
    ...(mv ? { musicVideoID: mv } : {}),
    context,
  }
}

export function tracks(value: unknown): Track[] {
  return list(value).flatMap((item) => {
    const parsed = track(item)
    return parsed ? [parsed] : []
  })
}

export const songID = (t: Track): number | undefined => {
  const value = Number(t.context?.[TrackKey.songID])
  return Number.isFinite(value) && value > 0 ? value : undefined
}
export const songType = (t: Track): number => Number(t.context?.[TrackKey.type]) || 0
export const mediaMID = (t: Track): string => t.context?.[TrackKey.mediaMID] ?? t.id

/** 试听片段（秒）。 */
export function trialRange(t: Track): [number, number] | undefined {
  const parts = t.context?.[TrackKey.trial]?.split(',').map(Number)
  if (!parts || parts.length !== 2 || !parts.every(Number.isFinite) || parts[1] <= parts[0]) return undefined
  return [parts[0] / 1000, parts[1] / 1000]
}

// MARK: 歌单

/** `GetRecommendFeed` / `get_category_content` 的 `Playlist.basic`。 */
export function basicPlaylist(json: any, ownEuin?: string): Playlist | undefined {
  const id = idOf(json?.tid)
  if (!id) return undefined
  const cover = json.cover ?? {}
  const creator = json.creator ?? {}
  const creatorID = text(creator.encrypt_uin)
  return clean({
    id,
    title: unescapeHTML(text(json.title) ?? ''),
    artwork: artwork(text(cover.big_url) ?? text(cover.medium_url) ?? text(cover.default_url) ?? text(cover.small_url)),
    creatorName: plain(creator.nick),
    creatorAvatar: httpsURL(creator.avatar),
    playCount: int(json.play_cnt),
    favoriteCount: int(json.fav_cnt),
    trackCount: int(json.song_cnt),
    summary: plain(json.desc),
    tags: list(json.v_tag).flatMap((tag) => text(tag?.name) ?? []),
    updatedAt: isoDate(json.modify_time),
    isOwned: Boolean(creatorID && ownEuin && creatorID === ownEuin),
    context: compact({ [PlaylistKey.tid]: id, [PlaylistKey.creatorID]: creatorID, [PlaylistKey.dirID]: idOf(json.dirid) }),
  })
}

/** `uniform_get_Dissinfo` 的 `dirinfo`。 */
export function dissPlaylist(json: any, own?: { musicID?: string; euin?: string }): Playlist | undefined {
  const id = idOf(json?.id)
  if (!id) return undefined
  const creator = json.creator ?? {}
  const creatorID = text(creator.encrypt_uin) ?? text(json.encrypt_uin)
  const owned = int(json.owndir) === 1
    || Boolean(own?.musicID && idOf(json.host_uin) === own.musicID)
    || Boolean(creatorID && own?.euin && creatorID === own.euin)
  return clean({
    id,
    title: unescapeHTML(text(json.title) ?? ''),
    artwork: artwork(text(json.picurl) ?? text(json.picurl2)),
    creatorName: plain(creator.nick) ?? plain(json.host_nick),
    creatorAvatar: httpsURL(text(creator.headurl) ?? text(json.headurl)),
    playCount: int(json.listennum),
    favoriteCount: int(json.ordernum),
    trackCount: int(json.songnum),
    summary: plain(json.desc),
    tags: list(json.tag).flatMap((tag) => text(tag?.name) ?? []),
    updatedAt: isoDate(json.mtime),
    isOwned: owned,
    context: compact({
      [PlaylistKey.tid]: id, [PlaylistKey.creatorID]: creatorID, [PlaylistKey.dirID]: idOf(json.dirid),
      [PlaylistKey.pictureURL]: text(json.picurl),
    }),
  })
}

/** 客户端首页信息流的歌单卡片（`v_card` type 500）；`id` 为 0 是占位（未登录时的每日30首）。 */
export function cardPlaylist(json: any): Playlist | undefined {
  const id = idOf(json?.id)
  if (!id || !/^\d+$/.test(id)) return undefined
  const count = int(json.cnt)
  return clean({
    id,
    title: unescapeHTML(text(json.title) ?? ''),
    artwork: artwork(json.cover),
    creatorName: text(json.subtitle),
    playCount: count && count > 0 ? count : undefined,
    summary: text(json.miscellany?.rcmd_reason),
    context: compact({ [PlaylistKey.tid]: id, [PlaylistKey.dirID]: idOf(json.miscellany?.dirid) }),
  })
}

/** `GetPlaylistByUin` 的 `v_playlist`（自己的）。 */
export function ownPlaylist(json: any): Playlist | undefined {
  const tid = idOf(json?.tid)
  const dirID = int(json?.dirId)
  if (!tid || dirID === undefined) return undefined
  const picture = text(json.bigpicUrl) ?? text(json.picUrl)
  const plays = int(json.play_cnt)
  return clean({
    id: tid,
    title: unescapeHTML(text(json.dirName) ?? ''),
    artwork: imageArtwork(picture),
    creatorName: plain(json.nick),
    playCount: plays && plays > 0 ? plays : undefined,
    trackCount: int(json.songNum),
    summary: plain(json.desc),
    isOwned: true,
    context: compact({
      [PlaylistKey.dirID]: String(dirID), [PlaylistKey.tid]: tid, [PlaylistKey.isPublic]: String(int(json.dirShow) ?? 1),
      [PlaylistKey.pictureURL]: picture, [PlaylistKey.tagIDs]: text(json.strTagIdList),
    }),
  })
}

/** 每日30首等用的 `dirinfo`（App 的 `QQMusicLibraryParse.dissPlaylist`）。 */
export function libraryDissPlaylist(dirinfo: any, owned: boolean): Playlist | undefined {
  const tid = idOf(dirinfo?.id)
  if (!tid) return undefined
  const dirID = int(dirinfo.dirid)
  return clean({
    id: tid,
    title: unescapeHTML(text(dirinfo.title) ?? ''),
    artwork: imageArtwork(dirinfo.picurl),
    creatorName: plain(dirinfo.host_nick) ?? plain(dirinfo.creator?.nick),
    creatorAvatar: httpsURL(text(dirinfo.creator?.headurl) ?? text(dirinfo.headurl)),
    playCount: int(dirinfo.listennum),
    favoriteCount: int(dirinfo.ordernum),
    trackCount: int(dirinfo.songnum),
    summary: plain(dirinfo.desc),
    tags: list(dirinfo.tag).flatMap((tag) => text(tag?.name) ?? []),
    updatedAt: isoDate(dirinfo.mtime),
    isOwned: owned,
    context: compact({
      [PlaylistKey.tid]: tid, [PlaylistKey.dirID]: dirID === undefined ? undefined : String(dirID),
      [PlaylistKey.pictureURL]: text(dirinfo.picurl),
    }),
  })
}

/** `CgiGetPlaylistFavInfo` 的 `v_list`。 */
export function favoritePlaylist(json: any): Playlist | undefined {
  const tid = idOf(json?.tid)
  if (!tid) return undefined
  return clean({
    id: tid, title: unescapeHTML(text(json.name) ?? ''), artwork: imageArtwork(json.logo), creatorName: plain(json.nickname),
    trackCount: int(json.songnum), context: { [PlaylistKey.tid]: tid },
  })
}

/** 搜索结果的歌单。 */
export function searchPlaylist(json: any): Playlist | undefined {
  const id = idOf(json?.dissid)
  const name = text(json?.dissname)
  if (!id || !name) return undefined
  return clean({
    id, title: unescapeHTML(name), artwork: imageArtwork(json.imgurl), creatorName: plain(json.creator?.name),
    playCount: int(json.listennum), trackCount: int(json.song_count), summary: plain(json.introduction),
    context: { [PlaylistKey.tid]: id },
  })
}

// MARK: 专辑

/** `GetAlbumList` 的 `albumType`：录音室专辑 / Single / EP / 演唱会；别的算专辑。 */
export function albumKind(type: unknown): AlbumKind | undefined {
  const value = text(type)?.toLowerCase()
  if (!value) return undefined
  if (value === 'single' || value === '单曲') return 'single'
  if (value === 'ep') return 'ep'
  if (value === '演唱会' || value === '现场' || value === 'live') return 'live'
  return 'album'
}

/** `get_new_album_info` 的 `albums[]`。 */
export function newAlbum(json: any): Album | undefined {
  const mid = text(json?.mid)
  if (!mid) return undefined
  const tracks = int(json.ex?.track_nums)
  return clean({
    id: mid,
    title: unescapeHTML(text(json.name) ?? ''),
    artists: artistRefs(json.singers),
    artwork: albumArtwork(text(json.photo?.pic_mid) ?? mid),
    releaseDate: text(json.release_time),
    trackCount: tracks && tracks > 0 ? tracks : undefined,
    company: text(json.company?.name),
    summary: plain(json.ex?.desc),
    context: compact({ [CatalogKey.albumID]: idOf(json.id) }),
  })
}

/** `GetAlbumList` 的 `albumList[]`（歌手的专辑）和 `OtherAlbumList`。 */
export function listAlbum(json: any, artist?: ArtistRef): Album | undefined {
  const mid = text(json?.albumMid)
  if (!mid) return undefined
  const singerName = text(json.singerName)
  const artists = artist && (singerName === undefined || singerName === artist.name)
    ? [artist]
    : singerName ? [{ id: singerName, name: unescapeHTML(singerName) }] : []
  const tracks = int(json.totalNum)
  return clean({
    id: mid,
    title: unescapeHTML(text(json.albumName) ?? ''),
    artists,
    artwork: albumArtwork(text(json.pmid) ?? mid),
    releaseDate: text(json.publishDate),
    trackCount: tracks && tracks > 0 ? tracks : undefined,
    kind: albumKind(json.albumType),
    context: compact({ [CatalogKey.albumID]: idOf(json.albumID), [CatalogKey.albumType]: text(json.albumType) }),
  })
}

/** `GetAlbumDetail` 的 data。 */
export function detailAlbum(json: any, trackCount?: number): Album | undefined {
  const basic = json?.basicInfo ?? {}
  const mid = text(basic.albumMid)
  if (!mid) return undefined
  return clean({
    id: mid,
    title: unescapeHTML(text(basic.albumName) ?? ''),
    artists: list(json.singer?.singerList).flatMap((singer): ArtistRef[] => {
      const name = text(singer?.name)
      return name ? [{ id: text(singer.mid) ?? name, name: unescapeHTML(name) }] : []
    }),
    artwork: albumArtwork(text(basic.pmid) ?? mid),
    releaseDate: text(basic.publishDate),
    trackCount,
    company: text(json.company?.name),
    genre: text(basic.genreNew) ?? text(basic.genre),
    summary: plain(basic.desc) ?? plain(basic.recText),
    kind: albumKind(basic.albumType),
    context: compact({
      [CatalogKey.albumID]: idOf(basic.albumID), [CatalogKey.albumType]: text(basic.albumType),
      [CatalogKey.language]: text(basic.language),
    }),
  })
}

/** `GetAlbumDetail` 的 data 和 `GetAlbumSongList` 的 `songList[]`：按 `songInfo.index_cd`（从 0 起）分碟。 */
export function albumDetail(json: any, songs: any[], trackCount?: number): AlbumDetail | undefined {
  const album = detailAlbum(json, trackCount)
  if (!album) return undefined
  const basic = json.basicInfo ?? {}
  // 简介只要描述；编辑的推荐语是 `recommendation`。
  const summary = plain(basic.desc)
  if (summary) album.summary = summary
  else delete album.summary
  const discs: { number: number; tracks: Track[] }[] = []
  const featured: string[] = []
  for (const song of songs) {
    const parsed = track(song)
    if (!parsed) continue
    if (int(song?.isThemeSong) === 1) featured.push(parsed.id)
    const number = (int(song?.songInfo?.index_cd) ?? 0) + 1
    const last = discs[discs.length - 1]
    if (last && last.number === number) last.tracks.push(parsed)
    else discs.push({ number, tracks: [parsed] })
  }
  const awards = list(basic.awards).flatMap((award) => {
    const name = text(award?.name)
    if (!name) return []
    const detail = text(award.detailAward)
    return [detail && detail !== name ? `${name} · ${detail}` : name]
  })
  return clean({
    album,
    discs,
    typeName: text(basic.albumType),
    language: text(basic.language),
    recommendation: plain(basic.recText),
    labels: list(basic.recLabels).flatMap((label) => text(label) ?? []),
    awards,
    featuredTrackIDs: featured,
  })
}

/** `CgiGetAlbumFavInfo` 的 `v_list`。 */
export function favoriteAlbum(json: any): Album | undefined {
  const mid = text(json?.mid)
  if (!mid) return undefined
  const published = date(json.pubtime)
  return clean({
    id: mid,
    title: unescapeHTML(text(json.name) ?? ''),
    artists: artistRefs(json.v_singer),
    artwork: albumArtwork(mid) ?? imageArtwork(json.logo),
    releaseDate: published ? dayString(published) : undefined,
    trackCount: int(json.songnum),
    context: compact({ [CatalogKey.albumID]: idOf(json.id) }),
  })
}

/** 搜索结果的专辑。 */
export function searchAlbum(json: any): Album | undefined {
  const mid = text(json?.albumMID)
  const name = text(json?.albumName)
  if (!mid || !name) return undefined
  let artists = artistRefs(json.singer_list)
  const singer = text(json.singerName)
  if (artists.length === 0 && singer) artists = [{ id: text(json.singerMID) ?? singer, name: unescapeHTML(singer) }]
  return clean({
    id: mid, title: unescapeHTML(name), artists, artwork: albumArtwork(mid) ?? imageArtwork(json.albumPic),
    releaseDate: text(json.publicTime), trackCount: int(json.song_count),
    context: compact({ [CatalogKey.albumID]: idOf(json.albumID) }),
  })
}

// MARK: 歌手

/** `GetSingerListIndex` 的 `singerlist[]`。 */
export function indexArtist(json: any): Artist | undefined {
  const mid = text(json?.singer_mid)
  if (!mid) return undefined
  const fans = int(json.concernNum)
  return clean({
    id: mid, name: unescapeHTML(text(json.singer_name) ?? ''), artwork: artistArtwork(mid),
    fanCount: fans && fans > 0 ? fans : undefined,
    context: compact({ [CatalogKey.singerID]: idOf(json.singer_id), [CatalogKey.foreignName]: text(json.other_name) }),
  })
}

/** `GetSimilarSingerList` 的 `singerlist[]`。 */
export function similarArtist(json: any): Artist | undefined {
  const mid = text(json?.singerMid)
  if (!mid) return undefined
  return clean({
    id: mid, name: unescapeHTML(text(json.singerName) ?? ''), artwork: artistArtwork(mid),
    context: compact({ [CatalogKey.singerID]: idOf(json.singerId) }),
  })
}

/** `GetSingerDetail` 的 `singer_list[0]`。 */
export function detailArtist(json: any, fanCount?: number): Artist | undefined {
  const basic = json?.basic_info ?? {}
  const mid = text(basic.singer_mid)
  if (!mid) return undefined
  const ex = json.ex_info ?? {}
  return clean({
    id: mid, name: unescapeHTML(text(basic.name) ?? ''), artwork: artistArtwork(text(basic.singer_pmid) ?? mid), fanCount,
    summary: plain(ex.desc),
    context: compact({
      [CatalogKey.singerID]: idOf(basic.singer_id), [CatalogKey.foreignName]: text(ex.foreign_name),
      [CatalogKey.birthday]: text(ex.birthday),
    }),
  })
}

/** `GetSingerDetail` 的 `group_list[]`：组合的成员。 */
export function memberArtist(json: any): Artist | undefined {
  const mid = text(json?.singer_mid)
  if (!mid) return undefined
  return clean({
    id: mid, name: unescapeHTML(text(json.name) ?? ''), artwork: artistArtwork(text(json.singer_pmid) ?? mid),
    context: compact({ [CatalogKey.singerID]: idOf(json.singer_id) }),
  })
}

/** `GetFollowSingerList` 的 `List`。 */
export function followedArtist(json: any): Artist | undefined {
  const mid = text(json?.MID) ?? text(json?.singerMid)
  const name = text(json?.Name) ?? text(json?.singerName)
  if (!mid || !name) return undefined
  return clean({ id: mid, name: unescapeHTML(name), artwork: artistArtwork(mid) ?? imageArtwork(json.AvatarUrl), fanCount: int(json.FanNum) })
}

/** 搜索结果的歌手。 */
export function searchArtist(json: any): Artist | undefined {
  const mid = text(json?.singerMID)
  const name = text(json?.singerName)
  if (!mid || !name) return undefined
  return clean({
    id: mid, name: unescapeHTML(name), artwork: artistArtwork(mid) ?? imageArtwork(json.singerPic),
    context: compact({ [CatalogKey.singerID]: idOf(json.singerID) }),
  })
}

const cdata = (value: string): string => {
  let t = value.trim()
  if (t.startsWith('<![CDATA[') && t.endsWith(']]>')) t = t.slice(9, -3)
  return unescapeHTML(t).trim()
}

/** `GetSingerDetail` 的 `wiki`（XML，值在 CDATA 里）：生平和资料行。 */
export function artistWiki(xml: unknown): { biography?: string; facts: { title: string; value: string }[] } {
  const source = text(xml)
  if (!source) return { facts: [] }
  const desc = /<desc>([\s\S]*?)<\/desc>/.exec(source)
  const biography = desc ? cdata(desc[1]) || undefined : undefined
  const facts: { title: string; value: string }[] = []
  const basic = /<basic>([\s\S]*?)<\/basic>/.exec(source)
  if (basic) {
    for (const match of basic[1].matchAll(/<item>\s*<key>([\s\S]*?)<\/key>\s*<value>([\s\S]*?)<\/value>\s*<\/item>/g)) {
      const title = cdata(match[1])
      const value = cdata(match[2])
      if (title && value) facts.push({ title, value })
    }
  }
  return { biography, facts }
}

/** wiki 的资料行；没有生日一行时补上 `ex_info` 的生日。 */
export function artistFacts(facts: { title: string; value: string }[], birthday: unknown): { title: string; value: string }[] {
  const day = text(birthday)
  if (!day || day.startsWith('0000') || facts.some((fact) => fact.title.includes('出生') || fact.title.includes('生日'))) return facts
  return [{ title: '生日', value: day }, ...facts]
}

// MARK: 榜单、电台

/** HTML 简介（`<br>`）转成纯文本。 */
export function plainText(html: string): string {
  return unescapeHTML(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim()
}

/** `GetAll` 的 `toplist[]` 或 `GetDetail` 的 `data.data`。 */
export function toplist(json: any): Toplist | undefined {
  const id = idOf(json?.topId)
  if (!id) return undefined
  const preview = list(json.song).flatMap((song) => {
    const title = text(song?.title)
    if (!title) return []
    const singer = text(song.singerName)
    return [singer ? `${title} - ${singer}` : title]
  })
  const intro = text(json.intro)
  return clean({
    id,
    title: unescapeHTML(text(json.title) ?? ''),
    artwork: artwork(text(json.frontPicUrl) ?? text(json.mbFrontPicUrl) ?? text(json.headPicUrl)),
    updateText: text(json.updateTips) ?? text(json.updateTime),
    period: text(json.period),
    preview,
    summary: intro ? plainText(intro) : undefined,
    context: compact({
      [CatalogKey.updateType]: int(json.updateType)?.toString(), [CatalogKey.listenCount]: int(json.listenNum)?.toString(),
      [CatalogKey.entryCount]: int(json.totalNum)?.toString(),
      [CatalogKey.headerImage]: httpsURL(text(json.headPicUrl) ?? text(json.mbHeadPicUrl)),
    }),
  })
}

/** `GetRadiolist` 的 `radio_list[].list[]`。 */
export function radio(json: any): Radio | undefined {
  const id = idOf(json?.id)
  const title = text(json?.title)
  if (!id || !title) return undefined
  return clean({ id, title: unescapeHTML(title), artwork: imageArtwork(json.pic_url) })
}

/** 周榜在 `history` 里列出各期（`year[i]` 和 `subPeriod[i][]`）；日榜没有，从最新一期往前给 `dailyCount` 天。 */
export function toplistPeriods(data: any, dailyCount: number): string[] {
  const years = list(data?.history?.year).flatMap((year) => int(year) ?? [])
  const weeks = list(data?.history?.subPeriod)
  if (years.length > 0) {
    return years.flatMap((year, index) => list(weeks[index]).flatMap((week) => {
      const n = int(week)
      return n === undefined ? [] : [`${year}_${n}`]
    }))
  }
  const latest = text(data?.period)
  if (!latest) return []
  const start = date(latest)
  if (!start) return [latest]
  return Array.from({ length: dailyCount }, (_, offset) => dayString(new Date(start.getTime() - offset * 86_400_000)))
}

// MARK: 首页

/** `title_template` 里的 `{String}` 换成 `title_content`（"听「{String}」的也在听"）。 */
export function shelfTitle(shelf: any): string {
  const template = text(shelf?.title_template) ?? ''
  const content = text(shelf?.title_content) ?? ''
  const title = template.includes('{String}') ? template.split('{String}').join(content) : template || content
  return title.replace(/\u200B/g, '').trim()
}

/** 每日30首在 301 架上的卡片：歌单子类型 510（jumptype 10014）；算法歌单是 513（jumptype 3003）。 */
export function isDailyCard(card: any): boolean {
  if (int(card?.type) !== 500) return false
  const subtype = int(card.subtype)
  if (subtype !== undefined) return subtype === 510
  const jumpType = int(card.jumptype)
  if (jumpType !== undefined) return jumpType === 10014
  return text(card.title)?.includes('每日') === true
}

/** 信息流里的每日30首卡片（登录后才有真 id）。 */
export function dailyCard(feed: any): any | undefined {
  for (const shelf of list(feed?.v_shelf)) {
    for (const niche of list(shelf?.v_niche)) {
      for (const card of list(niche?.v_card)) {
        if (isDailyCard(card) && idOf(card.id)) return card
      }
    }
  }
  return undefined
}

// MARK: 搜索

export function hotKeywords(data: any): string[] {
  const seen = new Set<string>()
  return list(data?.vec_hotkey).flatMap((item) => {
    const word = text(item?.query) ?? text(item?.title)
    if (!word || seen.has(word)) return []
    seen.add(word)
    return [word]
  })
}

/** 直达（歌手、专辑、歌曲）在前，然后是关键词；AI 回答（type 7）和 MV 不要。 */
export function suggestions(data: any): MusicSearchSuggestion[] {
  const direct = list(data?.vec_direct_items).flatMap((item): MusicSearchSuggestion[] => {
    const info = item?.custom_info ?? {}
    const restype = text(item?.restype) ?? text(info.from)
    const kind = restype === 'singer' ? 'artist' : restype === 'album' ? 'album' : restype === 'song' || restype === 'track' ? 'track' : undefined
    if (!kind) return []
    const id = text(info.mid) ?? text(info.vid) ?? idOf(item.direct_id)
    let value = text(item.title) ?? text(item.hint)
    if (!id || !value) return []
    // "歌手: 周杰伦"。
    const colon = value.indexOf(': ') >= 0 ? value.indexOf(': ') + 2 : value.indexOf('：') >= 0 ? value.indexOf('：') + 1 : -1
    if (colon >= 0) value = value.slice(colon)
    return [{ kind, text: unescapeHTML(value), id }]
  })
  const seen = new Set<string>()
  const keywords = list(data?.items).flatMap((item): MusicSearchSuggestion[] => {
    if ((int(item?.type) ?? 0) === 7) return []
    const hint = plain(item?.hint)
    if (!hint || seen.has(hint)) return []
    seen.add(hint)
    return [{ kind: 'keyword', text: hint }]
  })
  return [...direct, ...keywords]
}

/** 关键词命中的歌词：第一句高亮的（否则摘要的第一句）和它的下一句，高亮保留为 `<em>`…`</em>`。 */
export function lyricMatch(item: any): string | undefined {
  const texts = ['lyric_hilight', 'content', 'lyric'].flatMap((key) => text(item?.[key]) ?? [])
  const source = texts.find((value) => value.includes('<em>')) ?? text(item?.lyric)
  if (!source) return undefined
  const lines = source.split('\\n').join('\n').split(/\r?\n/)
    .map((line) => unescapeHTML(line).trim())
    .filter((line) => line.replace(/<\/?em>/g, '') !== '')
  if (lines.length === 0) return undefined
  const highlighted = lines.findIndex((line) => line.includes('<em>'))
  const start = highlighted >= 0 ? highlighted : 0
  return lines.slice(start, start + 2).join('\n')
}

/** `do_search_v2` 的歌曲页。 */
export function v2Tracks(data: any): MusicPage<Track> {
  const section = data?.body?.item_song ?? {}
  const items = tracks(section.items)
  const next = int(data?.meta?.nextpage) ?? -1
  return page(items, next > 0 && items.length > 0, int(section.total_num))
}

export const LEGACY_PAGE_SIZE = 20

/** `client_search_cp` 的歌曲（`t=0`）或歌词（`t=7`），老结构。 */
export function legacyTracks(data: any, lyrics: boolean): MusicPage<Track> {
  const section = (lyrics ? data?.lyric : data?.song) ?? {}
  const items = list(section.list).flatMap((item) => {
    const parsed = track(item)
    if (!parsed) return []
    // 老结构把文件 id 和试听片段放在 `file` 外面。
    const media = text(item.media_mid) ?? text(item.strMediaMid)
    if (media) parsed.context![TrackKey.mediaMID] = media
    const begin = int(item.preview?.trybegin)
    const end = int(item.preview?.tryend)
    if (begin !== undefined && end !== undefined && end > begin) parsed.context![TrackKey.trial] = `${begin},${end}`
    if (lyrics) {
      const match = lyricMatch(item)
      if (match) parsed.context![TrackKey.lyricMatch] = match
    }
    return [parsed]
  })
  const total = int(section.totalnum) ?? 0
  const current = int(section.curpage) ?? 1
  const size = Math.max(int(section.curnum) ?? 0, items.length)
  return page(items, items.length > 0 && (current - 1) * LEGACY_PAGE_SIZE + size < total, total)
}

export function page<Item>(items: Item[], hasMore: boolean, total?: number): MusicPage<Item> {
  return total === undefined ? { items, hasMore } : { items, hasMore, total }
}

// MARK: 评论

/** 网页的 emoji ↔ `[em]` 码表（common.js）。 */
const EMOJI_CODES = `400083:🌈 400100:🌙 400101:🌚 400104:🌝 400108:🌰 400116:🌹 400130:🍇 400131:🍈 400132:🍉 400133:🍊 400134:🍋
400135:🍌 400136:🍍 400137:🍎 400139:🍐 400140:🍑 400141:🍒 400142:🍓 400161:🍦 400162:🍧 400164:🍩 400165:🍪
400166:🍫 400167:🍬 400168:🍭 400169:🍮 400170:🍯 400171:🍰 400183:🍼 400184:🎀 400185:🎁 400186:🎂 400197:🎈
400198:🎉 400306:🐒 400323:🐣 400328:🐨 400333:🐭 400334:🐮 400335:🐯 400336:🐰 400337:🐱 400341:🐵 400342:🐶
400343:🐷 400344:🐸 400345:🐹 400347:🐻 400348:🐼 400349:🐽 400351:👀 400366:👆 400378:👈 400384:👉 400402:👌
400408:👍 400420:👏 400562:👻 400571:👿 400614:💌 400621:💓 400622:💔 400627:💙 400628:💚 400629:💛 400630:💜
400640:💦 400822:😀 400824:😂 400825:😃 400827:😅 400828:😆 400829:😇 400830:😈 400831:😉 400832:😊 400833:😋
400834:😌 400835:😍 400836:😎 400837:😏 400840:😒 400841:😓 400842:😔 400844:😖 400846:😘 400848:😚 400849:😛
400850:😜 400851:😝 400853:😟 400854:😠 400855:😡 400856:😢 400857:😣 400858:😤 400859:😥 400862:😨 400863:😩
400864:😪 400866:😬 400867:😭 400869:😯 400870:😰 400871:😱 400873:😳 400874:😴 400875:😵 400877:😷 400905:🙈
400906:🙉 400907:🙊 401062:☀️ 401066:☔ 401074:☺️ 401148:❤️ 401162:⭐ 401183:🤗 401184:🤔 401185:🙄 401186:🤐
401245:🦁 401261:🍿 401335:🌧 401914:🖕 401948:🙂 401949:🙃 402099:🤓 402104:🤘 402110:🤙 402135:🤞 402141:🤟
402148:🤡 402150:🤣 402151:🤤 402165:🤧 402166:🤨 402167:🤩 402168:🤪 402171:🤭 402173:🤯 402305:🥛 402306:🥜
402307:🥝 402314:🥤 402315:🥥 402323:🥭 402326:🥰 402327:🥳 402329:🥵 402330:🥶 402331:🥺 402346:🦊 402416:🧐
402548:🧡 402571:🧸 402646:✌`
const EMOJI = new Map(EMOJI_CODES.split(/\s+/).flatMap((entry) => {
  const at = entry.indexOf(':')
  return at > 0 ? [[entry.slice(0, at), entry.slice(at + 1)] as [string, string]] : []
}))

/** 转义的换行（存成 `\n` 文本）、HTML 实体和 `[em]e400822[/em]` 表情码；`[比心]` 这类 QQ 表情名原样。 */
export function commentText(content: string): string {
  let value = content.split('\\n').join('\n').split('\\r').join('')
  value = unescapeHTML(value).replace(/&#(x?)([0-9A-Fa-f]+);/g, (whole, hex: string, digits: string) => {
    const code = parseInt(digits, hex ? 16 : 10)
    try {
      return String.fromCodePoint(code)
    } catch {
      return whole
    }
  })
  if (value.includes('[em]')) value = value.replace(/\[em\]e(\d+)\[\/em\]/g, (_, code: string) => EMOJI.get(code) ?? '')
  return value.trim()
}

/** 一条评论；删除的（`State` 2）不要。在回复列表里（`rootID`），回复别的回复的写明回复谁。 */
export function comment(json: any, rootID?: string): MusicComment | undefined {
  const id = text(json?.CmId)
  if (!id || int(json.State) === 2) return undefined
  let body = commentText(str(json.Content) ?? '')
  const replied = list(json.RepliedComments)[0]
  if (rootID && replied && text(replied.CmId) !== rootID) {
    const nick = text(replied.Nick)
    if (nick) body = `回复 @${unescapeHTML(nick)}：${body}`
  }
  const images = [text(json.Pic), text(json.EmoPic)]
    .flatMap((value) => value?.split(',') ?? [])
    .flatMap((value) => httpsURL(value) ?? [])
  const isMember = text(json.VipIcon) !== undefined || list(json.VipUI?.iconlist).length > 0
  const trackTime = num(list(json.SongTsElems)[0]?.Ts)
  const replies = list(json.SubComments).flatMap((sub) => comment(sub) ?? [])
  return clean({
    id,
    authorName: unescapeHTML(text(json.Nick) ?? ''),
    authorAvatar: httpsURL(json.Avatar),
    isAuthorMember: isMember,
    text: body,
    imageURLs: images.length ? images : undefined,
    likeCount: int(json.PraiseNum) ?? 0,
    replyCount: int(json.ReplyCnt) ?? int(json.RplCnt) ?? 0,
    date: isoDate(json.PubTime),
    location: text(json.Location),
    replies: replies.length ? replies : undefined,
    trackTime,
  })
}

/** 评论翻页的位置：`page|seqNo|rankScore`，对 App 不透明。 */
export interface CommentCursor { page: number; seqNo: string; rankScore: string }

export function parseCommentCursor(value: string | undefined): CommentCursor {
  const parts = (value ?? '').split('|')
  const page = Number(parts[0])
  return { page: Number.isInteger(page) && page > 0 ? page : 0, seqNo: parts[1] ?? '', rankScore: parts[2] ?? '' }
}

export const commentCursorString = (cursor: CommentCursor) => `${cursor.page}|${cursor.seqNo}|${cursor.rankScore}`

/** 一页评论；有下一页时 `next` 是下一页的位置（页码 + 最后一条的 `SeqNo` / `RankScore`）。 */
export function commentPage(data: any, after: CommentCursor, rootID?: string): MusicCommentPage {
  const section = data?.CommentList ?? {}
  const raw = list(section.Comments)
  const comments = raw.flatMap((item) => comment(item, rootID) ?? [])
  let next: string | undefined
  const last = [...raw].reverse().find((item) => !isNull(item?.CmId))
  if (int(section.HasMore) === 1 && last) {
    next = commentCursorString({ page: after.page + 1, seqNo: str(last.SeqNo) ?? '', rankScore: str(last.RankScore) ?? '' })
  }
  // 回复列表只在第一页给总数（之后是 0）。
  const total = int(section.Total)
  return clean({ comments, total: total && total > 0 ? total : undefined, next })
}

// MARK: 其他

/** 有意思的标签（不是纯数字）；奖项（`species` 2）分开，一行一个。 */
export function songLabels(value: unknown): { labels: string[]; awards: string[] } {
  const labels: string[] = []
  const awards: string[] = []
  for (const label of list(value)) {
    const t = text(label?.tagTxt)
    if (!t || /^\d+$/.test(t)) continue
    if (int(label.species) === 2) awards.push(...t.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
    else labels.push(t.replace(/"/g, ''))
  }
  return { labels, awards }
}

/** `get_song_detail_yqq` 的 `info` 各块，按网页的顺序；简介另给。 */
export function songFacts(data: any): { facts: { title: string; value: string }[]; summary?: string } {
  const info = data?.info ?? {}
  const value = (key: string) => {
    const values = list(info[key]?.content).flatMap((item) => plain(item?.value) ?? [])
    return values.length ? values.join(' / ') : undefined
  }
  const facts = ([['流派', 'genre'], ['语种', 'lan'], ['唱片公司', 'company'], ['发行时间', 'pub_time']] as const)
    .flatMap(([title, key]) => {
      const v = value(key)
      return v ? [{ title, value: v }] : []
    })
  return { facts, summary: value('intro') }
}

/** 去掉值为 undefined 的字段，免得 JSON 里出现 null / 空键。 */
export function clean<T extends object>(value: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) if (value[key] === undefined) delete value[key]
  return value
}
