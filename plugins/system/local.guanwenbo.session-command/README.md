# 会话指挥中心（local.guanwenbo.session-command）

手机远程指挥 PI-Desktop 会话：实时进度面板、下指令、叫停、计划批准、工具单次审批、截屏兜底。

## 架构

```
手机 PWA ──HTTP+SSE──> 插件后台服务（background.service）
                          │ pi.desktop.invoke（desktop.control 官方网关）
                          ├─ session/list · session/get        会话列表/详情
                          ├─ agent/prompt · agent/abort        下指令/叫停
                          ├─ plans/pending · plans/resolve     计划批准
                          ├─ agent/pendingInteractive          待审批工具
                          ├─ tool/resolvePermission            工具单次授权
                          └─ session:turnEnded 事件             实时刷新信号
```

## 安全模型（v0.4.0）

- **只绑具体地址**：`localhost` / `tailscale` / `address:<IP>` 三选一，**永不监听 `0.0.0.0`**，默认仅本机。
- **Host / Origin 校验**：全站（含静态页）校验 `Host` 必须命中允许集合（绑定地址、127.0.0.1、
  localhost、运行中的隧道域名），`Origin` 若存在必须同源。用于阻断 DNS rebinding。
- **一次性配对码**：桌面生成 6 位数字码，5 分钟有效、用掉即废、错 5 次作废；配对成功换取
  `HttpOnly; SameSite=Strict` 设备 cookie（服务端只存 SHA-256 校验值，30 天）。
- **逐设备吊销**：面板可单独吊销某台设备，不影响其他设备；不像旧式 token 轮换会踢掉所有人。
- **CSRF**：cookie 会话的写操作必须带 `X-CSRF-Token`（HMAC-SHA256 派生）。
- **工具单次审批**：仅 `Bash` / `Write` / `Edit`，仅 `allow-once` / `deny`，且需在该设备上显式开启；
  卡片只显示工具名与不透明 id，**不暴露命令、路径或文件内容**。

## 使用

1. 安装/加载插件后，命令面板执行「会话指挥中心: 打开设置面板」。
2. 面板选监听地址：仅本机 / 仅 Tailscale / 某张网卡 IP（手机同 Wi-Fi 需选网卡 IP）。
3. 点「生成配对码」，手机打开站点（`http://<地址>:<端口>/`）输入 6 位码完成配对。
4. **外网访问（推荐）**：Mac 与手机都登录同一 Tailscale 账号；面板把「监听地址」切到
   「仅 Tailscale（100.x）」，手机浏览器打开 `http://100.x.y.z:端口/` 即可，任何网络（4G/5G）都通。
   手机零安装的备选：面板里「公网入口（隧道）」选后端后开启，把生成的 HTTPS 链接发到手机即可
   （不需要任何账号）。详见下节「公网入口（隧道）」。

## 公网入口（隧道）· 手机零安装的备用通道

面板的「隧道后端」有四档，默认 `自动`：

| 后端 | 依赖 | 说明 |
|---|---|---|
| `自动` | — | 按 Cloudflare → localhost.run → pinggy 依次尝试，任一成功即停 |
| `Cloudflare Tunnel` | `brew install cloudflared` | 免账号 quick tunnel，**会被限流（实测 429 `Tunnelstore request failed`）** |
| `localhost.run（SSH）` | 系统自带 `ssh` | 免账号，链接形如 `https://<hash>.app.lhr.life`；免费线路有限速，重启即换域名 |
| `pinggy.io（SSH）` | 系统自带 `ssh` | 免账号，`-p 443`；部分网络下 443 不可达 |

选好后点「开启公网入口」，面板会给出 HTTPS 链接；手机打开该链接输 6 位配对码即可，**无需安装任何 App**。
域名会随重启变化，长期固定入口仍然推荐 Tailscale。

## 设置项

| 项 | 说明 |
|---|---|
| 端口 | 默认 8790 |
| 监听地址 | `localhost`（默认）/ `tailscale` / `address:<具体 IP>`；旧 `lan` 自动迁移为主网卡 IP |
| 配对码 | 6 位、5 分钟、一次性；仅桌面可生成 |
| 设备 | 逐台查看到期时间、开关工具审批、吊销 |
| 旧式 token | 保留用于兼容旧链接与应急；重置只影响旧链接，不影响已配对设备 |

## 兼容策略

- 旧 `?token=` / `Authorization: Bearer` 链接**继续可用**（过渡期），PWA 会同时保留 token 兜底，
  升级后已配对的手机不会被踢下线。
