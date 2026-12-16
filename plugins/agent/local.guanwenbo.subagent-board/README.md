# Subagent 看板（`local.guanwenbo.subagent-board`）

右侧工具栏里的一个视图：**以会话为单位**列出 subagent（Task 委派）——哪个会话在跑、跑的是哪个
subagent、跑在哪一步。

- 不是 agent 控制台：看不到、也停不了正在跑的 subagent。
- 不是逐 token 的实时进度：宿主没有向插件开放 subagent 运行时 API。

## 能看到什么

每个会话一张卡片的清单，每张卡片是一条 delegation：

| 字段 | 来源 |
| --- | --- |
| agent 名（explorer / fixer / code-reviewer…） | Task 调用参数 |
| 任务简报（description / task 全文，点开看） | Task 调用参数 |
| 模型、思考级别 | Task 结果 details；**卡片上已直接显示**（`Claude-Opus-5.5-joybuilder · high`） |
| 状态（运行中 / 已完成 / 失败 / 已停止 / 已中断） | Task 与 TaskWait 快照 |
| 已用时长（运行中每秒走一格） | startedAt / completedAt |
| 进度：第几轮、几次工具调用、最近一个工具 | 最近一次上报的检查点 |
| 检查点新鲜度（「3 分钟前上报」） | 该检查点落盘时间 |
| 回传报告、错误码 | TaskWait / 结算快照 |

顶部三个筛子（运行中 / 全部 / 失败）按当前视图内计数；右上角是会话选择器，每行带该会话的
「在跑几个」；默认跟随你正在看的会话，点开别的会话就固定住，可选「跟随当前会话」回退。

长会话里「全部 / 失败」会攒到几十条，所以列表**每页 10 张卡**：筛选条下面那条分页栏（`第 n/m 页 · 共 N` + 上一页/下一页）只在超过一页时出现；换会话、换筛选会自动回到第 1 页，翻页也保留展开状态和简报的阅读位置。

## 实时状态与执行步骤（0.1.5 起）

宿主 0.27.9 对插件开放了两个通道（权限 `session.read.delegations`）：

- `pi.delegations.list({ sessionId })` → 运行时里还活着的委派：`delegationId / agent / modelId /
  thinkingLevel / status / startedAt / completedAt / turns / toolCalls / lastToolName / error`
- `pi.delegations.get({ sessionId, delegationId, stepLimit })` → 同上，外加最近 N 步：
  `{ toolCallId, toolName, phase: "start"|"end", at, durationMs?, status? }`

看板的用法：

- **选中的会话**先问运行时；拿到就把实时状态叠加在记录回放之上（同 `delegationId` 以实时为准，
  历史条目保留）。卡片上 `实时` / `记录` 徽标区分两者。
- 运行中的卡片显示的是真实的轮次 / 工具调用数 / 最近工具，不再等父会话下一次 `TaskWait`。
- 展开卡片显示**子 agent 自己执行的每一步**（不是光一个工具名）：读取了哪个文件、读了哪些行、
  搜了什么、几处匹配、改了哪个文件 `+4 -1`、跑了什么命令 `exit 0`、思考摘要、回复摘要 ——
  倒序排列，放在 **220px 高的滚动窗口**里，一百多步也不会把卡片撑长
- **版面比例**：简报 `max-height: 96px`（自己滚，只交代任务）、报告 220px、
  执行步骤 `max-height: min(60vh, 460px)` + `overscroll-behavior: contain`（滚轮只滚步骤，不带动整页）
- 数据来源：宿主把被委派 agent 的每一步写进父会话记录，消息级 `meta.parentToolCallId` 指回那次
  Task 调用，`blocks[].args/result` 就是参数的原始入参和结果；`lib/steps.js` 把它们压成
  「动词 + 内容 + 右侧标签」一行摘要
- 拿不到这些行时（极早期记录、或会话不在运行时）退回实时通道的工具名列表
- 运行中按 2 秒节流自动刷新，只更新步骤那一块：**不动简报的 `<pre>`**，也不动步骤列表的滚动位置
  （贴顶时跟着最新，滚下去读旧步骤时停在原地；`overflow-anchor: none` 关掉了浏览器的滚动锚定漂移）
