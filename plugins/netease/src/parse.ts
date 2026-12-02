// 各模块共用的解析（照 App 的 NEParse 和各 Service 里的静态解析，docs/netease-web/API.md §3）：
// 新（`ar` / `al` / `dt`）旧（`artists` / `album` / `duration`）两种歌曲结构和它们的权限、专辑、歌手、歌单、榜单、图片，
// 以及首页 block、搜索、评论、歌词、取流。
import type {
  Album, AlbumKind, Artist, ArtistRef, Artwork, AudioQuality, DiscoverContent, LyricsResponse, MusicComment,
  MusicSearchKind, MusicSearchResults, MusicSearchSuggestion, Playlist, StreamResult, Toplist, Track, TrackAccess,
  TrackStream,
} from '@iyt-source/protocol'
import { AUDIO_QUALITIES } from '@iyt-source/protocol'
import { lyricsResponse, parseWordTimedLeading } from '@iyt-source/kit'
import { compact, idOf, int, isNull, list, num, str, text } from './json.ts'
import { httpsURL } from './session.ts'

/** 图片可以要任意尺寸（`?param=<w>y<h>`）；这几个是会要的。 */
export const ARTWORK_SIZES = [120, 300, 500, 800, 1200]

/** `Track.context` 的键：`fee` 0 免费，1 会员，4 购买专辑，8 免费到极高。 */
export const TRACK_FEE = 'fee'
/** `Playlist.context` 的键：`specialType` 5 是账号的「我喜欢」。 */
export const PLAYLIST_SPECIAL_TYPE = 'specialType'
export const PLAYLIST_CREATOR_ID = 'creatorID'
export const LIKED_SPECIAL_TYPE = '5'

// MARK: 音质

export function rank(quality: AudioQuality): number {
  return AUDIO_QUALITIES.indexOf(quality)
}

export function sortQualities(qualities: Iterable<AudioQuality>): AudioQuality[] {
  return [...new Set(qualities)].sort((a, b) => rank(a) - rank(b))
}

/** 接口的音质档位（API.md §5，照 App 的 NetEaseLevel），从低到高；`higher`（192k）算标准。 */
export const LEVELS: { level: string; quality: AudioQuality }[] = [
  { level: 'standard', quality: 'standard' }, { level: 'exhigh', quality: 'high' }, { level: 'lossless', quality: 'lossless' },
  { level: 'hires', quality: 'hiRes' }, { level: 'jyeffect', quality: 'hiResSurround' }, { level: 'sky', quality: 'spatial' },
  { level: 'dolby', quality: 'spatialMultichannel' }, { level: 'jymaster', quality: 'master' },
]

/** `song/music/detail/get` 里同一组文件的键；`vi`（Audio Vivid）苹果平台解不了。 */
export const DETAIL_KEYS: { key: string; quality: AudioQuality }[] = [
  { key: 'l', quality: 'standard' }, { key: 'h', quality: 'high' }, { key: 'sq', quality: 'lossless' },
  { key: 'hr', quality: 'hiRes' }, { key: 'je', quality: 'hiResSurround' }, { key: 'sk', quality: 'spatial' },
  { key: 'db', quality: 'spatialMultichannel' }, { key: 'jm', quality: 'master' },
]

/** 源提供的音质，升序（manifest 的 `qualities`）。 */
export const OFFERED_QUALITIES = sortQualities(LEVELS.map((entry) => entry.quality))

export function qualityOfLevel(level: string | undefined): AudioQuality | undefined {
  if (!level) return undefined
  if (level === 'higher') return 'standard'
  return LEVELS.find((entry) => entry.level === level)?.quality
}

/** 要请求的档位；服务端会降到歌曲和账号有的最好一档。 */
export function levelOf(quality: AudioQuality): string {
  return LEVELS.find((entry) => entry.quality === quality)?.level ?? (rank(quality) > rank('standard') ? 'exhigh' : 'standard')
}

/** `song/music/detail/get` 的 `data`：歌曲每一档有文件的音质。 */
export function detailQualities(data: any): AudioQuality[] {
  return sortQualities(DETAIL_KEYS.filter(({ key }) => (int(data?.[key]?.br) ?? 0) > 0).map(({ quality }) => quality))
}