- 旧 token 请求**过渡期豁免 CSRF**（否则旧链接无法写操作）；新配对设备必须带 CSRF。

## 开发

```bash
node scripts/check.mjs plugins/system/local.guanwenbo.session-command
node scripts/pack.mjs plugins/system/local.guanwenbo.session-command
```

## 已知限制

- **Cloudflare Tunnel 在本机不可用（已实测）**：装了京东 360buyAD 网络过滤的机器上，
  cloudflared 找边缘节点要先查 SRV 记录（`_v2-origintunneld._tcp.argotunnel.com`），
  该查询由 Go 标准库直接读 `/etc/resolv.conf` 发出，**不经过 `/etc/resolver`**，
  因此会被劫持成 `hijack.serv.360buyAD.local` 导致边缘发现失败；此外免账号 quick tunnel
  还有 Cloudflare 频率限制（实测 429 Tunnelstore request failed）。
  → 外网请用 Tailscale（实测可用）。
- **工具审批依赖宿主网关**：需宿主提供 `agent/pendingInteractive` 与 `tool/resolvePermission`。
  运行时若探测不到，会关闭该功能并在界面提示「当前宿主不支持工具审批」，不会伪造通道。
- **只有单次授权**：没有「本回合内允许」，一条指令触发多次工具调用时需逐次点确认。
- **旧 token 过渡期豁免 CSRF**：为保证旧链接不掉线，该豁免存在期间旧链接的写操作不受 CSRF 保护；
  建议日常改用配对码（见上）。
- **截屏需屏幕录制权限**：macOS「系统设置 → 隐私与安全性 → 屏幕录制」授权给 PI-Desktop；
  未授权时接口返回明确指引而非静默失败。
- **Web Notification 需 HTTPS 或 localhost**：Tailscale 的 `http://100.x` 场景下部分浏览器不给通知权限，
  会自动退化为页面内 toast。
- **计划批准后仍需桌面确认宿主授权**（宿主安全策略，插件不绕过）。

## 路线图

- v0.3.0：会话指挥 / 计划批准 / 截屏 / 通知 / Cloudflare Tunnel / 依赖自动安装 / resolver 网络解锁。
- v0.4.0：绑地址收口、Host-Origin 校验 + CSRF、配对码与逐设备吊销、工具单次审批、指令幂等。
- v0.5.0：公网入口改为多后端（Cloudflare / localhost.run / pinggy）+ 自动降级链。
- v0.5.1：识别 Tailscale Funnel 域名并加入 Host 白名单，把 Funnel 链接直接列进访问地址。
- v0.5.2：手机端断线自愈——SSE 按 1→10s 退避自动重连，重连后补一次刷新；启动失败按 1→8s 退避重试，
  修掉 PI-Desktop 重启后页面卡死、必须手动刷新的问题。
- v0.5.3：手机端对齐桌面——会话按项目分组（可折叠、记住折叠状态）、新增模型切换（`providers/list`
  → `session/configure`）、发送后立刻清空输入框并显示「发送中…」，失败还原内容，成功补两次刷新。
- v0.5.4：模型切换改为「用该模型新建会话」（`session/create`，write 级，**不需要桌面确认**）。
  宿主把同会话改模型（`session/configure`）标为 dangerous，确认框只有 Deny / Allow once，
  人在外面没法点；`agent/prompt` 的请求类型也不含 modelId，因此新建会话是唯一零确认路径。
  代价：新会话不继承当前对话历史。
- v0.5.5：公网首屏提速——CSS/JS 内联进首页（一次往返），首页与资源加 ETag；
  页面显示连接状态与重试次数。
- v0.5.6：新增「公网入口」设置项（`extraHosts`）——把自建反代/中转的地址（如 `47.93.179.53:8443`）
  加入 Host 白名单并列入访问链接。国内自建中转实测 50-80ms，Funnel 为 3-6s。
- v0.5.7：README 增加「多宿主机：每台机器一个公网端口」——含 ECS 反代块一键命令、macOS launchd 模板、验证与排查对照。
- v0.5.8：手机端可上传文件/图片。`POST /api/upload` 把字节流写进该会话的 **scratch 目录**
- v0.5.9：手机端显示配对剩余天数并可一键续期。`/api/session-info` 增加 `expiresAt` / `validDays`；
  新增 `POST /api/device/renew`（续一个完整周期并重新下发同值 cookie）；7 天内按钮提示「即将过期」。
