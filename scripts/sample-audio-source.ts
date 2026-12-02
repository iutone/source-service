// 样例音频源：一个音乐源、一个有声书源，fixtures 用（packages/protocol/fixtures 的 audio-*）。

import type { AudioEpisode, Program, Track } from '@iyt-source/protocol'
import type { AudiobookSourcePlugin, MusicSourcePlugin } from '@iyt-source/kit'

const artwork = { template: 'https://img.example.com/cover/{size}/a1.jpg', sizes: [150, 300, 800] }
const access = { isPlayable: true, isPreviewOnly: false, isMembersOnly: false, isUnavailable: false }

const track = (n: number, extra: Partial<Track> = {}): Track => ({
  id: `t${n}`, title: `示例歌曲 ${n}`, artists: [{ id: 'ar1', name: '示例歌手' }],
  album: { id: 'al1', name: '示例专辑', artwork }, duration: 180 + n, qualities: ['standard', 'high', 'lossless'], access,
  context: { mid: `mid${n}` }, ...extra,
})
const tracks = [track(1), track(2, { subtitle: 'Live', access: { ...access, isMembersOnly: true } }), track(3, { access: { ...access, isPlayable: false, isUnavailable: true } })]
const playlist = { id: 'p1', title: '示例歌单', artwork, creatorName: '示例用户', playCount: 12000, trackCount: 3, tags: ['流行'], updatedAt: '2026-11-20T08:00:00.000Z' }
const album = { id: 'al1', title: '示例专辑', artists: [{ id: 'ar1', name: '示例歌手' }], artwork, releaseDate: '2026-10-01', trackCount: 3, kind: 'album' as const }
const artist = { id: 'ar1', name: '示例歌手', artwork, fanCount: 5000 }
const toplist = { id: 'top1', title: '飙升榜', artwork, updateText: '每日更新', period: '2026-11-28', preview: ['示例歌曲 1 - 示例歌手'] }

export function createSampleMusicSource(): MusicSourcePlugin {
  return {
    kind: 'music',
    info: { name: '示例音乐', brand: { tint: '#E03C3C' } },
    account: { methods: ['qr'], requiredFor: 'play', state: async () => ({ loggedIn: false }), logout: async () => {} },
    discover: {
      home: async () => [
        { id: 'daily', title: '为你推荐', content: { shortcuts: [{ target: { playlist }, role: 'daily', badge: '每日' }] } },
        { id: 'playlists', title: '推荐歌单', content: { playlists: [playlist] }, more: 'recommendedPlaylists' },
        { id: 'new', title: '新歌', content: { tracks }, more: 'newTracks' },
      ],
      toplists: async () => [{ title: '官方榜', toplists: [toplist] }],
      playlistCategories: async () => [{ name: '风格', categories: [{ id: 'pop', name: '流行' }] }],
      playlists: async (_category, page) => ({ items: [playlist], hasMore: page < 2 }),
      newReleaseRegions: async () => [{ id: 'cn', name: '华语' }],
      newTracks: async () => tracks,
      newAlbums: async () => ({ items: [album], hasMore: false }),
      artistFilters: async () => [{ name: 'area', categories: [{ id: 'cn', name: '华语' }] }],
      artists: async () => ({ items: [artist], hasMore: false, total: 1 }),
    },
    catalog: {
      playlist: async () => ({ header: playlist, tracks, totalCount: 3 }),
      album: async () => ({ album, discs: [{ number: 1, tracks }], typeName: '录音室专辑', featuredTrackIDs: ['t1'] }),
      otherAlbums: async () => [album],
      toplist: async (_id, period) => ({ header: { ...toplist, period: period ?? toplist.period }, tracks }),
      toplistPeriods: async () => ['2026-11-28', '2026-11-27'],
      artist: async () => ({ artist, topTracks: tracks, albums: [album], similar: [], trackCount: 3, albumCount: 1 }),
      artistTracks: async (_id, _order, page) => ({ items: tracks, hasMore: page < 2, total: 6 }),
      artistAlbums: async () => ({ items: [album], hasMore: false }),
      tracks: async (input) => input.map((t) => ({ ...tracks[0], ...t })),
      similarTracks: async () => tracks.slice(0, 2),
      trackDetail: async (t) => ({ track: t, facts: [{ title: '发行时间', value: '2026-10-01' }] }),
    },
    search: {
      kinds: ['tracks', 'artists', 'albums', 'playlists'],
      hotKeywords: async () => ['示例'],
      suggestions: async (text) => [{ kind: 'keyword', text: `${text}歌` }, { kind: 'track', text: '示例歌曲 1', id: 't1' }],
      search: async (_keyword, kind, page) => {
        if (kind === 'artists') return { artists: { items: [artist], hasMore: false } }
        if (kind === 'albums') return { albums: { items: [album], hasMore: false } }
        if (kind === 'playlists') return { playlists: { items: [playlist], hasMore: false } }
        return { tracks: { items: tracks, hasMore: page < 3, total: 9 } }
      },
    },
    stream: {
      qualities: ['standard', 'high', 'lossless'],
      maximumQuality: async () => 'high',
      streams: async (input, quality) => input.map((t) => {
        if (t.access.isUnavailable) return { unavailable: 'notAvailable' as const, message: '版权原因不能播放' }
        if (t.access.isMembersOnly) return { stream: { trackID: t.id, url: `https://cdn.example.com/preview/${t.id}.mp3`, quality: 'preview' as const, previewRange: [30, 60] as [number, number] } }
        return { stream: { trackID: t.id, url: `https://cdn.example.com/${t.id}.mp3`, quality, expiresAt: '2026-11-29T12:00:00.000Z' } }
      }),
    },
    lyrics: {
      lyrics: async (t) => t.id === 't2'
        ? {
            lrc: '[00:05.00]逐字',
            lines: [{ start: 5, duration: 2, text: '逐字', words: [{ text: '逐', start: 5, duration: 1 }, { text: '字', start: 6, duration: 1 }], translation: 'Word by word' }],
          }
        : { lrc: '[00:00.00]示例歌曲\n[00:05.00]第一句', translation: '[00:05.00]The first line' },
    },
    recommend: {
      daily: async () => ({ header: { ...playlist, id: 'daily', title: '每日推荐' }, tracks }),
      radar: async (page) => ({ items: tracks, hasMore: page < 2 }),
    },
    radio: { featured: async () => [{ id: 'r1', title: '猜你喜欢', artwork }], next: async () => tracks.slice(0, 2) },
    library: {
      overview: async () => ({ likedTracks: { ...playlist, id: 'liked', title: '我喜欢', isOwned: true }, albumCount: 1, playlistCount: 2 }),
      likedTracks: async () => ({ header: { ...playlist, id: 'liked', title: '我喜欢', isOwned: true }, tracks }),
      createdPlaylists: async () => [{ ...playlist, isOwned: true }],
      favoritePlaylists: async () => ({ items: [playlist], hasMore: false }),
      favoriteAlbums: async () => ({ items: [album], hasMore: false }),
      followedArtists: async () => ({ items: [artist], hasMore: false }),
      likedStates: async (input) => Object.fromEntries(input.map((t) => [t.id, t.id === 't1'])),
      setLiked: async () => {},
    },
    listen: { report: async () => {} },
    comments: {
      comments: async (request) => ({
        comments: [{ id: 'c1', authorName: '听众', isAuthorMember: false, text: request.replyTo ? '回复' : '好听', likeCount: 3, replyCount: request.replyTo ? 0 : 1, date: '2026-11-20T08:00:00.000Z' }],
        total: 1,
      }),
    },
  }
}

