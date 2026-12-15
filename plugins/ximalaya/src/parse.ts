// JSON → 有声书模型（照 IUMusic 的 `XParse` 移植）。每个列表给同一个专辑起不同的字段名（`albumTitle` / `title`，
// `albumCoverPath` / `coverPath` / `cover` / `cover_path` …），一个解析器全收。
import type {
  AnchorProfile, AnchorRef, AudioEpisode, EpisodeStreamQuality, ListenRecord, Program, ProgramDetail, ProgramStatus,
} from '@iyt-source/protocol'
import { bool, cover, epochDate, htmlUnescaped, idOf, int, list, num, text } from './api.ts'

/** 任何列表里的一个节目（专辑）：首页、猜你喜欢、排行榜、订阅、主播的专辑、搜索结果。`fallback` 给不重复 id 的块（专辑页主信息）。 */
export function program(json: any, fallback?: string): Program | undefined {
  if (!json || typeof json !== 'object') return undefined
  const id = idOf(json.albumId) ?? idOf(json.id) ?? fallback
  const rawTitle = text(json.albumTitle) ?? text(json.title)
  if (!id || !rawTitle) return undefined
  const summary = text(json.intro) ?? text(json.description) ?? text(json.shortIntro)
  const subtitle = text(json.customTitle) ?? text(json.subTitle) ?? text(json.custom_title) ?? text(json.recommendReason)
  const category = text(json.categoryTitle) ?? text(json.category_title)
  const result: Program = {
    id,
    title: htmlUnescaped(stripHighlight(rawTitle)),
    status: status(json),
    isPaid: bool(json.isPaid) ?? bool(json.is_paid) ?? false,
    isMembersFree: isMembersFree(json),
  }
  if (subtitle) result.subtitle = htmlUnescaped(subtitle)
  const art = cover(text(json.albumCoverPath) ?? text(json.coverPath) ?? text(json.cover) ?? text(json.cover_path) ?? text(json.coverLarge))
  if (art) result.cover = art
  const anchor = anchorRef(json)
  if (anchor) result.anchor = anchor
  if (summary) result.summary = htmlUnescaped(summary)
  const episodeCount = int(json.albumTrackCount) ?? int(json.trackCount) ?? int(json.tracks)
  if (episodeCount !== undefined) result.episodeCount = episodeCount
  const playCount = int(json.albumPlayCount) ?? int(json.playCount) ?? int(json.play)
  if (playCount !== undefined) result.playCount = playCount
  if (category) result.category = category
  const latest = text(json.lastUpdateTrack) ?? text(json.lastUptrackTitle)
  if (latest) result.latestEpisodeTitle = latest
  return result
}

export function programs(value: unknown): Program[] {
  return list(value).map((json) => program(json)).filter((p): p is Program => p !== undefined)
}

/** `isFinished` 2 / `true` / `serialState` 2 / `tagStr` 完结：完结；1 / `false`：连载。 */
export function status(json: any): ProgramStatus {
  if (typeof json.isFinished === 'boolean') return json.isFinished ? 'finished' : 'ongoing'
  const code = int(json.isFinished) ?? int(json.serialState) ?? int(json.is_finished)
  if (code === 2) return 'finished'
  if (code === 1) return 'ongoing'
  return text(json.tagStr) === '完结' ? 'finished' : 'unknown'
}

/** 会员免费（VIP 免费）：列表有三种标法。 */
export function isMembersFree(json: any): boolean {
  return (int(json.vipType) ?? 0) > 0 || bool(json.isVipFree) === true || int(json.albumSubscript) === 2
    || int(json.subscriptInfo?.albumSubscriptValue) === 2
}

export function anchorRef(json: any): AnchorRef | undefined {
  const nested = json.anchor ?? {}
  const id = idOf(nested.anchorUid) ?? idOf(json.anchorId) ?? idOf(json.anchorUid) ?? idOf(json.uid)
    ?? anchorIDFromURL(text(json.anchorUrl))
  const name = text(nested.anchorNickName) ?? text(json.albumUserNickName) ?? text(json.anchorName) ?? text(json.nickname)
    ?? text(json.userName)
  return id && name ? { id, name } : undefined
}

