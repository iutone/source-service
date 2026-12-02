// 联网测试：XIMALAYA_LIVE=1 pnpm exec vitest run plugins/ximalaya（直连喜马拉雅，要国内出口；有全局代理时把域名加进 NO_PROXY）。
// 只测不需要登录的部分：发现、分类、排行、节目页和声音、定位、主播、搜索、登录码，以及免费声音的地址（CDN 直链不带头能取）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { AudioEpisode, LoginStep } from '@iyt-source/protocol'
import { ExitPool, KeyValueStore, type Ctx, type MediaGateway } from '@iyt-source/kit'
import { createXimalayaSource } from '../src/index.ts'

const live = process.env.XIMALAYA_LIVE === '1'

describe.skipIf(!live)('喜马拉雅 live', () => {
  const data = mkdtempSync(join(tmpdir(), 'iyt-ximalaya-live-'))
  afterAll(() => rmSync(data, { recursive: true, force: true }))
  const log = { info() {}, warn: console.warn, error: console.error }
  const ctx = (signal = new AbortController().signal): Ctx => ({
    sourceId: 'ximalaya', store: new KeyValueStore(join(data, 'ximalaya')), media: {} as MediaGateway,
    ytdlp: {} as Ctx['ytdlp'], exits: ExitPool.none(), log, signal,
  })
  const plugin = createXimalayaSource()

  it('发现', async () => {
    const shelves = await plugin.discover!.home(ctx())
    expect(shelves.length).toBeGreaterThan(0)
    expect(shelves[0].programs[0].cover).toBeDefined()
    expect((await plugin.discover!.recommendations!(ctx())).length).toBeGreaterThan(0)
    const categories = await plugin.discover!.categories(ctx())
    expect(categories.find((c) => c.title === '有声书')).toBeDefined()
    const page = await plugin.discover!.programs(categories[0].id, 1, ctx())
    expect(page.items.length).toBeGreaterThan(0)
    expect(page.hasMore).toBe(true)
    const rankings = await plugin.discover!.rankings!(ctx())
    expect(rankings.length).toBeGreaterThan(0)
  }, 60_000)

  it('节目、声音、定位、主播、播放', async () => {
    const detail = await plugin.program.program('18070411', ctx())
    expect(detail.program.title).toBe('综艺之谐星传奇')
    const anchorID = detail.program.anchor!.id
    const page = await plugin.program.episodes('18070411', 1, 30, 'ascending', ctx())
    expect(page.totalCount).toBeGreaterThan(30)
    expect(page.episodes[0].number).toBe(1)
    const located = await plugin.program.location!(page.episodes[0].id, ctx())
    expect(located).toEqual({ page: 1, pageSize: 30, order: 'ascending' })
    expect((await plugin.program.anchor!(anchorID, ctx())).name).toBeTruthy()
    expect((await plugin.program.anchorPrograms!(anchorID, 1, ctx())).items.length).toBeGreaterThan(0)

    const free = page.episodes.find((e: AudioEpisode) => e.access.isAuthorized && !e.isVideo)!
    const answer = await plugin.stream.stream(free, 'high', ctx())
    if (!('stream' in answer)) throw new Error(JSON.stringify(answer))
    expect(answer.stream.quality).toBe('standard') // 匿名最多 64k
    const response = await fetch(answer.stream.url, { headers: { range: 'bytes=0-15' } })
    expect(response.status).toBe(206)
    await response.body?.cancel()
  }, 60_000)

  it('搜索', async () => {
    expect((await plugin.search!.hotKeywords!(ctx())).length).toBeGreaterThan(0)
    const suggestions = await plugin.search!.suggestions!('三体', ctx())
    expect(suggestions.length).toBeGreaterThan(0)
    for (const kind of ['programs', 'episodes', 'anchors'] as const) {
      const results = await plugin.search!.search('三体', kind, 1, ctx())
      const page = Object.values(results)[0]
      expect(page.items.length, kind).toBeGreaterThan(0)
      expect(page.hasMore, kind).toBe(true)
    }
  }, 60_000)

  it('登录码', async () => {
    const abort = new AbortController()
    const steps = plugin.account!.begin!('qr', ctx(abort.signal))[Symbol.asyncIterator]()
    const first = (await steps.next()).value as LoginStep
    abort.abort()
    expect(first).toMatchObject({ kind: 'showCode' })
    expect((first as { content: string }).content).toMatch(/^https:\/\/mobile\.ximalaya\.com\/passport-sign-mobile\/qrcode\/login\//)
    await steps.return?.(undefined)
  }, 30_000)
})
