import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { Manifest, Track } from '@iyt-source/protocol'
import { createServer, type AudiobookSourcePlugin, type MusicSourcePlugin, type SourcePlugin } from '../src/index.ts'

const track = (id: string): Track => ({
  id, title: `歌 ${id}`, artists: [{ id: 'a', name: '歌手' }], duration: 200, qualities: ['standard', 'high'],
  access: { isPlayable: true, isPreviewOnly: false, isMembersOnly: false, isUnavailable: false }, context: { mid: `m${id}` },
})

const music: MusicSourcePlugin = {
  kind: 'music',
  info: { name: '音乐' },
  account: { methods: ['qr'], requiredFor: 'play', state: async () => ({ loggedIn: false }), logout: async () => {} },
  discover: { home: async () => [{ id: 'new', title: '新歌', content: { tracks: [track('1')] } }] },
  catalog: {
    playlist: async (id) => ({ header: { id, title: '歌单' }, tracks: [track('1'), track('2')] }),
    album: async () => { throw new Error('unused') },
    toplist: async () => { throw new Error('unused') },
    artist: async () => { throw new Error('unused') },
  },
  search: { kinds: ['tracks'], search: async (keyword, _kind, page) => ({ tracks: { items: [track(keyword)], hasMore: page < 2 } }) },
  stream: {
    qualities: ['standard', 'high', 'lossless'],
    streams: async (tracks, quality) => tracks.map((t) => t.context?.mid === 'm2'
      ? { unavailable: 'requiresMembership' as const }
      : { stream: { trackID: t.id, url: `https://cdn/${t.id}.mp3`, quality } }),
  },
}

const audiobook: AudiobookSourcePlugin = {
  kind: 'audiobook',
  info: { name: '有声书' },
  program: {
    program: async (id) => ({ program: { id, title: '节目', status: 'ongoing', isPaid: false, isMembersFree: false }, isSubscribed: false, isPurchased: false }),
    episodes: async (_id, page, pageSize, order) => ({ episodes: [], page, pageSize, totalCount: 0, order }),
  },
  stream: { stream: async (episode, quality) => ({ stream: { url: `https://cdn/${episode.id}.m4a`, quality, duration: episode.duration } }) },
}

const video: SourcePlugin = {
  info: { name: '视频' },
  detail: { detail: async () => { throw new Error('unused') } },
  playback: { resolve: async () => { throw new Error('unused') } },
}

describe('audio sources', () => {
  const data = mkdtempSync(join(tmpdir(), 'iyt-audio-'))
  afterAll(() => rmSync(data, { recursive: true, force: true }))

  it('lists audio sources apart and serves their routes under /audio', async () => {
    const server = await createServer({
      name: 't', dataDir: data, debug: false,
      sources: [{ id: 'v', plugin: video }, { id: 'm', plugin: music, visibility: 'auto' }, { id: 'b', plugin: audiobook }],
    })
    try {
      const headers = { host: 'localhost' }
      const get = (url: string) => server.app.inject({ method: 'GET', url, headers })
      const post = (url: string, payload: unknown) => server.app.inject({ method: 'POST', url, headers, payload: payload as object })

      const manifest = (await get('/iyt/v1/manifest')).json() as Manifest
      expect(manifest.sources.map((s) => s.id)).toEqual(['v'])
      expect(manifest.audioSources?.map((s) => [s.id, s.kind, s.visibility])).toEqual([['m', 'music', 'auto'], ['b', 'audiobook', 'discoverable']])
      expect(manifest.audioSources?.[0].features).toMatchObject({ kind: 'music', search: { kinds: ['tracks'] }, qualities: ['standard', 'high', 'lossless'], library: null })
      expect(manifest.audioSources?.[0].account).toMatchObject({ login: ['qr'], requiredFor: 'play' })

      // 账号路由两边共用；路由按种类分开。
      expect((await get('/iyt/v1/audio/m/account')).statusCode).toBe(200)
      expect((await get('/iyt/v1/sources/m/account')).statusCode).toBe(404)
      expect((await get('/iyt/v1/audio/v/account')).statusCode).toBe(404)
      expect((await get('/iyt/v1/audio/b/music/discover/home')).statusCode).toBe(404)

      expect((await get('/iyt/v1/audio/m/music/discover/home')).json()).toMatchObject([{ id: 'new', content: { tracks: [{ id: '1' }] } }])
      expect((await get('/iyt/v1/audio/m/music/playlist?id=p1')).json()).toMatchObject({ header: { id: 'p1' }, tracks: [{ id: '1' }, { id: '2' }] })
      expect((await get('/iyt/v1/audio/m/music/search?q=x&kind=tracks')).json()).toEqual({ tracks: { items: [track('x')], hasMore: true } })
      expect((await get('/iyt/v1/audio/m/music/search?q=x&kind=albums')).statusCode).toBe(400)
      expect((await get('/iyt/v1/audio/m/music/library/overview')).statusCode).toBe(404)

      const streams = await post('/iyt/v1/audio/m/music/stream', { tracks: [track('1'), track('2')], quality: 'lossless' })
      expect(streams.json()).toEqual({ results: [
        { stream: { trackID: '1', url: 'https://cdn/1.mp3', quality: 'lossless' } },
        { unavailable: 'requiresMembership' },
      ] })
      expect((await post('/iyt/v1/audio/m/music/stream', { tracks: [], quality: 'loud' })).statusCode).toBe(400)
      expect((await get('/iyt/v1/audio/m/music/stream/maximum')).json()).toEqual({ quality: 'lossless' })

      expect((await get('/iyt/v1/audio/b/audiobook/program?id=7')).json()).toMatchObject({ program: { id: '7' } })
      expect((await get('/iyt/v1/audio/b/audiobook/program/episodes?id=7&page=2&size=50&order=descending')).json())
        .toEqual({ episodes: [], page: 2, pageSize: 50, totalCount: 0, order: 'descending' })
      const episode = { id: 'e', programID: '7', title: '一', duration: 60, access: { isAuthorized: true, previewDuration: 0, isPaid: false, isUnavailable: false }, isVideo: false }
      expect((await post('/iyt/v1/audio/b/audiobook/stream', { episode, quality: 'standard' })).json())
        .toEqual({ stream: { url: 'https://cdn/e.m4a', quality: 'standard', duration: 60 } })
    } finally {
      await server.close()
    }
  })

  it('keeps one id space across kinds', async () => {
    await expect(createServer({ name: 't', dataDir: data, debug: false, sources: [{ id: 'x', plugin: video }, { id: 'x', plugin: music }] }))
      .rejects.toThrow('重复的源 id')
  })
})