/** `/zhubo/86341650` → `86341650`。 */
export function anchorIDFromURL(url: string | undefined): string | undefined {
  const last = url?.split('/').filter(Boolean).pop()
  return last && /^-?\d+$/.test(last) ? last : undefined
}

/** `album/v1/simple` 的 `albumPageMainInfo`。 */
export function programDetail(id: string, data: any): ProgramDetail {
  const info = data?.albumPageMainInfo ?? {}
  const parsed = program(info, id) ?? { id, title: text(info.albumTitle) ?? '', status: 'unknown', isPaid: false, isMembersFree: false }
  if (!parsed.anchor) {
    const anchorID = idOf(info.anchorUid)
    const name = text(info.anchorName)
    if (anchorID && name) parsed.anchor = { id: anchorID, name }
  }
  if (!parsed.summary) {
    const short = text(info.shortIntro)
    if (short) parsed.summary = htmlUnescaped(short)
  }
  const tags = list(info.tags).map((tag) => text(tag?.tagName) ?? text(tag)).filter((t): t is string => t !== undefined)
  const intro = text(info.detailRichIntro) ?? text(info.richIntro)
  const detail: ProgramDetail = {
    program: parsed,
    tags,
    isSubscribed: bool(info.isSubscribe) ?? false,
    isPurchased: bool(info.hasBuy) ?? false,
  }
  if (intro) detail.introduction = plainText(intro)
  const subscribers = int(info.subscribeCount)
  if (subscribers !== undefined) detail.subscriberCount = subscribers
  const updated = day(text(info.updateDate))
  if (updated) detail.updatedAt = updated
  const score = num(info.albumScore) ?? num(info.score)
  if (score !== undefined) detail.score = score
  return detail
}

/** 一集：`mobile/others/ca/album/track` 的列表项（没有 `orderNo`，集号由调用方按位置补），或搜索的声音结果。 */
export function episode(json: any, programFallback?: string): AudioEpisode | undefined {
  if (!json || typeof json !== 'object') return undefined
  const id = idOf(json.trackId) ?? idOf(json.id)
  const programID = idOf(json.albumId) ?? idOf(json.album_id) ?? programFallback
  const title = text(json.title)
  if (!id || !programID || !title) return undefined
  const isPaid = bool(json.isPaid) ?? bool(json.is_paid) ?? false
  const isFree = bool(json.isFree) ?? false
  const authorized = bool(json.isAuthorized) ?? (!isPaid || isFree)
  const result: AudioEpisode = {
    id,
    programID,
    title: htmlUnescaped(stripHighlight(title)),
    duration: num(json.duration) ?? 0,
    access: {
      isAuthorized: authorized,
      previewDuration: num(json.sampleDuration) ?? 0,
      isPaid,
      isUnavailable: bool(json.isHoldCopyright) === false,
    },
    isVideo: bool(json.isVideo) ?? false,
  }
  const programTitle = text(json.albumTitle) ?? text(json.album_title)
  if (programTitle) result.programTitle = htmlUnescaped(programTitle)
  const number = int(json.orderNo)
  if (number !== undefined) result.number = number
  const published = epochDate(num(json.createdAt) ?? num(json.created_at))
  if (published) result.publishedAt = published
  const plays = int(json.playtimes) ?? int(json.count_play)
  if (plays !== undefined) result.playCount = plays
  const art = cover(text(json.coverLarge) ?? text(json.coverMiddle) ?? text(json.album_cover_path) ?? text(json.cover_path))
  if (art) result.cover = art
  const anchorID = idOf(json.uid)
  const anchorName = text(json.nickname)
  if (anchorID && anchorName) result.anchor = { id: anchorID, name: anchorName }
  return result
}

