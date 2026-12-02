# iyt-source-qqmusic

IUTone 自建源的 QQ音乐源（音乐源，`kind: music`，设计见 `docs/remote-source/AUDIO.md`）。照 IUMusic 的
`Music/Core/QQMusic` 移植，接口调研见 `docs/qqmusic-web/`。随镜像发布在 `/app/plugins/qqmusic`，默认不启用，在配置里按路径加上：

```yaml
sources:
  - id: qqmusic
    plugin: /app/plugins/qqmusic          # 镜像里的路径；本机开发用 ../plugins/qqmusic（相对配置文件）
    options:
      login: qq                           # 扫码方式：qq（默认）或 wechat；两者是不同的 QQ音乐账号，除非在客户端绑定过
      # channel: encrypted                # 网关通道，默认同网页（签名 + ag-1 加密）；出错时自动退回明文一段时间
```

- 浏览（首页、排行、歌单广场、新歌新碟、歌手库）、搜歌和搜歌词、歌词、评论、电台不需要登录；匿名取流只给试听片段，
  所以 `requiredFor: play`。每日30首、私人电台「猜你喜欢」、我的音乐、搜歌手 / 专辑 / 歌单要登录。
- 登录凭证（musickey，3 天）存在服务端，过半寿命自动续期。扫码只有一种 `qr`：QQ 扫码时服务端解出 ptlogin 的二维码图片
  给 App 画；QQ 的码取不到时自动改用微信扫码。IUMusic 首选的「QQ音乐 App 扫码」靠 MQTT 收结果，没有移植。
- 取流用 `vkey`，从请求的音质往下要，拿到哪个给哪个（带 `expiresAt`，约 22 小时）；CDN 地址不需要特别的头，直接给 App。
- 歌词：QRC 解密后给解析好的逐字行（`lines`，翻译、罗马音挂在行上），另给一份逐行的 LRC；没有 QRC 的歌给 LRC。
- 不做：MV、伴唱、歌单导入、歌单编辑、写评论（首批范围）。

服务器在国内或经国内出口；QQ音乐的域名（`qq.com`、`gtimg.cn`）设了全局代理时要加进 `NO_PROXY`。

```bash
pnpm test                       # 签名、加密、歌词解密、二维码、解析
QQMUSIC_LIVE=1 pnpm test        # 联网（不登录）：浏览、搜索、歌词、评论、试听取流、两种登录码的第一步
```