// MARK: 图片

/** 封面、头像：任意尺寸 `?param=<n>y<n>`。 */
export function squareArtwork(value: unknown): Artwork | undefined {
  const url = httpsURL(value)
  if (!url) return undefined
  return { template: `${url.split('?', 1)[0]}?param={size}y{size}`, sizes: ARTWORK_SIZES }
}

/** 横幅：一个 16:9 尺寸。 */
export function wideArtwork(value: unknown, width = 1280): Artwork | undefined {
  const url = httpsURL(value)
  if (!url) return undefined
  return { template: `${url.split('?', 1)[0]}?param=${width}y${Math.floor((width * 9) / 16)}` }
}

// MARK: 日期

/** 1970 起的毫秒（或秒），或 `yyyy-MM-dd`（北京时间）。 */
export function parseDate(value: unknown): Date | undefined {
  const n = num(value)
  if (n !== undefined && n > 0) return new Date(n > 1e11 ? n : n * 1000)
  const raw = text(value)
  const match = raw && /^(\d{4}-\d{2}-\d{2})/.exec(raw)
  if (!match) return undefined
  const date = new Date(`${match[1]}T00:00:00+08:00`)
  return Number.isNaN(date.getTime()) ? undefined : date
}

/** 北京时间的 `yyyy-MM-dd`。 */
export function dayString(date: Date): string {
  return new Date(date.getTime() + 8 * 3600_000).toISOString().slice(0, 10)
}

const iso = (date: Date | undefined) => date?.toISOString()

// MARK: 歌曲

/**
 * 带权限的歌曲：权限另给（同一个列表的 `privileges[]`）、内嵌为 `privilege`，或首页行的 `songPrivilege`。
 * 没有 id 时 undefined。
 */
export function track(json: any, privilege?: any): Track | undefined {
  if (!json || typeof json !== 'object') return undefined
  for (const key of ['songData', 'song', 'simpleSongData']) {
    if (!isNull(json[key]) && isNull(json.id)) return track(json[key], privilege ?? json.songPrivilege)
  }
  const id = idOf(json.id)
  const name = text(json.name)
  if (!id || !name) return undefined
  const rights = !isNull(privilege) ? privilege : json.privilege
  const artists = compact(list(isNull(json.ar) ? json.artists : json.ar), artistRef)
  const albumJSON = isNull(json.al) ? json.album : json.al
  const albumID = idOf(albumJSON?.id)
  const [title, subtitle] = titles(json, name)
  const mv = idOf(json.mv) ?? idOf(json.mvid)
  const context: Record<string, string> = {}
  const fee = int(json.fee) ?? int(rights?.fee)
  if (fee !== undefined) context[TRACK_FEE] = String(fee)
  const result: Track = {
    id,
    title,
    subtitle,
    artists,
    album: albumID ? prune({ id: albumID, name: text(albumJSON.name) ?? '', artwork: squareArtwork(albumJSON.picUrl) }) : undefined,
    duration: (int(json.dt) ?? int(json.duration) ?? 0) / 1000,
    qualities: qualities(json, rights),
    access: access(json, rights),
    musicVideoID: mv,
    context,
  }
  return prune(result)
}

/** 列表的歌曲和旁边的 `privileges`，按 id 配对（顺序一般一样，但不总是）。 */
export function tracks(songs: unknown, privileges: unknown): Track[] {
  const byID = new Map<string, any>()
  for (const privilege of list(privileges)) {
    const id = idOf(privilege?.id)
    if (id && !byID.has(id)) byID.set(id, privilege)
  }
  return compact(list(songs), (song) => {
    const id = idOf(song?.id)
    return track(song, id ? byID.get(id) : undefined)
  })
}

/** 「晴天」+「(深情版)」这样拆开的标题；否则名字和它的别名或译名。 */
export function titles(json: any, name: string): [string, string | undefined] {
  const main = text(json.mainTitle)
  const additional = text(json.additionalTitle)
  if (main && additional) return [main, additional]
  const alias = text(list(isNull(json.alia) ? json.alias : json.alia)[0])
  return [name, alias ?? text(list(json.tns)[0]) ?? text(list(json.transNames)[0])]
}

