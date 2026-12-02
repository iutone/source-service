// 联网测试：NETEASE_LIVE=1 pnpm exec vitest run plugins/netease（直连网易云，不登录；有全局代理时先去掉）。
// 只测不需要登录的部分：登录二维码的第一步、首页、榜单、歌单广场、歌单、专辑、歌手、搜索、联想、歌词、评论和取流。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ExitPool, KeyValueStore, type Ctx } from '@iyt-source/kit'
import { createNetEaseSource } from '../src/index.ts'

const live = process.env.NETEASE_LIVE === '1'

describe.skipIf(!live)('网易云音乐 live', () => {
  const plugin = createNetEaseSource()
  const controller = new AbortController()
  const ctx = {
    sourceId: 'netease', store: new KeyValueStore(mkdtempSync(join(tmpdir(), 'netease-live-'))), signal: controller.signal,
    log: console, exits: ExitPool.none(),
  } as unknown as Ctx

  it('没登录', async () => {
    expect(await plugin.account!.state(ctx)).toEqual({ loggedIn: false })
  })

  it('登录二维码', async () => {
    const abort = new AbortController()
    const steps = plugin.account!.begin!('qr', { ...ctx, signal: abort.signal })[Symbol.asyncIterator]()
    const first = await steps.next()
    expect(first.value).toMatchObject({ kind: 'showCode' })
    expect(first.value.content).toMatch(/^https:\/\/music\.163\.com\/login\?codekey=/)
    abort.abort()
    await steps.return?.()
  })

  it('首页、榜单、歌单广场', async () => {
    const home = await plugin.discover!.home(ctx)
    expect(home.map((section) => section.id)).toEqual(expect.arrayContaining(['recommend-playlists', 'new-tracks', 'new-albums']))
    const toplists = await plugin.discover!.toplists!(ctx)
    expect(toplists.length).toBeGreaterThan(2)
    const categories = await plugin.discover!.playlistCategories!(ctx)
    expect(categories.length).toBeGreaterThan(2)
    const page = await plugin.discover!.playlists!(categories[0].categories[0].id, 2, ctx)
    expect(page.items.length).toBeGreaterThan(0)
    expect((await plugin.discover!.newTracks!('zh', ctx)).length).toBeGreaterThan(10)
    expect((await plugin.discover!.artists!({ area: '7', initial: 'Z' }, 1, ctx)).items.length).toBeGreaterThan(0)
  }, 30_000)

  it('歌单、榜单、专辑、歌手', async () => {
    const artistAlbumID = (await plugin.catalog.artistAlbums!('6452', 1, ctx)).items[0].id
    // 热歌榜：两百首，`trackIds` 比带的歌多，后面的经 v3/song/detail 补齐。
    const chart = await plugin.catalog.toplist('3778678', undefined, ctx)
    expect(chart.tracks.length).toBeGreaterThan(100)
    const album = await plugin.catalog.album(artistAlbumID, ctx)
    expect(album.album.title).not.toBe('')
    expect(album.discs[0].tracks.length).toBeGreaterThan(5)
    const artist = await plugin.catalog.artist('6452', ctx)
    expect(artist.artist.name).toBe('周杰伦')
    expect(artist.topTracks.length).toBeGreaterThan(10)
    const songs = await plugin.catalog.artistTracks!('6452', 'latest', 1, ctx)
    expect(songs.items.length).toBeGreaterThan(0)
    const detail = await plugin.catalog.trackDetail!(songs.items[0], ctx)
    expect(detail.track.qualities.length).toBeGreaterThan(0)
  }, 30_000)

  it('搜索、联想、歌词、评论', async () => {
    const results = await plugin.search!.search('晴天', 'tracks', 1, ctx)
    expect('tracks' in results && results.tracks.items.length).toBeGreaterThan(0)
    expect((await plugin.search!.suggestions!('zhoujielun', ctx)).length).toBeGreaterThan(0)
    expect((await plugin.search!.hotKeywords!(ctx)).length).toBeGreaterThan(0)
    const track = (await plugin.catalog.tracks!([{ id: '186016' } as any], ctx))[0]
    const lyrics = await plugin.lyrics!.lyrics(track, ctx)
    expect(lyrics.lrc).toContain('故事的小黄花')
    // 有逐字歌词（yrc）的歌给出逐字的行（晴天只有逐行）。
    const timed = await plugin.lyrics!.lyrics((await plugin.catalog.tracks!([{ id: '1901371647' } as any], ctx))[0], ctx)
    expect(timed.lines?.some((line) => (line.words?.length ?? 0) > 1)).toBe(true)
    const hot = await plugin.comments!.comments({ target: { track }, order: 'hot' }, ctx)
    expect(hot.comments.length).toBeGreaterThan(0)
    expect(hot.next).toMatch(/^2\|/)
    const second = await plugin.comments!.comments({ target: { track }, order: 'hot', cursor: hot.next }, ctx)
    expect(second.comments[0]?.id).not.toBe(hot.comments[0].id)
    const parent = hot.comments.find((comment) => comment.replyCount > 0)!
    const replies = await plugin.comments!.comments({ target: { track }, order: 'hot', replyTo: parent }, ctx)
    expect(replies.comments.length).toBeGreaterThan(0)
  }, 30_000)

  it('取流：免费歌直接给 CDN 地址，没版权的说 notAvailable', async () => {
    const fresh = await plugin.discover!.newTracks!(undefined, ctx)
    // 不登录时能完整播放的（权限 `pl` > 0）。
    const free = fresh.filter((track) => track.access.isPlayable).slice(0, 5)
    const results = await plugin.stream.streams(free, 'lossless', ctx)
    const granted = results.flatMap((result) => 'stream' in result ? [result.stream] : [])
    expect(granted.length).toBe(free.length)
    // 不登录最高到极高。
    expect(granted.every((stream) => ['standard', 'high'].includes(stream.quality))).toBe(true)
    expect(granted[0].url).toMatch(/^https?:\/\/m\d+\.music\.126\.net\//)
    const response = await fetch(granted[0].url, { headers: { range: 'bytes=0-1023' } })
    expect(response.status).toBe(206)
    const unavailable = await plugin.stream.streams([(await plugin.catalog.tracks!([{ id: '186016' } as any], ctx))[0]], 'standard', ctx)
    expect(unavailable[0]).toMatchObject({ unavailable: 'notAvailable' })
  }, 30_000)
})