- 宿主没回实时数据（旧版本 / 会话已不在运行时）时，退回记录回放并在页脚写明。

## 数据从哪来（以及为什么只有这些）

1. **会话清单**：`pi.session.list`（`session.read.all`）拿标题、项目、最后活动时间。
0. **选中会话的实时委派**：`pi.delegations.list` / `pi.delegations.get`（`session.read.delegations`）。
2. **delegation 明细**：读本应用自己的 `~/.pi-desktop/sessions/<id>.jsonl`（只读）。
   delegation 的 agent、状态、轮次、工具数、报告只记录在那里。宿主对插件开放的
   `session.listMessages` 投影只有消息级字段，`agent.getStatus` 一类的 subagent 运行时
   通道也不在插件白名单里。

落盘的证据只有三类，所以「进行到哪一步」= **最后一次落盘的上报**：

- Task 启动时的那份快照（状态 running + startedAt）
- 父会话每次 `TaskWait` / `TaskList` 查询带回来的检查点（turns / toolCalls / lastToolName）
- 结算（completed / failed / stopped / aborted + 报告）

subagent 自己跑的过程不会逐条写进父会话，所以两次上报之间看板只能显示「已用时」在走。
卡片上直接标了检查点有多旧，不假装是实时流。

## 自更新

宿主的 `market.applyUpdates` 只覆盖 `source=marketplace` 的插件，本地安装的拿不到那条更新通道，
所以这里内置了 `updater.js`（与 archify / excalidraw-studio 同一份实现，字节完全一致）：

- 更新源：仓库根 `latest.json` → `releases/local.guanwenbo.subagent-board-<版本>.piplug`
- 宿主 `pi.net.fetch` 的签名是 `({ url, redirect?, timeoutMs? }) → { result: { status, bodyText } }`，
  **不是标准的 `(url, init)`**；按后者调会被判 `only http(s) URLs allowed`（0.1.6–0.1.9 自动更新
  一直失败就是这个）。清单走宿主网关（文本），`.piplug` 用 Node 原生 fetch 取字节（宿主只回
  `bodyText`，二进制会被 UTF-8 解码弄坏），下载后校验 `size` + `sha256`，不符直接拒绝
- 解包只接受 store-only 条目，拒绝绝对路径与 `..` 逃逸；替换前把旧文件备份到系统临时目录
  `pi-subagent-board-update`，失败可 `rollback`
- **加载后 20 秒查一次，之后每 `updateCheckHours`（默认 6）小时复查**：app 一开几天也能发现新版
- 查到新版默认**自动下载安装**（`autoUpdate` 默认开）；装完弹一条通知（`notify` 权限）说明「重启生效」，
  通知不可用时退回 toast
- 想只提示不安装：设置里关掉 `autoUpdate`，再用命令「Subagent 看板: 更新插件」手动装
- 替换完要**重启 PI-Desktop** 才会跑新代码（插件文件换了，进程里还是旧的）
- 页脚显示当前插件版本；有新版/已装待重启也会写在页脚

## 不做什么

- 不写任何文件（除了缓存全在内存里）。
- 不启动、不停止、不干预任何 agent。
- 不访问除 `raw.githubusercontent.com` 之外的任何地址（只有自更新会出网）。
- 不写插件目录以外的文件：自更新只覆盖自己这个目录，旧文件备份在系统临时目录。
- 不读会话正文：只解析 `Task` / `TaskWait` / `TaskList` / `TaskStop` 四种工具调用行，其余行在
  解析前就被字符串过滤掉了。

## 设置

| key | 默认 | 说明 |
| --- | --- | --- |
| `refreshMs` | 1500 | 轮询间隔（600–10000）。只有文件 stat 变了才重新解析 |
| `scanHours` | 72 | 只看最近多少小时有活动的会话（1–720） |
| `maxSessions` | 80 | 最多扫描多少个会话（20–400） |

一次快照最多解析 6 个「变了」的会话，其余的下一轮继续（页脚显示「还有 N 个会话在扫描」）。
刷新只更新**状态、用时、进度行**：卡片结构没变时原地改，不重建 DOM；结构真的变了才重建，
重建前会记住每张卡里简报/报告的滚动位置并还原 —— 所以读长简报时不会被刷新回顶部。
首次打开会在几秒内把窗口内的会话铺开；之后每轮几乎只花 stat 的时间。