/** 目录里的文件（`l` / `m` / `h` / `sq` / `hr`），加上权限里的最高档；中间的档位只有 `song/music/detail/get` 知道。 */
export function qualities(json: any, privilege: any): AudioQuality[] {
  const result = new Set<AudioQuality>()
  const has = (key: string) => (int(json?.[key]?.br) ?? 0) > 0 || (int(json?.[key]?.bitrate) ?? 0) > 0
  if (has('l') || has('m') || has('lMusic') || has('bMusic')) result.add('standard')
  if (has('h') || has('hMusic')) result.add('high')
  if (has('sq') || has('sqMusic')) result.add('lossless')
  if (has('hr') || has('hrMusic')) result.add('hiRes')
  const best = qualityOfLevel(text(privilege?.playMaxBrLevel) ?? text(privilege?.maxBrLevel))
  if (best) {
    result.add(best)
    // 有更高档位的，下面的普通档位都有。
    for (const quality of ['standard', 'high', 'lossless'] as AudioQuality[]) if (rank(best) > rank(quality)) result.add(quality)
  }
  if (result.size === 0) result.add('standard')
  return sortQualities(result)
}

/**
 * 权限（API.md §3.1）：`st` < 0 是下架，`pl` 0 不能完整播放；`fee` 1 会员，4 购买。没有权限信息时当能播。
 */
export function access(json: any, privilege: any): TrackAccess {
  const fee = int(privilege?.fee) ?? int(json?.fee) ?? 0
  if (isNull(privilege)) return { isPlayable: true, isPreviewOnly: false, isMembersOnly: fee === 1, isUnavailable: false }
  const state = int(privilege.st) ?? 0
  const playable = (int(privilege.pl) ?? 0) > 0 && state >= 0
  const preview = !playable && state >= 0 && (fee === 1 || fee === 4)
  return {
    isPlayable: playable, isPreviewOnly: preview, isMembersOnly: fee === 1, isUnavailable: !playable && !preview,
    requiresPurchase: fee === 4 && !playable,
  }
}

export function artistRef(json: any): ArtistRef | undefined {
  const name = text(json?.name)
  if (!name) return undefined
  return { id: idOf(json.id) ?? name, name }
}

export function artist(json: any): Artist | undefined {
  const id = idOf(json?.id)
  const name = text(json?.name)
  if (!id || !name) return undefined
  const picture = text(json.picUrl) ?? text(json.img1v1Url) ?? text(json.avatar) ?? text(json.cover)
  return prune({
    id, name, artwork: squareArtwork(picture), fanCount: int(json.fansCount) ?? int(json.followedCount), summary: text(json.briefDesc),
  })
}

export function album(json: any): Album | undefined {
  const id = idOf(json?.id)
  const name = text(json?.name)
  if (!id || !name) return undefined
  let artists = compact(list(json.artists), artistRef)
  if (artists.length === 0) {
    const single = artistRef(json.artist)
    if (single) artists = [single]
  }
  const date = parseDate(json.publishTime)
  return prune({
    id, title: name, artists,
    artwork: squareArtwork(text(json.picUrl) ?? text(json.blurPicUrl)),
    releaseDate: date ? dayString(date) : undefined,
    trackCount: int(json.size),
    company: text(json.company),
    summary: text(json.description),
    kind: albumKind(text(json.type), text(json.subType)),
  })
}

/** 「Single」单曲，「EP/Single」/「EP」EP，现场录音（`subType` 现场版）live，其余专辑。 */
export function albumKind(type: string | undefined, subType: string | undefined): AlbumKind | undefined {
  if (!type) return undefined
  if (type.toUpperCase().includes('EP')) return 'ep'
  if (type.toLowerCase() === 'single') return 'single'
  if (subType?.includes('现场') || subType?.toLowerCase().includes('live')) return 'live'
  return 'album'
}

/** 专辑碟号：「01」「1」「CD2」→ 1、1、2。 */
export function disc(value: unknown): number {
  const digits = (text(value) ?? '').replace(/\D/g, '')
  const n = Number(digits)
  return digits !== '' && n > 0 ? n : 1
}