const program: Program = {
  id: 'pg1', title: '示例有声书', cover: { template: 'https://img.example.com/book/{size}.jpg' }, anchor: { id: 'an1', name: '示例主播' },
  summary: '一本书', episodeCount: 120, playCount: 990000, status: 'ongoing', isPaid: false, isMembersFree: true, category: '小说',
}
const episode = (n: number): AudioEpisode => ({
  id: `ep${n}`, programID: 'pg1', programTitle: program.title, title: `第 ${n} 集`, duration: 1200, number: n,
  publishedAt: '2026-11-01T00:00:00.000Z', access: { isAuthorized: n < 3, previewDuration: n < 3 ? 0 : 120, isPaid: n >= 3, isUnavailable: false }, isVideo: false,
})

export function createSampleAudiobookSource(): AudiobookSourcePlugin {
  return {
    kind: 'audiobook',
    info: { name: '示例有声书' },
    account: { methods: ['qr'], requiredFor: 'nothing', state: async () => ({ loggedIn: false }), logout: async () => {} },
    discover: {
      home: async () => [{ id: 'hot', title: '热门', programs: [program], category: { id: 'novel', title: '小说' } }],
      recommendations: async () => [program],
      categories: async () => [{ id: 'novel', title: '小说' }],
      programs: async (_id, page) => ({ items: [program], hasMore: page < 2, totalCount: 2 }),
      rankings: async () => [{ id: 'rk1', title: '热播榜', programs: [program] }],
    },
    program: {
      program: async () => ({ program, introduction: '简介', tags: ['悬疑'], isSubscribed: false, subscriberCount: 100, isPurchased: false, score: 9.1 }),
      episodes: async (_id, page, pageSize, order) => ({ episodes: [episode(1), episode(2), episode(3)], page, pageSize, totalCount: 120, order }),
      location: async () => ({ page: 2, pageSize: 30, order: 'ascending' }),
      anchor: async () => ({ id: 'an1', name: '示例主播', signature: '讲故事', followerCount: 3000 }),
      anchorPrograms: async () => ({ items: [program], hasMore: false }),
    },
    search: {
      kinds: ['programs', 'episodes', 'anchors'],
      hotKeywords: async () => ['悬疑'],
      suggestions: async (text) => [{ keyword: `${text}小说` }, { keyword: program.title, program }],
      search: async (_keyword, kind) => {
        if (kind === 'episodes') return { episodes: { items: [episode(1)], hasMore: false } }
        if (kind === 'anchors') return { anchors: { items: [{ id: 'an1', name: '示例主播' }], hasMore: false } }
        return { programs: { items: [program], hasMore: false, totalCount: 1 } }
      },
    },
    library: {
      history: async () => [{ program, episodeID: 'ep2', episodeTitle: '第 2 集', position: 300, duration: 1200, listenedAt: '2026-11-28T20:00:00.000Z' }],
      deleteHistory: async () => {},
      subscriptions: async () => ({ items: [program], hasMore: false }),
      setSubscribed: async () => {},
    },
    stream: {
      maximumQuality: async () => 'high',
      stream: async (input, quality) => input.access.isAuthorized
        ? { stream: { url: `https://cdn.example.com/${input.id}.m4a`, quality, duration: input.duration, introDuration: 15 } }
        : { unavailable: 'requiresPurchase' as const, message: '购买后收听' },
    },
    progress: async () => {},
  }
}

export const SAMPLE_TRACKS = tracks
export const SAMPLE_EPISODES = [episode(1), episode(3)]