- v0.5.10：旧 token 链接时明确提示「没有有效期、不能续期」，并给「用配对码重新配对」入口。
- v0.5.11：新建会话可选**思考强度**（默认 / 关 / 极低 / 低 / 中 / 高 / 很高 / 最大），
  随 `session/create` 的 `thinkingLevel` 下发；当前会话未支持的档位弱化显示，最终由宿主按目标模型校验。
- v0.5.12：手机端可**新建会话与项目**。列表页「＋ 新建会话」→ 选项目 / 模型 / 思考强度；
  「＋新项目」填 Mac 绝对路径即建立。项目绑定必须用 `session/moveProject`——实测 `session/create`
- v0.5.13：手机端可**隐藏会话**（只过滤手机列表，不改动、不删除任何数据，也不需要任何确认），
  列表底部提供「恢复已隐藏的 N 个会话」。删除会话仍是宿主的 dangerous 操作，只能在桌面确认。
- v0.5.14：列表页并列「＋ 新建会话 / ＋ 新建项目」，后者打开面板并直接展开路径输入；
  修掉 `openModelPicker` 在没有当前会话时直接 return 的问题（原先只能从会话详情里打开）。
- v0.5.15：手机手势——**返回手势/Android 返回键**回到列表（pushState + popstate，此前会直接退出页面）；
  **左滑会话卡片**即隐藏（跟手位移 + 松手回弹 + 抑制误触点击）；**列表下拉**刷新。
- v0.6.0：手机端**排队发送 + 实时回合状态**。运行中再发指令会进本地队列（回合结束后自动发下一条，
  失败放回队首不丢），顶部显示「⏳ 正在处理 · 已 N 秒 · 排队 M 条」；`/api/session` 附带 `status`
- v0.6.1：修「列表里点会话有时进不去」。原因两个：① 左滑手势对**任何**触摸都设置了 400ms
  点击抑制；② 列表每 3 秒被 SSE tick 重建，逐卡片绑定会在手指按下/抬起之间失效。
- v0.6.2：详情页头部改为可折叠——一行摘要（状态徽标 + 项目路径）+ ▸/▾，
  点开展开「模型 / 看屏幕 / 隐藏」，折叠状态记在 localStorage；「加载更早消息」留在面板外。
- v0.6.3：左滑改为**露出「隐藏」按钮**（不再一滑就隐藏，避免误触），再点按钮才隐藏；
  滑开后再点卡片先收起；滑动时竖向手势优先交给页面滚动。
- v0.6.4：左滑手感对齐 iOS——方向锁定（8px 判定横/竖）、拖动期无过渡、越界橡皮筋阻尼、
  半开吸附（按钮宽的 45%）、快速轻扫按速度（0.4 px/ms）判定、一次只开一行、点空白收起、
- v0.6.5：修「慢慢左滑却进了详情」。原因：方向锁定判成竖向时提前 return，没设点击抑制，
  松手的 click 照常跳转。现在只要在卡片上位移 >6px（横竖都算）就抑制点击 500ms；
- v0.6.6：触摸设备的导航改由 `touchend` 决定，合成 click 一律作废（此前靠 500ms 时间窗口，
  部分浏览器仍会跳转）。未拖动 → 进详情/点按钮/收起；拖动过 → 只做吸附，绝不跳转。
- v0.6.7：左滑改为 iOS full swipe——按钮先渐进露出、红色区域随滑动变宽；
  继续左滑过（按钮宽 + 110px）或快速甩出，整条卡片滑走并直接隐藏，**无需再点按钮**。
- v0.6.8：full swipe 判定改为**屏宽的 1/4**（原来固定按钮宽 +110px 太远），
  以 400px 宽手机为例约 100px；快速甩出仍按速度判定。
- v0.6.9：修「刷新后约 2 秒点哪都没反应」。原因是列表容器 `#list-view` 初始带 `hidden`，
  首屏要等 `/api/session-info` 回来才显示；首次失败后重试间隔又正好 2 秒。
