// 联网测试：QQMUSIC_LIVE=1 pnpm exec vitest run plugins/qqmusic（直连 QQ音乐，要国内出口，代理的环境变量去掉）。
// 不登录：首页、榜单、歌单、专辑、歌手、搜索、歌词、评论、电台、试听片段的取流（CDN 不带头能下）、两种登录码的第一步。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { LoginStep } from '@iyt-source/protocol'
import { KeyValueStore, type Ctx } from '@iyt-source/kit'
import { createQQMusicSource } from '../src/index.ts'

const live = process.env.QQMUSIC_LIVE === '1'

describe.skipIf(!live)('QQ音乐 live', () => {
  const data = mkdtempSync(join(tmpdir(), 'qqmusic-live-'))
  const log = { info() {}, warn() {}, error() {} }
  const ctx = (signal = new AbortController().signal) => ({ sourceId: 'qqmusic', store: new KeyValueStore(data), log, signal }) as unknown as Ctx
  const plugin = createQQMusicSource()
  afterAll(() => rmSync(data, { recursive: true, force: true }))

  it('首页和榜单', async () => {
    const home = await plugin.discover!.home(ctx())
    expect(home.map((s) => s.id)).toEqual(expect.arrayContaining(['recommend-playlists', 'new-tracks', 'new-albums']))
    const groups = await plugin.discover!.toplists!(ctx())
    expect(groups.length).toBeGreaterThan(2)
    const hot = await plugin.catalog.toplist('26', undefined, ctx())
    expect(hot.tracks.length).toBeGreaterThan(50)
  }, 30_000)

  it('歌单、专辑、歌手', async () => {
    const playlists = await plugin.discover!.playlists!(undefined, 1, ctx())
    const playlist = await plugin.catalog.playlist(playlists.items[0].id, ctx())
    expect(playlist.tracks.length).toBeGreaterThan(0)
    const album = await plugin.catalog.album('000MkMni19ClKG', ctx())
    expect(album.album.title).toBe('叶惠美')
    expect(album.discs[0].tracks.some((t) => t.title === '晴天')).toBe(true)
    const artist = await plugin.catalog.artist('0025NhlN2yWrP4', ctx())
    expect(artist.artist.name).toBe('周杰伦')
    expect(artist.topTracks.length).toBeGreaterThan(0)
  }, 30_000)

  it('搜索、歌词、评论', async () => {
    const results = await plugin.search!.search('晴天 周杰伦', 'tracks', 1, ctx())
    const found = 'tracks' in results ? results.tracks.items.find((t) => t.id === '0039MnYb0qxYhV') : undefined
    expect(found).toBeDefined()
    const lyrics = await plugin.lyrics!.lyrics(found!, ctx())
    expect(lyrics.lrc).toMatch(/\]故事的小黄花/)
    const comments = await plugin.comments!.comments({ target: { track: found! }, order: 'hot' }, ctx())
    expect(comments.comments.length).toBeGreaterThan(0)
    expect(comments.next).toBeDefined()
  }, 30_000)

  it('电台', async () => {
    const radios = await plugin.radio!.featured(ctx())
    expect(radios.length).toBeGreaterThan(0)
    expect(Array.isArray(await plugin.radio!.next(radios[0], ctx()))).toBe(true)
  }, 30_000)

  it('不登录给试听片段，CDN 不带头就能下', async () => {
    const [qingtian] = await plugin.catalog.tracks!([{
      id: '0039MnYb0qxYhV', title: '', artists: [], duration: 0, qualities: [],
      access: { isPlayable: true, isPreviewOnly: false, isMembersOnly: false, isUnavailable: false },
    }], ctx())
    const [result] = await plugin.stream.streams([qingtian], 'lossless', ctx())
    expect('stream' in result).toBe(true)
    if (!('stream' in result)) return
    expect(result.stream.quality).toBe('preview')
    expect(result.stream.expiresAt).toBeDefined()
    const response = await fetch(result.stream.url, { headers: { range: 'bytes=0-15' } })
    expect(response.status).toBe(206)
    const head = new Uint8Array(await response.arrayBuffer())
    expect(head[0] === 0xff || String.fromCharCode(...head.subarray(0, 3)) === 'ID3').toBe(true)
  }, 30_000)

  it('两种登录码的第一步', async () => {
    for (const flow of ['qq', 'wechat'] as const) {
      const controller = new AbortController()
      const source = createQQMusicSource({ login: flow })
      const iterator = source.account!.begin!('qr', ctx(controller.signal))[Symbol.asyncIterator]()
      const first = (await iterator.next()).value as LoginStep
      controller.abort()
      await iterator.return?.()
      expect(first.kind).toBe('showCode')
      if (first.kind === 'showCode') {
        expect(first.content).toMatch(flow === 'qq' ? /^https?:\/\/txz\.qq\.com\/p\?k=/ : /^https:\/\/open\.weixin\.qq\.com\/connect\/confirm\?uuid=/)
      }
    }
  }, 30_000)
})