/** 任一列表里的歌单：歌单页（`coverImgUrl`、`creator{}`）或推荐卡片（`picUrl`、`copywriter`）。`userID` 标出账号自己的。 */
export function playlist(json: any, userID?: string): Playlist | undefined {
  const id = idOf(json?.id)
  const name = text(json?.name)
  if (!id || !name) return undefined
  const creator = json.creator ?? {}
  const creatorID = idOf(creator.userId) ?? idOf(json.userId)
  const context: Record<string, string> = {}
  const special = int(json.specialType)
  if (special !== undefined) context[PLAYLIST_SPECIAL_TYPE] = String(special)
  if (creatorID) context[PLAYLIST_CREATOR_ID] = creatorID
  const tags = compact(list(json.tags), text)
  return prune({
    id, title: name,
    artwork: squareArtwork(text(json.coverImgUrl) ?? text(json.picUrl)),
    creatorName: text(creator.nickname),
    creatorAvatar: httpsURL(creator.avatarUrl),
    playCount: int(json.playCount) ?? int(json.playcount),
    favoriteCount: int(json.subscribedCount) ?? int(json.bookCount),
    trackCount: int(json.trackCount),
    summary: text(json.description) ?? text(json.copywriter),
    tags: tags.length > 0 ? tags : undefined,
    updatedAt: iso(parseDate(json.trackNumberUpdateTime) ?? parseDate(json.updateTime)),
    isOwned: userID !== undefined && creatorID === userID,
    context,
  })
}

export function isLikedPlaylist(playlist: Playlist): boolean {
  return playlist.isOwned === true && playlist.context?.[PLAYLIST_SPECIAL_TYPE] === LIKED_SPECIAL_TYPE
}

/** `toplist/detail/v2` 里的一个榜；前几首写成「歌名 - 歌手」。 */
export function toplist(json: any): Toplist | undefined {
  const id = idOf(json?.id)
  const name = text(json?.name)
  if (!id || !name) return undefined
  const preview = compact(list(json.tracks), (entry) => {
    const title = text(entry?.first)
    if (!title) return undefined
    const second = text(entry.second)
    return second ? `${title} - ${second}` : title
  })
  return prune({
    id, title: name, artwork: squareArtwork(text(json.coverImgUrl) ?? text(json.coverUrl)),
    updateText: text(json.updateFrequency), preview, summary: text(json.description),
  })
}

/** `toplist/detail/v2` 的分组（官方榜、精选榜、曲风榜…）；第一组和后面的重复，重复的留在后面的组里。 */
export function toplistGroups(data: any): { title: string; toplists: Toplist[] }[] {
  const groups = compact(list(data?.data), (group) => {
    const name = text(group?.name)
    if (!name) return undefined
    const lists = compact(list(group.list).filter((entry) => text(entry?.targetType) !== 'ALBUM'), toplist)
    return lists.length > 0 ? { title: name, toplists: lists } : undefined
  })
  const seen = new Set<string>()
  return groups.reverse()
    .map((group) => ({ title: group.title, toplists: group.toplists.filter((entry) => !seen.has(entry.id) && (seen.add(entry.id), true)) }))
    .reverse()
    .filter((group) => group.toplists.length > 0)
}

/** `playlist/catalogue`：按组（语种、风格、场景…）的分类；分类 id 就是名字。 */
export function playlistCategories(data: any): { name: string; categories: { id: string; name: string }[] }[] {
  const names = data?.categories && typeof data.categories === 'object' ? data.categories as Record<string, unknown> : {}
  return compact(Object.keys(names).sort((a, b) => (Number(a) || 0) - (Number(b) || 0)), (key) => {
    const title = text(names[key])
    if (!title) return undefined
    const categories = compact(list(data.sub).filter((sub) => int(sub?.category) === Number(key)), (sub) => {
      const name = text(sub?.name)
      return name ? { id: name, name } : undefined
    })
    return categories.length > 0 ? { name: title, categories } : undefined
  })
}

// MARK: 首页 block

export interface Block {
  code: string
  title: string
  content: DiscoverContent
}