- v0.7.0：详情页折叠面板里显示**会话 ID** 并提供「复制 ID」；HTTP 明文环境下
  `navigator.clipboard` 不可用，自动回退 `execCommand('copy')`。
  现在列表立即渲染并显示「正在连接…」，首次重试 400ms，状态条可点立即重试。
  桌面鼠标仍走 click，不受影响。
  同时把按钮宽度 80→72、吸附比例 45%→30%、轻扫速度 0.4→0.3，左滑更容易出按钮。
  Android 轻振动反馈（iOS Safari 不支持 web 振动，会静默跳过）。
  改为事件委托 + 内容未变时不重建 DOM（仅在真的拖动时才抑制点击）。
  （含 `isRunning`），此前详情页永远显示「空闲」，看不出是否卡住。
  的 `projectId` 会被宿主忽略、`project/set` 也不影响新建会话归属。
  （宿主只接受 scratch / attachments / 项目目录内的附件路径，写 system tmp 会被拒），
  再把 `{path,name,kind,mimeType,size}` 交给 `agent/prompt` 的 attachments；单文件上限 20MB、每次最多 6 个。

## 公网访问的三种形态（手机零安装优先）

| 形态 | 手机要装什么 | 链接是否固定 | 前置条件 |
|---|---|---|---|
| **Tailscale Funnel** | 不装 | ✅ 固定 `https://<host>.<tailnet>.ts.net` | Mac 装 Tailscale 并登录；后台开启 HTTPS Certificates 与 Funnel |
| SSH 隧道（localhost.run） | 不装 | ❌ 每次重启换域名 | 系统自带 ssh |
| Cloudflare quick tunnel | 不装 | ❌ 每次重启换域名 | cloudflared；免账号通道常被限流（实测 429） |
| Tailscale 组网（`http://100.x`） | 必须装 Tailscale | ✅ 固定 | 手机能装 Tailscale |

**Funnel 配置要点**（一次性）：

1. Mac 安装 Tailscale App 并登录（`100.x` 地址可用即可）。
2. 后台开 HTTPS 证书：<https://login.tailscale.com/admin/dns> → 启用 **HTTPS Certificates**。
   未开启时 `tailscale cert` 会报 `your Tailscale account does not support getting TLS certs`，Funnel 也会报
   `Funnel is not enabled on your tailnet`。
3. 后台开 Funnel：命令 `tailscale funnel --bg <端口>` 会直接打印启用链接。
4. 发布端口：`tailscale funnel --bg 8790`（插件默认端口），然后
   `tailscale funnel status` 应显示 `https://<host>.<tailnet>.ts.net` → `proxy http://127.0.0.1:8790`。

Funnel 会把请求的 `Host` 设成 ts.net 域名，插件会自动把本机 Tailscale DNS 名加入 Host 白名单
（`tailscale status --json` 的 `Self.DNSName`，缓存 5 分钟）；没装/未登录时该逻辑静默跳过，不影响其他入口。

## 多宿主机：每台机器一个公网端口

一条公网地址只能对应**一台**宿主机的一条隧道。多台机器按「一机一端口」扩：

```
手机 → http://<ECS_IP>:<公网端口> → nginx(同号端口) → ECS 127.0.0.1:<同号端口> → SSH 隧道 → 该宿主机 127.0.0.1:8790
```

约定：**公网端口与 ECS 本地隧道端口用同一个号**，按机器顺序分配（例：Mac-A=8443、Mac-B=8444、Mac-C=8445）。
下文以第二台 Mac、端口 `8444` 为例。

### 1. 阿里云安全组
入方向放通 TCP `8444`（授权对象按需，公网访问填 `0.0.0.0/0`）。

### 2. ECS 加一个反代块（在任意机器执行一条命令）

```bash
ssh root@<ECS_IP> 'PORT=8444 bash -s' <<'OUTER'
set -e
CONF=/etc/nginx/sites-available/session-command-$PORT
cat > "$CONF" <<INNER
server {
    listen $PORT;
    server_name _;

    # SSE 需要实时透传，禁止 nginx 缓冲
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;

    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        # 原样透传 Host（含端口），插件按 Host 白名单校验
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header Connection "";
    }
}
INNER
ln -sf "$CONF" /etc/nginx/sites-enabled/session-command-$PORT
nginx -t && systemctl reload nginx
OUTER
```

### 3. 那台宿主机建常驻隧道（macOS / launchd）

存成 `~/Library/LaunchAgents/com.guanwenbo.session-command-tunnel.plist`，
把两处 `8444` 和 `root@<ECS_IP>` 换成实际值：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.guanwenbo.session-command-tunnel</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/ssh</string>
    <string>-N</string>
    <string>-o</string><string>BatchMode=yes</string>
    <string>-o</string><string>ExitOnForwardFailure=yes</string>
    <string>-o</string><string>ServerAliveInterval=20</string>
    <string>-o</string><string>ServerAliveCountMax=3</string>
    <string>-o</string><string>StrictHostKeyChecking=accept-new</string>
    <string>-R</string><string>127.0.0.1:8444:127.0.0.1:8790</string>
    <string>root@&lt;ECS_IP&gt;</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>/Users/&lt;用户名&gt;/Library/Logs/session-command-tunnel.log</string>
  <key>StandardErrorPath</key><string>/Users/&lt;用户名&gt;/Library/Logs/session-command-tunnel.log</string>
