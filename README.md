# Dreamisle Linkerer

**Dreamisle Linker** 是 [Dreamisle](https://github.com/Dreamisle-Dev/Dreamisle-electron) 的本地 WebSocket 联动桥接插件，用于在零外部依赖的前提下，将播放状态、当前曲目、逐字歌词与专辑封面实时同步至本机客户端（如 Minecraft Fabric Mod **Dreamisle Jukebox**、直播挂件、外部 HUD 或自定义控制器），并接收双向播放控制指令。

## 功能特性

- **零外部 npm 依赖**：内置基于 Node.js `node:http` 与 `node:crypto` 的轻量化 RFC 6455 WebSocket 服务端，导入即可运行。
- **实时多维同步**：
  - 播放状态（播放/暂停、进度、总时长、音量、循环模式）
  - 曲目信息（URI、标题、歌手、专辑）
  - 逐行 / 逐字卡拉 OK 歌词（含原词、译文或下一句、逐字时间戳）
  - 专辑封面（由 Dreamisle 宿主统一转码为 `96×96` PNG Base64，兼容本地音频内嵌封面与在线音源插件封面）
- **双向播放控制**：支持播放、暂停、切换、上一曲、下一曲、拖拽跳转进度、调节音量、切换播放模式与主动拉取完整快照。
- **按需低开销同步**：无客户端连接时不开启定时轮询；有客户端在线时每秒同步一次进度以消除长时播放时钟漂移，支持心跳保活。
- **配置热重载**：修改监听端口、访问令牌或封面推送开关后自动平滑重启服务。

## 环境要求

- 支持实时歌词与封面桥接钩子（`player.getLyricState` / `player.getCoverPng` / `lifecycle.onLyricLine` / `lifecycle.onCoverChange`）的 Dreamisle 宿主版本。

## 安装与使用

1. 打开 **Dreamisle → 设置 → 音源与插件**。
2. 点击 **「安装文件夹」**，选择本插件目录（包含 `manifest.json` 的目录）。
3. 启用 **Dreamisle Linker**，插件会自动在 `ws://127.0.0.1:23761/ws` 启动本地桥接服务。
4. 在插件命令面板中可执行 **「查看 Dreamisle Linker 连接状态」**（`link-status`），快速确认监听端口与当前在线客户端数。

## 插件配置项

可在 Dreamisle 插件详情页点击「配置」调整，保存后即时生效：

| 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `port` | `number` | `23761` | 本地监听端口（范围 `1024`–`65535`），仅绑定 `127.0.0.1` |
| `token` | `string` | `""` | 可选访问令牌；填写后客户端需通过请求头或查询参数提供相同令牌 |
| `sendCover` | `boolean` | `true` | 是否向客户端推送 `96×96` PNG 专辑封面缩略图 |

## WebSocket 协议参考（v1）

- **WebSocket 地址**：`ws://127.0.0.1:<port>/ws`
- **健康检查**：`GET http://127.0.0.1:<port>/health` → `{"ok":true,"service":"dreamisle-link","protocol":1,"clients":0}`
- **令牌校验**（仅当配置了 `token` 时）：
  - 请求头：`X-Dreamisle-Token: <token>`
  - 或查询参数：`ws://127.0.0.1:<port>/ws?token=<token>`

### 服务端推送消息（Dreamisle → 客户端）

1. **`snapshot`**（客户端首次连入、切歌或响应 `getSnapshot` 时推送）
   ```json
   {
     "type": "snapshot",
     "protocol": 1,
     "serverTimeMs": 1730000000000,
     "playing": true,
     "currentTimeMs": 42350,
     "durationMs": 215000,
     "volume": 0.8,
     "playMode": "loop",
     "track": {
       "uri": "C:\\Music\\song.flac",
       "title": "Song Title",
       "artist": "Artist Name",
       "album": "Album Name",
       "durationMs": 215000
     },
     "lyric": {
       "text": "当前歌词主行",
       "secondText": "译文或下一句",
       "words": [
         { "time": 42000, "endTime": 42600, "text": "当" }
       ]
     },
     "coverPngBase64": "iVBORw0KGgo..."
   }
   ```
2. **`state`**（播放状态变化、每秒校时或控制指令执行后推送）
   包含与 `snapshot` 相同的基础状态字段（不含 `lyric` 与 `coverPngBase64`）。
3. **`lyric`**（歌词切行时即时推送）
   ```json
   {
     "type": "lyric",
     "serverTimeMs": 1730000001200,
     "songPath": "C:\\Music\\song.flac",
     "text": "当前歌词主行",
     "secondText": "译文或下一句",
     "words": [
       { "time": 42000, "endTime": 42600, "text": "当" }
     ]
   }
   ```
4. **`cover`**（新曲目封面加载完成后推送）
   ```json
   {
     "type": "cover",
     "songPath": "C:\\Music\\song.flac",
     "coverPngBase64": "iVBORw0KGgo..."
   }
   ```
5. **`pong` / `error`**：心跳响应或异常提示。

### 客户端发送消息（客户端 → Dreamisle）

所有播放控制指令均使用 `{ "type": "cmd", "action": "...", ... }` 格式，执行完成后服务端会立即广播最新 `state`：

| `action` | 附加参数 | 说明 |
| --- | --- | --- |
| `getSnapshot` | 无 | 立即拉取一份完整 `snapshot` |
| `toggle` | 无 | 播放 / 暂停切换 |
| `play` / `pause` | 无 | 播放 / 暂停 |
| `next` / `prev` | 无 | 下一曲 / 上一曲 |
| `seek` | `seconds: number` | 跳转到指定秒数（`>= 0`） |
| `setVolume` | `volume: number` | 设置音量（`0.0`–`1.0`） |
| `setPlayMode` | `mode: "loop" \| "one" \| "shuffle"` | 切换列表循环 / 单曲循环 / 随机播放 |

心跳探测：`{ "type": "ping" }` → 返回 `{ "type": "pong", "serverTimeMs": ... }`。

## 安全说明

- **仅限本机访问**：服务端严格绑定 `127.0.0.1`，不暴露到局域网或公网。
- **防跨站 WebSocket 劫持（CSWSH）**：握手阶段自动拒绝所有携带 `Origin` 请求头的浏览器网页连接（返回 `403 Forbidden`），仅放行不带 `Origin` 的原生客户端。
- **资源与输入边界**：限制最大并发客户端数（`8`）与单帧最大体积（`64 KB`），并支持可选 Token 鉴权。

## 项目结构

```text
Dreamisle-Link/
├── index.js        # Dreamisle 插件主入口（生命周期桥接、状态缓存与指令分发）
├── ws-server.js    # 零依赖本地 RFC 6455 WebSocket 服务端
├── manifest.json   # Dreamisle 插件清单与配置项声明
├── package.json    # 模块元信息
├── LICENSE         # MIT 许可证
└── README.md       # 说明文档
```

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
