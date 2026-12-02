// 和 App 的 QQMusicTests 一一对应：签名的向量来自参考实现（L-1124/QQMusicApi `zzc_sign`），歌词解密的摘要来自它的
// `qrc_decrypt`；响应样本（test/fixtures）来自 docs/qqmusic-web/samples，同 App 的 Fixtures。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Track } from '@iyt-source/protocol'
import { decryptRequest, decryptResponse, encrypt, gtk, hash33, sign } from '../src/cipher.ts'
import { decryptLyric, lyricsFrom, qrcToLRC } from '../src/lyrics.ts'
import { parsePtuiCB } from '../src/login.ts'
import { decodeQRImage } from '../src/qr.ts'
import {
  access, albumDetail, artistWiki, commentPage, commentText, comment, legacyTracks, lyricMatch, parseCommentCursor,
  commentCursorString, shelfTitle, suggestions, toplist, toplistPeriods, track, trialRange, artwork,
} from '../src/parse.ts'
import { credentialFrom, membership, needsRenewal, results } from '../src/session.ts'
import { artistListRequest, candidates, filename, grantedFiles, initialIndex, listenURL, previewFilename } from '../src/index.ts'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

describe('签名与加密', () => {
  it('zzc 签名和网页一致', () => {
    expect(sign('{"comm":{"ct":24},"req_0":{"module":"a","method":"b","param":{}}}')).toBe('zzc525bbbbdxgzahbrdsor4aozsuy0fhewx0b1d7bb73')
    expect(sign('hello')).toBe('zzcfa14dde89n1iwax0l5rimr0qwjexceiov4daaee8d6')
    expect(sign('{"x":"中文"}')).toBe('zzccb97510kuptb73xsenr9pah4uqsec8dts5b670a60')
  })

  it('ag-1 往返', () => {
    const body = '{"comm":{}}'
    expect(decryptRequest(encrypt(body)).toString()).toBe(body)
    const bytes = Buffer.from(body)
    expect(decryptResponse(decryptResponse(bytes)).equals(bytes)).toBe(true)
  })

  it('g_tk 和 hash33', () => {
    expect(gtk('')).toBe(5381)
    expect(gtk('a')).toBe(177_670)
    // 长 key 会超出 32 位：结果只留低 31 位，和 App 的 64 位整数算法一致。
    let expected = 5381n
    for (const c of 'Q_H_L_63k3Nxxxxxxxxxxxxxxxxxxxxxx') expected = (expected + (expected << 5n) + BigInt(c.charCodeAt(0))) & 0x7fffffffn
    expect(gtk('Q_H_L_63k3Nxxxxxxxxxxxxxxxxxxxxxx')).toBe(Number(expected))
    expect(hash33('abc')).toBe((((97 * 33) + 98) * 33) + 99)
  })
})

describe('网关', () => {
  it('拆开各模块的结果', () => {
    const split = results({ code: 0, req_0: { code: 0, data: { a: 1 } }, req_1: { code: 1000, data: {} }, req_2: { code: 20011, data: { errMsg: '参数错误' } } }, 4)
    expect(split[0]).toEqual({ ok: true, data: { a: 1 } })
    expect(!split[1].ok && split[1].error.code).toBe('login_required')
    expect(!split[2].ok && split[2].error.message).toBe('参数错误（20011）')
    expect(!split[3].ok && split[3].error.code).toBe('upstream_changed')
    expect(() => results({ code: 2001 }, 1)).toThrow()
  })

  it('凭证和续期时机', () => {
    const credential = credentialFrom({ musicid: 12345, musickey: 'Q_H_L_x', musickeyCreateTime: 1_000_000, keyExpiresIn: 259_200, refresh_token: 'r', loginType: 2 })
    expect(credential).toMatchObject({ musicID: '12345', musicKey: 'Q_H_L_x', keyCreatedAt: 1_000_000_000, keyLifetime: 259_200, refreshToken: 'r', loginType: 2 })
    expect(needsRenewal(credential, 1_000_000_000 + 129_000_000)).toBe(false)
    expect(needsRenewal(credential, 1_000_000_000 + 130_000_000)).toBe(true)
    // 续期没给的字段留着。
    const renewed = credentialFrom({ str_musicid: '12345', musickey: 'Q_H_L_y' }, credential, 5)
    expect(renewed).toMatchObject({ musicKey: 'Q_H_L_y', keyCreatedAt: 5, refreshToken: 'r', loginType: 2, keyLifetime: 259_200 })
    expect(() => credentialFrom({ musickey: 'x' })).toThrow()
  })

  it('会员档和音质', () => {
    const top = membership({ HugeVip: 1, HugeVipEnd: '2099-11-01 00:00:00', iSuperVip: 1, superEndTime: '2099-11-21 08:55:11', iVipFlag: 1 })
    expect(top.membership).toMatchObject({ tier: '超级会员', active: true })
    expect(top.quality).toBe('spatialMultichannel')
    const expired = membership({ iVipFlag: 1, sOverDateTime: '2020-01-01' })
    expect(expired.membership).toMatchObject({ tier: '绿钻', active: false })
    expect(expired.quality).toBe('high')
    expect(membership({}).membership).toBeUndefined()
  })
})