/** `track/history/listen` 的一条（只要专辑的声音，删掉的不要）。 */
export function listenRecord(json: any): ListenRecord | undefined {
  if (!json || typeof json !== 'object') return undefined
  if ((int(json.type) ?? 1) !== 1 || bool(json.isDeleted) === true) return undefined
  const programID = idOf(json.itemId)
  const episodeID = idOf(json.childId)
  if (!programID || !episodeID) return undefined
  const prog: Program = {
    id: programID,
    title: htmlUnescaped(text(json.itemTitle) ?? ''),
    status: 'unknown',
    isPaid: bool(json.isPaid) ?? false,
    isMembersFree: isMembersFree(json),
  }
  const art = cover(text(json.itemSquareCoverUrl) ?? text(json.itemCoverUrl))
  if (art) prog.cover = art
  const anchorID = idOf(json.uid)
  const anchorName = text(json.userName)
  if (anchorID && anchorName) prog.anchor = { id: anchorID, name: anchorName }
  return {
    program: prog,
    episodeID,
    episodeTitle: htmlUnescaped(text(json.childTitle) ?? ''),
    position: num(json.breakSecond) ?? 0,
    duration: num(json.length) ?? 0,
    listenedAt: epochDate(num(json.endedAt) ?? num(json.startedAt)) ?? new Date().toISOString(),
    isVideo: bool(json.childIsVideo) ?? false,
  }
}

/** 主播：`user/basic` 的 data，或搜索的用户结果。 */
export function anchor(json: any): AnchorProfile | undefined {
  if (!json || typeof json !== 'object') return undefined
  const id = idOf(json.uid)
  const name = text(json.nickName) ?? text(json.nickname)
  if (!id || !name) return undefined
  const result: AnchorProfile = { id, name: stripHighlight(name) }
  const avatar = cover(text(json.cover) ?? text(json.smallPic) ?? text(json.logoPic))
  if (avatar) result.avatar = avatar
  const signature = text(json.personalSignature) ?? text(json.personDescribe) ?? text(json.intro)
  if (signature) result.signature = stripHighlight(signature)
  const followers = int(json.fansCount) ?? int(json.followers_counts)
  if (followers !== undefined) result.followerCount = followers
  return result
}

/** 搜索的高亮：`齐说<em>三体</em>`。 */
export function stripHighlight(value: string): string {
  return value.split('<em>').join('').split('</em>').join('')
}

/** `2026-07-18`（北京时间那天零点）。 */
export function day(value: string | undefined): string | undefined {
  const match = value ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null
  if (!match) return undefined
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00+08:00`)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/** 富文本简介转纯文本：块结尾换行，去标签，解实体，空行去掉，段间空一行。 */
export function plainText(html: string): string {
  let value = html
  for (const pattern of [/<br\s*\/?>/gi, /<\/p>/gi, /<\/div>/gi, /<\/h\d>/gi, /<\/li>/gi, /<\/blockquote>/gi]) {
    value = value.replace(pattern, '\n')
  }
  value = htmlUnescaped(value.replace(/<[^>]+>/g, ''))
  return value.split(/\r\n|[\n\r\u0085\u2028\u2029]/).map((line) => line.trim()).filter((line) => line !== '').join('\n\n')
}

// MARK: 音质（XimalayaStreamService）

/** `M4A_128` > `M4A_64` > `MP3_64` > `MP3_32` > `M4A_24`：码率 × 10，同码率 M4A 在前。认不出码率的（`128KMP3`、`32KMNAC`）排最后。 */
export function rank(type: string): number {
  const parts = type.split('_')
  return rateOf(type) * 10 + (parts[0] === 'M4A' ? 1 : 0)
}

/** `_` 后的码率；没有时 0。 */
function rateOf(type: string): number {
  const last = type.split('_').pop() ?? ''
  return /^\d+$/.test(last) ? Number(last) : 0
}

export function qualityOf(type: string): EpisodeStreamQuality {
  const rate = rateOf(type)
  return rate >= 128 ? 'high' : rate >= 64 ? 'standard' : 'low'
}

const QUALITY_ORDER: EpisodeStreamQuality[] = ['low', 'standard', 'high']

/** 不高于 `quality` 的最好的文件，同码率 M4A 先于 MP3；都更高时给最差的。 */
export function pickFile(files: any[], quality: EpisodeStreamQuality): any | undefined {
  const ranked = files.filter((file) => text(file?.url) !== undefined)
    .sort((a, b) => rank(text(b.type) ?? '') - rank(text(a.type) ?? ''))
  const limit = QUALITY_ORDER.indexOf(quality)
  return ranked.find((file) => QUALITY_ORDER.indexOf(qualityOf(text(file.type) ?? '')) <= limit) ?? ranked[ranked.length - 1]
}