/** 推荐歌单那一行在上面单独放，算法歌单（私人雷达…）进「为你推荐」。 */
export const ROWS_ELSEWHERE = new Set(['HOMEPAGE_BLOCK_PLAYLIST_RCMD', 'HOMEPAGE_BLOCK_MGC_PLAYLIST'])
const KEPT_BLOCKS = new Set(['HOMEPAGE_BLOCK_PLAYLIST_RCMD', 'HOMEPAGE_BLOCK_STYLE_RCMD', 'HOMEPAGE_BLOCK_MGC_PLAYLIST', 'HOMEPAGE_BLOCK_OFFICIAL_PLAYLIST'])

export function blockPlaylists(block: Block): Playlist[] {
  return 'playlists' in block.content ? block.content.playlists : []
}

/** 算法歌单（私人雷达…）。 */
export function generatedPlaylists(blocks: Block[]): Playlist[] {
  return blocks.filter((block) => block.code === 'HOMEPAGE_BLOCK_MGC_PLAYLIST').flatMap(blockPlaylists)
}

/** 首页的歌单和歌曲 block（API.md §2）；播客、banner、新歌新碟（下面有自己的行）不要。 */
export function blocks(data: any): Block[] {
  return compact(list(data?.data?.blocks), (block): Block | undefined => {
    const code = text(block?.blockCode)
    if (!code || !KEPT_BLOCKS.has(code)) return undefined
    const ui = block.uiElement ?? {}
    const title = text(ui.subTitle?.title) ?? text(ui.mainTitle?.title) ?? ''
    const resources = list(block.creatives).flatMap((creative) => list(creative?.resources))
    const playlists = compact(resources.filter((resource) => text(resource?.resourceType) === 'list'), blockPlaylist)
    const songs = compact(resources.filter((resource) => text(resource?.resourceType) === 'song'),
      (resource) => track(resource.resourceExtInfo?.songData, resource.resourceExtInfo?.songPrivilege))
    if (songs.length > 0) return { code, title, content: { tracks: songs } }
    if (playlists.length > 0) return { code, title, content: { playlists } }
    return undefined
  })
}

export function blockPlaylist(resource: any): Playlist | undefined {
  const id = idOf(resource?.resourceId)
  const title = text(resource?.uiElement?.mainTitle?.title)
  if (!id || !title) return undefined
  const ext = resource.resourceExtInfo ?? {}
  const special = int(ext.specialType)
  const tags = compact(list(resource.uiElement?.labelTexts), text)
  return prune({
    id, title, artwork: squareArtwork(resource.uiElement?.image?.imageUrl), playCount: int(ext.playCount),
    tags: tags.length > 0 ? tags : undefined,
    context: special !== undefined ? { [PLAYLIST_SPECIAL_TYPE]: String(special) } : undefined,
  })
}

// MARK: 搜索

/** `cloudsearch/pc` 的 `type`：1 歌曲，100 歌手，10 专辑，1000 歌单，1006 歌词。 */
export const SEARCH_TYPES: Record<MusicSearchKind, number> = { tracks: 1, artists: 100, albums: 10, playlists: 1000, lyrics: 1006 }

/** 联想：关键词（`search/suggest/keyword`，拼音也行），然后按 id 的歌曲、歌手、专辑（`search/suggest/web`）。 */
export function suggestions(keywords: any, items: any): MusicSearchSuggestion[] {
  const result: MusicSearchSuggestion[] = compact(list(keywords?.result?.allMatch), (match) => {
    const keyword = text(match?.keyword)
    return keyword ? { kind: 'keyword' as const, text: keyword } : undefined
  })
  const found = items?.result ?? {}
  const kinds: [string, MusicSearchSuggestion['kind']][] = [['songs', 'track'], ['artists', 'artist'], ['albums', 'album']]
  for (const [key, kind] of kinds) {
    for (const item of list(found[key])) {
      const id = idOf(item?.id)
      const name = text(item?.name)
      if (!id || !name) continue
      const artistName = text(list(item.artists)[0]?.name) ?? text(item.artist?.name)
      result.push({ kind, text: kind === 'artist' ? name : artistName ? `${name} - ${artistName}` : name, id })
    }
  }
  return result
}