describe('歌词', () => {
  it('解密和参考实现一致', () => {
    const anata = fixture('lyrics-qrc-anata').data
    const qingtian = fixture('lyrics-qrc-qingtian').data
    expect(sha256(decryptLyric(anata.lyric)!)).toBe('ab32b4622d802fa94ab6b7bd850b7419c93410e28d7d553ef25715bd1b043508')
    expect(sha256(decryptLyric(anata.roma)!)).toBe('7df191d4e0f2fe85f064373ea17d2e3c2512cceb8a911c9de28f541383d517fd')
    expect(sha256(decryptLyric(anata.trans)!)).toBe('abace94a80c93de88ba6cf6ca94b198f390b93f3b721f3016963a1f9cdcb86a5')
    expect(sha256(decryptLyric(qingtian.lyric)!)).toBe('bea14676d61414e02f0a8e234909f319480c6d5c492dc7729782636bb473f90c')
    expect(decryptLyric('not hex')).toBeUndefined()
  })

  it('逐字的 QRC 转成 LRC', () => {
    const lyrics = lyricsFrom(fixture('lyrics-qrc-qingtian').data)!
    expect(lyrics.lrc).toContain('[ti:晴天]')
    expect(lyrics.lrc).toContain('[00:00.00]晴天 - 周杰伦 (Jay Chou)')
    expect(lyrics.lrc.split('\n').some((line) => /^\[\d\d:\d\d\.\d\d\]故事的小黄花$/.test(line))).toBe(true)
    expect(lyrics.translation).toBeUndefined()
    // 逐字的行（App 直接用）：括号本身也可以是一个字。
    expect(lyrics.lines?.[0].text).toBe('晴天 - 周杰伦 (Jay Chou)')
    const line = lyrics.lines?.find((l) => l.text === '故事的小黄花')
    expect(line?.words?.map((w) => w.text).join('')).toBe('故事的小黄花')
    expect(line?.words?.length).toBe(6)
    expect(line?.duration).toBeGreaterThan(0)
    expect(qrcToLRC('[ar:x]\n[9240,3540]あ(9240,300)な(9540,200)\n[63500,10](63500,10)')).toBe('[ar:x]\n[00:09.24]あな\n[01:03.50]')
  })

  it('翻译和罗马音分开给，按时间对得上', () => {
    const lyrics = lyricsFrom(fixture('lyrics-qrc-anata').data)!
    expect(lyrics.lrc).toContain('[00:09.24]あなただけ見つめてる')
    expect(lyrics.translation).toContain('[00:09.24]我的眼中只有你')
    expect(lyrics.romanization).toMatch(/\[00:09\.24\]a na ta/)
    const line = lyrics.lines?.find((l) => l.start === 9.24)
    expect(line?.text).toBe('あなただけ見つめてる')
    expect(line?.translation).toBe('我的眼中只有你')
    expect(line?.romanization?.startsWith('a na ta')).toBe(true)
    // `//` 行没有翻译。
    expect(lyrics.lines?.[0].translation).toBeUndefined()
  })

  it('Base64 的 LRC', () => {
    const lrc = '[ti:x]\n[00:01.00]第一句\n[00:02.50]第二句'
    expect(lyricsFrom({ lyric: Buffer.from(lrc).toString('base64'), trans: '', roma: '' })).toEqual({ lrc })
    expect(lyricsFrom({ lyric: '' })).toBeUndefined()
  })
})