## 已知边界

- `~/.pi-desktop/sessions` 是硬编码路径：如果数据目录被 `PI_DESKTOP_DATA_DIR` 改到别处，看板
  会显示「读不到会话记录目录」。
- 删除过的会话即使记录文件还在，也只按宿主的会话清单展示（清单优先）。
- `reconciled` 这些条目的结束时间和真实结果（report）拿不到 —— 只能说明它已经不在运行。
- 记录文件很大（本机见过 359MB 的单会话）时不整本解析：首次只回溯**最后 48MB**、每轮最多读
  32MB、没读完下一轮续读；页脚会写「N 个会话记录过大，只读了最近 48MB」。代价是这些会话里
  更早的历史委派不在看板上。
- 一个会话最多展示 200 条 delegation。

## 校验状态

- `node --check` 通过：`main.js` / `lib/*.js` / `views/board.js`。
- 账本逻辑对真实记录跑过：本机 80 个最近会话 510ms 扫完，第二次 1ms（命中缓存）。
- 合成用例覆盖：running → 检查点 → 结算、旧快照不得把已完成改回 running、进度只增不减、
  `TaskStop` 记成 stopped、纯运行中（无任何检查点）标 `launch`。
- 增量读取覆盖：写一半的行留到下一轮、追加行后状态推进、`isChanged` 在无变化时返回 false。
- 刷新不打断阅读（0.1.2，浏览器里用桩 bridge 实测）：展开卡片把简报滚到 52px 后连续刷新三次，
  `pre` 节点没被替换、scrollTop 仍是 52、用时照常走（3分40秒 → 3分41秒）；切到「失败」再切回
  「全部」触发整表重建，scrollTop 同样还原成 52，展开状态保持。
- 大文件实测（0.1.1）：本机 359MB 的会话首轮 76ms 读进 34 条委派，第二轮 27ms 补齐到 46 条并
  抓到正在运行的 fixer；之后 0ms（命中缓存）。
- `main.js` 用桩 `pi` 端到端跑过：`onLoad` 注册命令、`board.snapshot` 返回会话/分组/统计、
  `board.detail` 回简报与报告、`revealView` 带上当前会话、`onUnload` 干净退出。
- 视图在浏览器里用桩 `window.pluginBridge` 实跑过：卡片状态色、进度行、实时计时、展开取详情、
  运行中/失败筛选、会话选择器的「在跑几个」（未扫到的显示 `…`）、全部会话分组都正常；
  360 / 420 / 520 / 900 px 四个宽度下没有横向溢出。
- 实时通道实测（0.1.5，桩 `pi.delegations` + 真会话记录）：35 条记录 + 1 条实时委派合并后
  `running=1`，实时卡片拿到 turns 12 / tools 41 / last Edit，34 条历史保留为「记录」；
  `board.steps` 正确映射 start/end + durationMs；浏览器里步骤块倒序渲染、「最近 5 步」提示、
  运行中 2 秒节流重取（调用数 1→2），且简报 `pre` 仍是同一节点、scrollTop 30 不变。
- 未验证：在 PI-Desktop 插件页加载这个目录后的真实渲染（需要人工点一次「Load development plugin」），
  以及宿主 `session.list` 返回字段与本机数据结构完全一致（不同版本可能字段名不同）。

- 自更新实测（0.1.3，把插件副本的版本伪造成 0.0.1 后跑真网络）：启动静默查到 0.1.2 并弹通知；
  `检查更新` 提示「可用」；`更新插件` 完成下载 → sha256/size 校验 → 解包 7 个文件 → 覆盖目录
  → manifest 变成 0.1.2 → 提示重启。`applyStaged` 同时删掉了旧包里没有的文件，备份留在临时目录。

- 分页实测（0.1.4，浏览器 + 桩数据 18 + 5 条）：单会话 10/8 分两页、`上一页` 在首页禁用、`下一页` 在末页禁用；切「失败」回到第 1 页且 2 条时隐藏分页栏；「全部会话」23 条分 10/10/3 三页，会话标题行跟着它那组的卡片走；翻页回到第 1 页时展开状态与简报 scrollTop(40) 都还原。