export function searchResults(result: any, kind: MusicSearchKind, offset: number): MusicSearchResults {
  function page<Item>(listKey: string, countKey: string, parse: (json: any) => Item | undefined) {
    const items = compact(list(result?.[listKey]), parse)
    const total = int(result?.[countKey])
    return prune({ items, hasMore: items.length > 0 && (total !== undefined ? offset + items.length < total : false), total })
  }
  switch (kind) {
    case 'tracks': return { tracks: page('songs', 'songCount', (json) => track(json)) }
    case 'artists': return { artists: page('artists', 'artistCount', artist) }
    case 'albums': return { albums: page('albums', 'albumCount', album) }
    case 'playlists': return { playlists: page('playlists', 'playlistCount', (json) => playlist(json)) }
    case 'lyrics': return { lyrics: page('songs', 'songCount', lyricMatch) }
  }
}

/** 按歌词搜到的歌：匹配的那句（`<b>…</b>` 标出）当副标题。 */
export function lyricMatch(json: any): Track | undefined {
  const result = track(json)
  if (!result) return undefined
  const lines = compact(list(json.lyrics), text)
  const line = lines.find((entry) => entry.includes('<b>')) ?? lines[0]
  if (line) result.subtitle = line.replaceAll('<b>', '').replaceAll('</b>', '')
  return result
}

// MARK: 评论

/** 评论线程 id：前缀加资源 id；榜单就是歌单。 */
export function threadID(target: { track: Track } | { album: Album } | { playlist: Playlist } | { toplist: Toplist }): string {
  if ('track' in target) return `R_SO_4_${target.track.id}`
  if ('album' in target) return `R_AL_3_${target.album.id}`
  if ('playlist' in target) return `A_PL_0_${target.playlist.id}`
  return `A_PL_0_${target.toplist.id}`
}

export function comment(json: any): MusicComment | undefined {
  const id = idOf(json?.commentId)
  if (!id) return undefined
  const user = json.user ?? {}
  const isMember = !isNull(user.vipRights?.associator) || !isNull(user.vipRights?.redplus)
  const images = compact(list(json.pictures), (picture) => httpsURL(text(picture?.originUrl) ?? text(picture?.picUrl)))
  return prune({
    id,
    authorName: text(user.nickname) ?? '',
    authorAvatar: httpsURL(user.avatarUrl),
    isAuthorMember: isMember,
    text: str(json.content) ?? '',
    imageURLs: images.length > 0 ? images : undefined,
    likeCount: int(json.likedCount) ?? 0,
    replyCount: int(json.showFloorComment?.replyCount) ?? int(json.replyCount) ?? 0,
    date: iso(parseDate(json.time)),
    location: text(json.ipLocation?.location),
  })
}

// MARK: 歌词

/**
 * `song/lyric/v1`（API.md §6）：逐行的 `lrc`（没有时把逐字的 `yrc` 去掉字的时间当逐行），有逐字的 `yrc` 时再给逐字的
 * `lines`（时间在字前的格式，翻译 / 罗马音用逐字的那份 `ytlrc` / `yromalrc`，没有时用逐行的），同 `NetEaseLyricsService`；
 * 开头 JSON 行的制作人员改成普通行。
 */
export function lyrics(data: any): LyricsResponse {
  const lrcText = text(data?.lrc?.lyric)
  const yrcText = text(data?.yrc?.lyric)
  let lrc = lrcText ? plainCredits(lrcText) : ''
  if (!hasTimedLine(lrc) && yrcText) lrc = yrcToLrc(yrcText)
  const words = yrcText ? parseWordTimedLeading(plainCredits(yrcText, true)) : []
  const timed = words.some((line) => line.words?.length)
  const pick = (wordKey: string, lineKey: string) => {
    const value = (timed ? text(data?.[wordKey]?.lyric) : undefined) ?? text(data?.[lineKey]?.lyric)
    return value && hasTimedLine(value) ? value : undefined
  }
  return lyricsResponse({ lrc, words: timed ? words : undefined, translation: pick('ytlrc', 'tlyric'), romanization: pick('yromalrc', 'romalrc') })
}