describe('登录', () => {
  it('解出 ptqrshow 的二维码', () => {
    const png = readFileSync(new URL('./fixtures/ptqrshow.png', import.meta.url))
    expect(decodeQRImage(png)).toBe('http://txz.qq.com/p?k=cTtfRuSVqMzEP-7Vichh9R0IrmHO5fWl&f=716027609')
  })

  it('读 ptqrlogin 的回调', () => {
    expect(parsePtuiCB("ptuiCB('0','0','https://ssl.ptlogin2.graph.qq.com/check_sig?a=1','0','登录成功！', 'nick')"))
      .toEqual({ code: '0', url: 'https://ssl.ptlogin2.graph.qq.com/check_sig?a=1' })
    expect(parsePtuiCB("ptuiCB('66','0','','0','二维码未失效。', '')")?.code).toBe('66')
    expect(parsePtuiCB('garbage')).toBeUndefined()
  })
})

describe('解析', () => {
  it('歌曲', () => {
    const t = track(fixture('discover-trackinfo-qingtian'))!
    expect(t.id).toBe('0039MnYb0qxYhV')
    expect(t.title).toBe('晴天')
    expect(t.artists.map((a) => a.name)).toEqual(['周杰伦'])
    expect(t.album?.id).toBe('000MkMni19ClKG')
    expect(t.album?.artwork?.template.replaceAll('{size}', '300')).toBe('https://y.qq.com/music/photo_new/T002R300x300M000000MkMni19ClKG.jpg')
    expect(t.duration).toBe(269)
    expect(t.context).toMatchObject({ mediaMID: '003Qui1q2u1Zho', songID: '97773', type: '0' })
    expect(t.musicVideoID).toBe('w0026q7f01a')
    expect(t.qualities).toEqual(['low', 'standard', 'high', 'lossless', 'master', 'spatial', 'spatialMultichannel'])
    expect(t.access.isMembersOnly).toBe(true)
    expect(t.access.isPlayable).toBe(true)
    expect(trialRange(t)).toEqual([84.346, 142.843])
    // 包了一层的。
    expect(track({ songInfo: { mid: 'm', name: 'n' } })?.id).toBe('m')
    expect(track({ name: 'no id' })).toBeUndefined()
  })

  it('switch 位', () => {
    // 16905999：play_lq / hq / sq 都有。
    expect(access({ action: { switch: 16_905_999 } })).toMatchObject({ isPlayable: true, isPreviewOnly: false })
    // 只有试听（去掉第 0 位后的第 13 位）。
    expect(access({ action: { switch: 1 << 14 } })).toMatchObject({ isPlayable: false, isPreviewOnly: true })
    expect(access({ action: { switch: 1 } }).isUnavailable).toBe(true)
    expect(access({ action: { switch: 1 }, pay: { price_album: 300 } }).requiresPurchase).toBe(true)
    expect(access({}).isPlayable).toBe(true)
  })

  it('专辑页分碟、主打歌', () => {
    const song = (mid: string, cd: number, theme = 0) => ({ songInfo: { mid, name: mid, index_cd: cd }, isThemeSong: theme })
    const detail = albumDetail(
      { basicInfo: { albumMid: 'A1', albumName: '专辑', albumType: 'EP', desc: '描述', recText: '推荐', recLabels: ['好听'], awards: [{ name: '奖', detailAward: '最佳' }] }, company: { name: '公司' } },
      [song('s1', 0, 1), song('s2', 0), song('s3', 1)], 3,
    )!
    expect(detail.album).toMatchObject({ id: 'A1', title: '专辑', kind: 'ep', company: '公司', summary: '描述', trackCount: 3 })
    expect(detail.discs.map((d) => [d.number, d.tracks.map((t) => t.id)])).toEqual([[1, ['s1', 's2']], [2, ['s3']]])
    expect(detail.featuredTrackIDs).toEqual(['s1'])
    expect(detail.recommendation).toBe('推荐')
    expect(detail.awards).toEqual(['奖 · 最佳'])
  })

  it('榜单和期数', () => {
    const top = toplist({ topId: 26, title: '热歌榜', period: '2026-11-29', song: [{ title: '晴天', singerName: '周杰伦' }], intro: 'a<br>b&amp;c', frontPicUrl: 'http://y.gtimg.cn/music/photo_new/T003R300x300M000x.jpg' })!
    expect(top).toMatchObject({ id: '26', preview: ['晴天 - 周杰伦'], summary: 'a\nb&c' })
    expect(top.artwork).toEqual({ template: 'https://y.gtimg.cn/music/photo_new/T003R{size}x{size}M000x.jpg', sizes: [68, 90, 120, 150, 300, 500, 800, 1200] })
    expect(toplistPeriods({ history: { year: [2026, 2025], subPeriod: [[47, 46], [52]] } }, 60)).toEqual(['2026_47', '2026_46', '2025_52'])
    expect(toplistPeriods({ period: '2026-03-01' }, 3)).toEqual(['2026-03-01', '2026-02-28', '2026-02-27'])
    expect(artwork('//qpic.y.qq.com/a.jpg')).toEqual({ template: 'https://qpic.y.qq.com/a.jpg' })
  })

  it('歌手百科', () => {
    const wiki = artistWiki('<info><desc><![CDATA[ 生平 ]]></desc><basic><item><key><![CDATA[出生地]]></key><value><![CDATA[台湾]]></value></item></basic></info>')
    expect(wiki).toEqual({ biography: '生平', facts: [{ title: '出生地', value: '台湾' }] })
  })

  it('首页架的标题', () => {
    expect(shelfTitle({ title_template: '听「{String}」的也在听\u200B', title_content: '晴天' })).toBe('听「晴天」的也在听')
    expect(shelfTitle({ title_content: '大家都在听' })).toBe('大家都在听')
  })

  it('搜索建议', () => {
    const items = suggestions({
      vec_direct_items: [{ restype: 'singer', title: '歌手: 周杰伦', custom_info: { mid: '0025NhlN2yWrP4' } }, { restype: 'mv', title: 'x', custom_info: { vid: 'v' } }],
      items: [{ hint: '周杰伦 晴天' }, { hint: '周杰伦 晴天' }, { hint: 'AI', type: 7 }],
    })
    expect(items).toEqual([
      { kind: 'artist', text: '周杰伦', id: '0025NhlN2yWrP4' },
      { kind: 'keyword', text: '周杰伦 晴天' },
    ])
  })

  it('老的搜索结构和歌词命中', () => {
    const page = legacyTracks({
      lyric: {
        totalnum: 30, curpage: 1, curnum: 1,
        list: [{ songmid: 'm1', songname: '晴天', songid: 97773, media_mid: 'media1', size320: 1, preview: { trybegin: 1000, tryend: 2000 }, lyric: '前一句\\n<em>故事的小黄花</em>\\n从出生那年就飘着\\n下一句' }],
      },
    }, true)
    expect(page.hasMore).toBe(true)
    expect(page.items[0].context).toMatchObject({ mediaMID: 'media1', songID: '97773', trial: '1000,2000', 'search.lyricMatch': '<em>故事的小黄花</em>\n从出生那年就飘着' })
    expect(page.items[0].qualities).toEqual(['high'])
    expect(lyricMatch({ lyric: '没有高亮\n第二句\n第三句' })).toBe('没有高亮\n第二句')
  })

  it('评论', () => {
    const data = fixture('song-comment-hot').data
    const page = commentPage(data, parseCommentCursor(undefined))
    expect(page.total).toBe(3965)
    expect(page.comments.length).toBe(2)
    const pinned = page.comments[0]
    expect(pinned).toMatchObject({ authorName: 'qing_h', isAuthorMember: true, likeCount: 109, replyCount: 14, location: '广东', date: new Date(1_791_807_457_000).toISOString() })
    expect(new URL(pinned.authorAvatar!).host).toBe('pic6.y.qq.com')
    expect(pinned.text.startsWith('刮风这天我试过握着你手\n')).toBe(true)
    expect(pinned.replies?.[0].authorName).toBe('恬兔痣、🤍🐾')
    expect(parseCommentCursor(page.next)).toMatchObject({ page: 1, seqNo: '1126432054968940032' })

    const reply = { CmId: 'b', State: 1, Nick: 'A', Content: '大哥大哥', PubTime: 1_583_827_940, RepliedComments: [{ CmId: 'c', Nick: '安' }] }
    expect(comment(reply, 'a')?.text).toBe('回复 @安：大哥大哥')
    expect(comment(reply)?.text).toBe('大哥大哥')
    expect(comment({ CmId: 'd', State: 2 })).toBeUndefined()
    expect(commentText('a\\nb &amp; c')).toBe('a\nb & c')
    expect(commentText('好[em]e400822[/em][em]e999999[/em]')).toBe('好😀')
    expect(commentText('&#x1F600;&#128514;[比心]')).toBe('😀😂[比心]')
    const cursor = { page: 3, seqNo: '123', rankScore: '17' }
    expect(parseCommentCursor(commentCursorString(cursor))).toEqual(cursor)
    expect(parseCommentCursor(undefined)).toEqual({ page: 0, seqNo: '', rankScore: '' })
  })
})

