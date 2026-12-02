import { describe, expect, it } from 'vitest'
import { attachLyrics, lyricsResponse, parseLrc, parseWordTimed, parseWordTimedLeading } from '../src/index.ts'

describe('lyrics formats', () => {
  it('parses LRC with several tags, metadata and offset', () => {
    const lines = parseLrc('[ti:歌]\n[offset:500]\n[00:01.00][00:10.50]副歌\n[00:05.000]第二句\n[00:08:50]第三句')
    expect(lines.map((l) => [l.start, l.text])).toEqual([[0.5, '副歌'], [4.5, '第二句'], [8, '第三句'], [10, '副歌']])
  })

  it('parses word timing after and before the word', () => {
    expect(parseWordTimed('[1000,2000]我(1000,500)爱(1500,500) (2000,0)你(2000,1000)')).toEqual([{
      start: 1, duration: 2, text: '我爱 你',
      words: [{ text: '我', start: 1, duration: 0.5 }, { text: '爱', start: 1.5, duration: 0.5 }, { text: ' ', start: 2, duration: 0 }, { text: '你', start: 2, duration: 1 }],
    }])
    expect(parseWordTimedLeading('[1000,2000](1000,500,0)我(1500,1500,0)们')).toEqual([{
      start: 1, duration: 2, text: '我们',
      words: [{ text: '我', start: 1, duration: 0.5 }, { text: '们', start: 1.5, duration: 1.5 }],
    }])
  })

  it('attaches translations and builds the response', () => {
    const words = parseWordTimedLeading('[1000,2000](1000,500,0)Hi\n[5000,1000](5000,1000,0)Bye')
    expect(attachLyrics(words, parseLrc('[00:01.10]你好\n[00:05.00]//'), 'translation').map((l) => l.translation)).toEqual(['你好', undefined])
    const response = lyricsResponse({ lrc: '[00:01.00]Hi', words, translation: '[00:01.00]你好' })
    expect(response.lines?.[0]).toMatchObject({ text: 'Hi', translation: '你好' })
    expect(lyricsResponse({ lrc: '[00:01.00]Hi' }).lines).toBeUndefined()
  })
})
