# session-command 安全加固方案（借鉴上游 LAN WebUI 设计，不搬代码）

版本基线：v0.3.0。约束：只改插件目录；不改宿主；不新增数据库 schema（设备状态存插件 settings JSON）；
不引入新依赖（仅 Node 内置 crypto）；PWA / Tailscale / Cloudflare Tunnel / 截屏 / 计划批准全部不回退；
升级后已配对手机不被踢下线（`?token=` 旧链接保留过渡兼容）。

上游参考（只读设计，源码不在本仓库 main）：
`git -C ~/piAgent/pi-dekstop-self show upstream/main:apps/desktop/electron/main/lan-webui/{server,state,tool-approvals}.ts`
及 `docs/adr/lan-webui-{code-pairing,tool-approvals,permission-parity}.md`、`docs/spec/01-product/03-lan-webui-mvp.md`。
上游 7600 行且依赖宿主 schema 迁移（turns.permission_ceiling，与本地 v34/v35 号段冲突）——绝不迁移。

核实结论：
- 工具审批通道存在：`agent/pendingInteractive`（read）+ `tool/resolvePermission`（dangerous, confirm:true）。
- 上游常量：CODE_TTL=5min、CODE_ATTEMPTS=5、MAX_DEVICES=16、LABEL_MAX=60、cookie 30 天、tokenHash=SHA-256、csrf=HMAC。
- 隧道坑：Host 允许列表必须含隧道域名，否则开隧道即全 403。

---

## ① 6 位一次性配对码 → 设备 cookie（替代「token 放 URL」）

### 设计
- 桌面面板生成 6 位码（`crypto.randomInt(0,1_000_000)` 补零），仅内存态：`{value, expiresAt(5min), attempts(0)}`。
  只有桌面能生成（`onPanelInvoke`）；用掉即废；5 次失败作废；过期作废。
- `POST /api/pair {code, label?}`：`timingSafeEqual` 校验 → 消费码 → 建设备
  `{id, label(≤60), tokenHash, expiresAt(30天), toolApprovals:false}` → 下发随机 256-bit cookie
  `sc_session`（`HttpOnly; SameSite=Strict; Path=/; Max-Age=30天`），服务端只存 SHA-256 校验值。
  设备列表持久化到 `settings.devices`（重启可恢复，符合上游 D688 修正案）；码与活连接随进程消亡。
- 鉴权双轨：cookie → 按 tokenHash 找设备；**旧 `?token=`/Bearer == settings.token 仍有效**（映射为合成
  `legacy` 设备，可被「重置 token」吊销）。新设备不受 token 轮换影响。
- 逐设备查看/吊销：面板 `devices.list` / `devices.revoke{id}`；吊销即删设备记录，cookie 立即失效。
- 扫码不自动提交：QR/链接把码放 URL **fragment**（`#code=123456`），页面本地读取后要求显式点「配对」才 POST。

### 改哪些文件
- `main.js`：码生成/校验/消费、设备存储、cookie 鉴权、pair/devices 路由、CSRF（见②）。
- `web/index.html` + `web/app.js`：配对屏（码输入 + 显式提交）、cookie 会话态、fragment 处理。
- `renderer/index.html`：生成码对话框（披露授权范围）、设备列表 + 吊销按钮。

### 接口契约变化
- 新增 `POST /api/pair`、`GET /api/devices`（桌面侧走面板通道）、`POST /api/devices/revoke`。
- 新增 `GET /api/session-info` → `{csrf, deviceId, label, toolApprovals}`。
- 旧 `?token=` 全部接口保持不变（兼容）。

### 兼容与回滚
- `settings.token` 保留；旧链接继续可用。新增 `settings.devices`（纯 JSON，无 schema 迁移）。
- 回滚到旧版：旧代码忽略 devices/cookie，仍认 `?token=`，已配对手机若只用 cookie 会需重新用旧链接——
  故 PWA 配对成功后**同时保留 token 兜底**（localStorage 存 token），确保降级不掉线。

### 测试（smoke 扩展）
正确码→cookie+csrf；错码×5→作废；过期码→拒；已消费码复用→拒；cookie 鉴权通；吊销设备→401；
旧 token 仍通；重置 token 不影响 cookie 设备；fragment 不自动提交（需显式 POST）。

---

## ② Host / Origin 校验 + mutation CSRF（DNS rebinding 防护）

### 设计
- `sameOrigin(req)`：`Host` 必须 ∈ 允许集合；`Origin`（若存在）必须等于对应 scheme+host。否则 403。
  **允许集合 = {绑定地址:port, 127.0.0.1:port, localhost:port, 隧道域名(运行中)}**，随绑定/隧道状态动态更新。
- CSRF：`csrfFor(token)=HMAC-SHA256(token,"sc-csrf-v1")`。cookie 鉴权的 mutation（prompt/abort/plan.resolve/
  tool.resolve/pair/devices.revoke）必须带 `X-CSRF-Token` 且 `timingSafeEqual` 匹配；否则 403。
  旧 token 请求暂豁免（过渡），README 注明。
