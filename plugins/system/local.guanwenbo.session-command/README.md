# 会话指挥中心（local.guanwenbo.session-command）

手机远程指挥 PI-Desktop 会话：实时进度面板、下指令、叫停。

## 架构

```
手机 PWA ──HTTP+SSE──> 插件后台服务（background.service）
                          │ pi.desktop.invoke（desktop.control 官方网关）
                          ├─ session/list · session/get   会话列表/详情
                          ├─ agent/prompt · agent/abort   下指令/叫停
                          └─ session:turnEnded 事件        实时刷新信号
```

- 不读私有 sqlite，不模拟键鼠；所有会话操作走官方网关，权限与审计和桌面端一致。
- 所有 `/api` 请求必须带 token（`?token=` 或 `Authorization: Bearer`）。
- 实时性：SSE 每 3s tick + 回合结束即时推送；详情页打开时每 2.5s 拉最新消息。

## 使用

1. 安装/加载插件后，命令面板执行「会话指挥中心: 打开设置面板」。
2. 面板里复制带 token 的链接，发到手机浏览器打开（可「添加到主屏幕」当 PWA 用）。
3. 同 Wi-Fi 直接可用；外网先组 Tailscale（Mac + 手机各装一次），再用 `100.x` 那条链接，
   并建议把「监听范围」切到「仅 Tailscale 网卡」。

## 设置项

| 项 | 说明 |
|---|---|
| 端口 | 默认 8790 |
| 监听范围 | `lan`=0.0.0.0（默认）；`tailscale`=只绑 100.x 网卡；`localhost`=仅本机 |
| token | 首次加载自动生成，可重置；重置后所有手机需重新打开新链接 |

## 开发

```bash
node scripts/check.mjs plugins/system/local.guanwenbo.session-command
node scripts/pack.mjs plugins/system/local.guanwenbo.session-command
```
## 路线图

- MVP（0.1.0）：会话列表/详情/下指令/停止，同 Wi-Fi。
- 二期（0.2.0）：计划批准（plans/pending / plans/resolve）；Tailscale 外网（面板自动检测 100.x 网卡并提示）。
- 三期（0.2.0）：按需截屏兜底（macOS screencapture，需屏幕录制权限）；完成/待批准通知（SSE notify + Web Notification，页面后台时系统通知）。

## 已知限制

- 截屏需要 macOS「屏幕录制」权限授权给 PI-Desktop（或运行它的终端）；未授权时接口返回明确指引。
- Web Notification 需要 HTTPS 或 localhost；Tailscale 的 http://100.x 场景下部分浏览器不授予通知权限，此时退化为页面内 toast。
- 计划批准后仍需在桌面确认宿主授权（与现成 Bot 插件行为一致）。