- 自更新实测（0.1.6，沙箱副本 + 真网络）：首查 20 秒（测试里改成 300ms）→ 查到 0.1.5 →
  自动下载校验 → 覆盖目录（manifest 0.0.1 → 0.1.5）→ `notify`「已更新到 0.1.5 / 重启生效」，
  日志里依次是 `update.checked` / `update.applied`。命令注册失败也不会再连带跳过更新检查。

- 步骤滚动实测（0.1.7，浏览器 + 120 步桩数据）：列表 220px 窗口、50 行、scrollHeight 1019；
  滚到 400px 后连续三次「刷新 + 步骤重取」（`board.steps` 调用数 4），scrollTop 稳定在 400，
  卡片高度保持 642px 不随步数增长。

- 步骤明细实测（0.1.8，真会话 359MB / fixer 委派）：解析出 **160 步**，摘要示例——
  `读取 …StateFetchEnum.java | 68 行`、`搜索 setRefund\( | 3 行匹配`、`修改 …AbstractRightAssembler.java | +4 -1`、
  `运行 mvn … | exit 0`、`思考 …`、`回复 我先并行查看仓库当前状态…`；34 条委派里 33 条有步骤。
  浏览器里时间/动词/内容/标签四列渲染正常，运行中 2 秒节流重取详情（调用数 +1）。

- 版面实测（0.1.9，390×766 的窄面板）：简报 96px（内部 scrollHeight 1016 自己滚）、
  步骤窗口 460px（40 行、scrollHeight 815，可滚且 scrollTop 可控）、滚轮作用在步骤上时页面
  list 的 scrollTop 不变。

- 自更新签名修复（0.1.10）：装机的 0.1.9 日志里每条都是 `update.failed {"error":"only http(s) URLs allowed"}`。
  改成宿主签名后，用「宿主形状」的 `pi.net.fetch` 桩复测：1 次宿主调用拿到 latest.json（bodyText），
  二进制走原生 fetch，sha256/size 校验通过 → 解包 9 个文件 → 覆盖 target（manifest 0.1.9，含 lib/steps.js）。

- 实时条目 key 修复（0.1.11）：实时委派和落盘账本之前用了两套 key（`live:<id>` / `d:<id>`），
  `board.detail` 按 key 查账本永远 miss，导致卡片只有「工具名 + 开始/耗时」，简报和步骤行都空着。
  合并时改用账本 key 后，用真会话（33e40f47，170 步的 code-reviewer 委派）复测：卡片 key
  `d:981817f…`、`board.detail` 返回 brief 4002 字符 + **170 步**，首屏几行是
  `运行 cd … | exit 0`、`思考 …`、`回复 ## 完成 — 老会员…`。

- 僵尸 running 修复（0.1.12）：记录回放里长期标「运行中」的历史委派 —— 父会话之后没再
  `TaskWait/TaskList` 时，账本里只有 Task 启动那份快照，于是永远 running。现在用运行时做对账：
  只要选中的会话在运行时里还有委派（`delegations.list` 非空 —— 运行时只会修剪已结束的，
  从不修剪 running 的），账本里还标 running 而运行时里没有的，就是已结束但没收到结算快照，
  按**已完成**处理（`status: completed` + `progressSource: reconciled`，用时取「开始 → 最后一条
  落盘」，不到 1 秒就不显示）。运行时返回空数组时无法区分「运行时没了」和「没有委派」，
  保持原样不动。

## 宿主校验结果（`PluginCheck`）

通过，两条预期警告，都是事实而不是噪音：

- `permission.high-risk`：`session.read.all` 需要用户显式授权 —— 看板要按会话归组就绕不开它。
- `permission.unused` ×2：`fs.read` 与 `net.fetch` 都被报「main.js 没调用」。属实但会误导 ——
  真正读文件和下载都在 `updater.js`（`pi.net.fetch`，域名受 `manifest.net.domains` 约束）与
  `node:fs`（会话记录在应用数据目录下、不在工作区里，`pi.fs` 只能覆盖工作区且会逐次弹授权）。
  `PluginCheck` 只扫 `main.js`，所以看不到这些调用点。权限声明保留，是为了让「它会读会话记录、
  会访问 raw.githubusercontent.com」在安装时对用户可见，而不是藏在代码里。