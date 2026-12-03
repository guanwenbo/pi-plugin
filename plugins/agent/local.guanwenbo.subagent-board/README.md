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
| 模型、思考级别 | Task 结果 details |
| 状态（运行中 / 已完成 / 失败 / 已停止 / 已中断） | Task 与 TaskWait 快照 |
| 已用时长（运行中每秒走一格） | startedAt / completedAt |
| 进度：第几轮、几次工具调用、最近一个工具 | 最近一次上报的检查点 |
| 检查点新鲜度（「3 分钟前上报」） | 该检查点落盘时间 |
| 回传报告、错误码 | TaskWait / 结算快照 |

顶部三个筛子（运行中 / 全部 / 失败）按当前视图内计数；右上角是会话选择器，每行带该会话的
「在跑几个」；默认跟随你正在看的会话，点开别的会话就固定住，可选「跟随当前会话」回退。

## 数据从哪来（以及为什么只有这些）

1. **会话清单**：`pi.session.list`（`session.read.all`）拿标题、项目、最后活动时间。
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

## 不做什么

- 不写任何文件（除了缓存全在内存里）。
- 不启动、不停止、不干预任何 agent。
- 不出网。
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
- 未验证：在 PI-Desktop 插件页加载这个目录后的真实渲染（需要人工点一次「Load development plugin」），
  以及宿主 `session.list` 返回字段与本机数据结构完全一致（不同版本可能字段名不同）。

## 宿主校验结果（`PluginCheck`）

通过，两条预期警告，都是事实而不是噪音：

- `permission.high-risk`：`session.read.all` 需要用户显式授权 —— 看板要按会话归组就绕不开它。
- `permission.unused`：`fs.read` 报了「没调用 `pi.fs.*`」。确实没调用：会话记录在应用数据目录
  下、不在工作区里，`pi.fs` 只能覆盖工作区且会逐次弹授权，所以这里用 `node:fs` 直读同一批文件
  （路径固定在 `~/.pi-desktop/sessions`，只读 `*.jsonl`）。权限声明保留，是为了让「它会读文件」
  这件事在安装时对用户可见，而不是藏在代码里。