</dict>
</plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.guanwenbo.session-command-tunnel.plist
launchctl print gui/$(id -u)/com.guanwenbo.session-command-tunnel | grep -E "state|pid"
```

### 4. 验证隧道

```bash
# ECS 上应出现 sshd 监听该端口
ssh root@<ECS_IP> "ss -lntp | grep 8444"
# 本机插件在跑
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8790/
```

### 5. 插件面板填公网入口

命令面板 →「会话指挥中心: 打开设置面板」→「公网入口」填 `<ECS_IP>:8444` →「保存并重启服务」。
该值会进 Host 白名单并列入访问链接；**不填就是 403**。

### 6. 手机

打开 `http://<ECS_IP>:8444/`，用**该宿主机**桌面面板生成的配对码配对一次。
配对与设备列表每台宿主机各自独立（有效期 30 天），互不影响。

### 排查对照

| 现象 | 原因 |
|---|---|
| `403 FORBIDDEN_ORIGIN` | 面板「公网入口」没填 / 没保存（Host 不在白名单） |
| `502` 或空响应 | 隧道没连上：ECS 上 `ss -lntp \| grep <端口>` 看不到 sshd 监听 |
| 连接超时 | 阿里云安全组没放通该端口 |
| 页面正常但接口 401 | 该宿主机上还没配对，用它的配对码重新配对 |

## 手机上传附件（图片 / 文件）

手机端输入框上方的「📎 附件」可多选图片或文件，选完先上传、再随下一条指令一起发出。

- 落盘位置：`<数据目录>/scratch/<会话 id>/session-command-uploads/<uuid>.<ext>`
  必须在该会话目录内，否则宿主会报 `Attachment path is outside the session roots`
- 下发白名单：只有本进程刚上传过的路径才会传给宿主（内存 Set），不接受的路径直接丢弃
- 限制：单文件 20MB、单次最多 6 个；宿主对图片另有约 10MB 的图像内联上限
- 失败不丢内容：上传失败会 toast 提示；发送失败会把文字还原、附件保留在待发列表

## 配对有效期与续期

- 每台手机配对后 30 天有效；手机列表页顶部显示「本机配对有效：还剩 N 天」
- 点「续期」调用 `POST /api/device/renew`，把到期时间推后一个完整周期（30 天）并重新下发 `sc_session` cookie
- 剩余 ≤7 天时按钮文案变成「续期（即将过期）」，主动提醒
- 旧 token 链接没有配对记录，接口返回 400（提示改用配对码）
- 续期只影响**当前这台**手机；其他设备的到期时间不变（桌面面板可逐台吊销）

## 新建会话 / 项目（手机端）

- 列表页顶部「＋ 新建会话」打开面板：**项目 → 思考强度 → 模型**，点模型即创建并进入新会话
- 面板里「＋新项目」填一个 Mac 上的绝对路径（如 `/Users/you/新项目`）即可建立并选中
- 实际调用顺序：`session/create` → `session/moveProject { sessionId, projectPath }`
  - 实测坑 1：`session/create` 的 `projectId` 被忽略，返回的 `projectPath` 仍是 null
  - 实测坑 2：先 `project/set` 改活动项目也不会让新会话归属该项目（且会改动桌面端当前项目，已弃用）
  - 实测坑 3：`project/set` 的入参是**位置参数** `[path]`，不是 `[{ path }]`（否则报 `path required`）

## 隐藏会话（手机端，零确认）

- 会话详情页右上「隐藏」→ 该会话从手机列表移除；**数据不动**，桌面端照常可见
- 列表底部出现「恢复已隐藏的 N 个会话」，一键全部恢复
- 实现：`settings.hiddenSessions` 存 `{id,title}`，`/api/state` 按 id 过滤并返回 `hiddenCount`；
  接口 `POST /api/hidden {id,hidden}` 或 `{restoreAll:true}`
- 为什么不提供手机端删除：`session/delete` 是宿主 **dangerous** 操作，每次都要在 Mac 上点确认，
  远程场景等于不可用；所以只做了不改动数据的隐藏
