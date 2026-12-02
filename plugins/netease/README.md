# iyt-source-netease

IUTone 自建源的网易云音乐（音乐源，`kind: 'music'`，docs/remote-source/AUDIO.md）。照 iMusic 的
`Music/Core/NetEase` 移植：每个请求都按桌面客户端的样子走 eapi（`interface.music.163.com`，AES-128-ECB 加密的表单），
接口调研见 `docs/netease-web/API.md`。随镜像发布在 `/app/plugins/netease`，默认不启用，在配置里按路径加上：

```yaml
sources:
  - id: netease
    plugin: /app/plugins/netease          # 镜像里的路径；本机开发用 ../plugins/netease（相对配置文件）
```

- 登录：只有扫码（网易云音乐 App 扫一扫），登录态（`MUSIC_U` 180 天、`__csrf`、`MUSIC_R_U`）和设备 id 存在服务端，
  启动后用 `MUSIC_R_U` 续一次。
- 不登录也能浏览、搜索、看歌词评论，免费歌曲能完整播放（最高极高），会员歌曲给试听片段，所以 `requiredFor: nothing`。
  每日推荐、私人FM / 雷达、我的音乐、红心要登录；会员决定最高音质（黑胶VIP 到高清环绕声，SVIP 到杜比 / 母带）。
- 播放地址（`m7` / `m8` / `m701`… `.music.126.net`，20 分钟有效）不需要请求头，直接给 App。
- 不做：MV、伴奏、歌单导入和编辑、网页 / 短信登录。
- 网易云的域名（`music.163.com`、`126.net`）设了全局代理时要加进 `NO_PROXY`。

```bash
pnpm test                                        # 加密、解析
NETEASE_LIVE=1 pnpm exec vitest run plugins/netease   # 联网（不登录）：首页、歌单、专辑、歌手、搜索、歌词、评论、取流
```