- 静态页也过 Host 校验（rebinding 防护覆盖全站）。

### 改哪些文件
- `main.js`：allowedHosts 维护、sameOrigin 中间件、csrf 校验、session-info 下发 csrf。
- `web/app.js`：启动取 csrf，mutation 带 `X-CSRF-Token`。

### 接口契约变化
- 所有路由新增 Host/Origin 前置校验；cookie mutation 新增 CSRF 头要求。

### 兼容与回滚
- 隧道域名加入允许集合是关键兼容点（否则开隧道全 403）。
- 回滚：旧版无此校验，直接降级即可，无状态残留。

### 测试
错误 Host→403；错误 Origin→403；cookie mutation 缺 csrf→403、带 csrf→通；隧道运行时隧道 Host 放行；
绑定切换后允许集合更新。

---

## ③ 默认只绑具体地址（绝不 wildcard）

### 设计
- 移除 `0.0.0.0`。`bind` 取值：`localhost`(127.0.0.1) / `tailscale`(100.x) / `address:<具体IP>`。
  **默认 localhost**（最安全）；面板提供「检测到的网卡 IP」下拉选具体 LAN 地址。
- `currentBind()` 永远返回具体 IP；`startServer` 绑该 IP。
- 隧道 target 跟随绑定地址（绑 LAN IP 时隧道 target 用该 IP，而非写死 127.0.0.1）。

### 改哪些文件
- `main.js`：currentBind、startServer、startTunnel target、网卡枚举。
- `renderer/index.html`：绑定选择器（localhost / tailscale / 具体 LAN IP 列表）。

### 接口契约变化
- `session-command.save` 的 `bind` 取值集合变化；status 返回可选地址列表。

### 兼容与回滚
- 旧 `settings.bind="lan"` 加载时迁移为「主 LAN 具体 IP」（保持原可达性）；找不到则 localhost。
- 回滚旧版：旧代码把未知 bind 当 0.0.0.0，行为退回原状，无破坏。

### 测试
bind 永不为 0.0.0.0；选定 IP 可达；隧道 target 与绑定一致；旧 "lan" 迁移正确。

---

## ④ 工具级单次审批（Allow once / Deny）——硬约束已核实

### 设计（通道存在，实施首步运行时再确认）
- 首步：`pi.desktop.listOperations()` 确认含 `agent/pendingInteractive` 与 `tool/resolvePermission`；
  缺失则功能关闭并写进 README「已知限制」，不硬造。
- 轮询 `agent/pendingInteractive [{sessionId}]` → `{asks, permissions[]}`；仅展示白名单
  **Bash / Write / Edit** 的待审批请求（对齐上游），卡片显示操作标签 + 不透明 id（不暴露命令/路径/内容）。
- `POST /api/tool/resolve {sessionId, requestId, turnId, decision}` → `tool/resolvePermission`
  `[{requestId, decision}]`，`confirm:true`；decision 仅 `allow-once` / `deny`（**不提供 allow-session**）。
- 设备级开关 `device.toolApprovals`（默认 false，对齐上游）：仅该设备开启时才显示/可裁决；
  吊销设备或回合结束即失效。

### 改哪些文件
- `main.js`：pendingInteractive 轮询、tool/resolve 路由、设备开关。
- `web/app.js` + `web/index.html`：审批卡片（Allow once / Deny）。
- `renderer/index.html`：设备 toolApprovals 开关。

### 接口契约变化
- 新增 `GET /api/tools/pending?id=`、`POST /api/tool/resolve`；session-info 含 toolApprovals。

### 兼容与回滚
- 纯新增；默认关闭，不影响现有计划批准。回滚即移除路由。

### 测试
mock pendingInteractive 返回 Bash 请求→出卡；allow-once→网关收到 confirm:true；deny 同；
非白名单工具不显示；设备未开启→无卡；运行时缺通道→功能关闭 + README 限制。

---

## ⑤ /api/prompt 幂等键（优先级最低）

### 设计
- 客户端每次发送生成 `Idempotency-Key`（UUID），重试复用同一 key。
- 服务端内存 Map（key→result，TTL 60s，容量上限）：同 key 命中直接返回缓存，不重复 `agent/prompt`。

### 改哪些文件
- `main.js`：幂等缓存 + prompt 路由读头。
- `web/app.js`：发送生成 key、重试复用、pending 期间禁按钮（已有）。

### 测试
同 key 两次→仅一次 agent/prompt；不同 key→两次；过期后同 key→重新执行。

---

## 实施顺序与验收
1. ③ 绑定收口（最小、独立）→ 2. ② Host/Origin/CSRF → 3. ① 配对码/设备 → 4. ④ 工具审批（先运行时确认通道）→ 5. ⑤ 幂等。
每步独立可回滚；全部完成后跑扩展 smoke + 浏览器实测，确认 PWA/Tailscale/Tunnel/截屏/计划批准无回退，
旧 `?token=` 链接仍可用，再发 v0.4.0。