function hasTimedLine(value: string): boolean {
  return /\[\d+:\d+/.test(value)
}

function lrcTime(milliseconds: number): string {
  const seconds = milliseconds / 1000
  const minutes = Math.floor(seconds / 60)
  return `[${String(minutes).padStart(2, '0')}:${(seconds - minutes * 60).toFixed(3).padStart(6, '0')}]`
}

/** 开头的制作人员是 JSON 行（`{"t":ms,"c":[{"tx":"作词: "},{"tx":"唐恬"}]}`）：改成 LRC 行，逐字歌词里改成逐字格式的行。 */
export function plainCredits(value: string, wordTimed = false): string {
  if (!value.includes('{"t"')) return value
  return value.split(/\r?\n/).map((line) => {
    if (!line.startsWith('{')) return line
    try {
      const json = JSON.parse(line)
      const time = int(json?.t)
      if (time === undefined) return line
      const content = list(json.c).map((part) => str(part?.tx) ?? '').join('').trim()
      return wordTimed ? `[${time},0]${content}` : lrcTime(time) + content
    } catch {
      return line
    }
  }).join('\n')
}

/** 逐字歌词（`[行开始ms,时长ms](字开始,时长,0)字…`）→ 逐行 LRC。 */
export function yrcToLrc(value: string): string {
  return plainCredits(value).split(/\r?\n/).map((line) => {
    const match = /^\[(\d+),\d+\](.*)$/.exec(line)
    if (!match) return line
    return lrcTime(Number(match[1])) + match[2].replace(/\(\d+,\d+(?:,\d+)?\)/g, '')
  }).join('\n')
}

// MARK: 取流

/** 地址的默认寿命（响应没有 `expi` 时）：20 分钟。 */
export const DEFAULT_LIFETIME = 1200

/** 拿到的文件：它的档位当音质，试听片段的区间当 `previewRange`。 */
export function stream(item: any, trackID: string, now: Date): TrackStream | undefined {
  const url = text(item?.url)
  if (!url) return undefined
  const trial = item.freeTrialInfo
  let preview: [number, number] | undefined
  if (!isNull(trial)) {
    const start = num(trial.start)
    const end = num(trial.end)
    if (start !== undefined && end !== undefined && end > start) preview = [start, end]
  }
  const expi = num(item.expi)
  const lifetime = expi !== undefined && expi > 0 ? expi : DEFAULT_LIFETIME
  return prune({
    trackID, url,
    quality: preview ? 'preview' : qualityOfLevel(text(item.level)) ?? 'standard',
    expiresAt: new Date(now.getTime() + lifetime * 1000).toISOString(),
    previewRange: preview,
  })
}

/** 没拿到地址的原因。 */
export function unavailable(track: Track, item: any, loggedIn: boolean): StreamResult {
  // 404：没有版权（下架、地区），权限里负的 `st` 也这么说。
  if (int(item?.code) === 404 || (track.access.isUnavailable && !track.access.requiresPurchase)) {
    return { unavailable: 'notAvailable', message: '暂无版权' }
  }
  if (!loggedIn) return { unavailable: 'requiresLogin' }
  if (track.access.requiresPurchase) return { unavailable: 'notAvailable', message: '需要购买专辑' }
  if (track.access.isMembersOnly) return { unavailable: 'requiresMembership' }
  return { unavailable: 'notAvailable', message: '这首歌暂时无法播放' }
}

// MARK: 听歌记录

/** 客户端的播放日志（`feedback/weblog`）：听到（快）结尾是 `playend`，切走是 `ui`。 */
export function listenLogs(track: Track, playedSeconds: number): string {
  const seconds = Math.max(0, Math.round(playedSeconds))
  const finished = track.duration > 0 && playedSeconds >= track.duration - 3
  return JSON.stringify([{
    action: 'play',
    json: {
      id: Number(track.id), type: 'song', time: seconds, end: finished ? 'playend' : 'ui', source: 'list', sourceId: '',
      wifi: 0, download: 0, mainsite: 1, content: '',
    },
  }])
}

// MARK: 工具

/** 去掉值为 undefined 的键。 */
export function prune<T extends object>(value: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) if (value[key] === undefined) delete value[key]
  return value
}
