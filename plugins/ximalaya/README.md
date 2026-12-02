# iyt-source-ximalaya

IUTone 自建源的喜马拉雅源（有声书，`kind: audiobook`）。照 IUMusic 的 `Music/Core/Ximalaya` 移植，接口调研见
`docs/ximalaya-web/API.md`，音频源的设计见 `docs/remote-source/AUDIO.md`。随镜像发布在 `/app/plugins/ximalaya`，默认不启用，
在配置里按路径加上：

```yaml
sources:
  - id: ximalaya
    plugin: /app/plugins/ximalaya         # 镜像里的路径；本机开发用 ../plugins/ximalaya（相对配置文件）
```

- 走网页端接口，只用风控（`xm-sign`）不管的那些：声音列表用移动站的，搜索用 `search.ximalaya.com`。
- 登录：喜马拉雅 App 扫码，凭证（`1&_token` cookie）存在服务端。浏览、搜索、免费声音不需要登录（`requiredFor: nothing`）；
  听过、订阅、收听上报要登录，VIP 免费 / 已购的声音和 128k 音质要会员或购买。
- 播放：`baseInfo` 给的地址是 AES 加密的，解密后是带签名的 CDN 直链，不需要 Referer / cookie，原样交给 App，不经媒体网关。
- 国内接口，有全局代理时把 `ximalaya.com`、`xmcdn.com` 加进 `NO_PROXY`。

```bash
pnpm test                                   # 加解密、cookie、封面、解析，假 fetch 走播放 / 登录 / 上报
XIMALAYA_LIVE=1 pnpm test                   # 联网测不需要登录的部分（直连喜马拉雅）
```
