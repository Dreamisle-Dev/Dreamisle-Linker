# Dreamisle Link

Dreamisle 本地 WebSocket 联动桥接插件，配合 Minecraft Fabric Mod **Dreamisle Jukebox**（以及其他本机 HUD/控制器客户端）使用。

## 安装方式

1. 打开 Dreamisle → 设置 → 音源与插件 → 点击「安装文件夹」并选择本目录。
2. 启用 **Dreamisle Link** 插件，默认监听 `ws://127.0.0.1:23761/ws`。
3. 如需更改端口或启用令牌校验，点击插件卡片上的「配置」即可热重载。

## 安全说明

- 严格仅绑定本机回环地址 `127.0.0.1`，不对外网或局域网开放。
- 握手阶段自动拒绝携带 `Origin` 请求头的浏览器跨站连接。
- 可选配置 `token` 访问令牌（客户端通过 `?token=...` 或 `X-Dreamisle-Token` 携带）。