describe('取流和上报', () => {
  it('从歌曲有的音质往下试', () => {
    const t = track(fixture('discover-trackinfo-qingtian'))!
    expect(candidates(t, 'lossless')).toEqual(['lossless', 'high', 'standard', 'low'])
    expect(candidates(t, 'spatialMultichannel')).toEqual(['spatialMultichannel', 'spatial', 'master', 'lossless', 'high', 'standard', 'low'])
    expect(filename('master', t)).toBe('AI00003Qui1q2u1Zho.flac')
    expect(filename('standard', t)).toBe('C400003Qui1q2u1Zho.m4a')
    expect(previewFilename(t)).toBe('RS02003Qui1q2u1Zho.mp3')
    const bare: Track = { id: 'x', title: '', artists: [], duration: 0, qualities: [], access: t.access }
    expect(candidates(bare, 'hiRes')).toEqual(['standard'])
  })

  it('拿到地址的文件', () => {
    const granted = grantedFiles(fixture('song-vkey-cgigetvkey').data, 1_000_000_000)
    const file = granted.get('0039MnYb0qxYhV|M800003Qui1q2u1Zho.mp3')!
    expect(file.url.startsWith('https://ws6.stream.qqmusic.qq.com/M800003Qui1q2u1Zho.mp3?guid=')).toBe(true)
    expect(file.expiresAt).toBe(1_000_000_000 + 80_400_000)
    expect(grantedFiles({ midurlinfo: [{ songmid: 'a', filename: 'b', purl: 'http://a.b/c.mp3' }] }).get('a|b')?.url).toBe('http://a.b/c.mp3')
    expect(grantedFiles({ midurlinfo: [{ songmid: 'a', filename: 'b', purl: '' }] }).size).toBe(0)
  })

  it('听歌上报的地址', () => {
    const t: Track = { id: '0039MnYb0qxYhV', title: '晴天', artists: [], duration: 269, qualities: [], access: { isPlayable: true, isPreviewOnly: false, isMembersOnly: false, isUnavailable: false }, context: { songID: '97773' } }
    expect(listenURL(t, 120.4, new Date(1_792_000_000_000), '12345', '1987654321')).toBe(
      'https://stat6.y.qq.com/pc/fcgi-bin/cgi_music_webreport.fcg?Count=1&Fqq=12345&Fguid=1987654321&Ffromtag1=10050'
      + '&Ffromtag2=97773&Fsong_id=97773&Fplay_time=120&Fstart_time=1792000000&Ftype=3&Fversion=1&Fid1=0',
    )
    expect(listenURL({ ...t, context: {} }, 1, new Date(), undefined, '1')).toBeUndefined()
  })

  it('歌手库的筛选', () => {
    expect(initialIndex('A')).toBe(1)
    expect(initialIndex('z')).toBe(26)
    expect(initialIndex('#')).toBe(27)
    expect(initialIndex(undefined)).toBe(-100)
    expect(artistListRequest({ area: '200', gender: '0', initial: 'Z' }, 80).param).toEqual({ area: 200, sex: 0, genre: -100, index: 26, sin: 80, cur_page: 2 })
    expect(artistListRequest({ 地区: '5' }, 0).param).toMatchObject({ area: 5, sex: -100, index: -100 })
  })
})
