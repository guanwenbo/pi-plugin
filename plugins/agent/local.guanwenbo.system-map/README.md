# System Map · 系统能力地图

给一个「历史仓库」生成**能力地图**：入口清单 + 调用链摘要 + 按模块聚合的能力卡片。
目的让后续 agent 先看地图再读代码，不用每次重新理解整个系统。

地图是**导航**，不是文档：只回答「有哪些能力、对外入口是什么、下钻到哪个类」，规则/表结构/算法去看代码。

## 内容

| 文件 | 作用 |
| --- | --- |
| `skills/system-map.md` | 技能正文：硬规则、七类入口口径、链路扫描口径、模块归类、踩过的坑、校验与刷新 |
| `scripts/smlib.py` | 公共库：自动发现 `*/src/main/java` 源码根、读取 `doc/system-map/modules.json`、`auto_module` 兜底 —— 脚本里**不写死任何仓库** |
| `scripts/scan.py` | 扫入口：JSF provider（全仓 `*jsf-provider*.xml`）、`@*Mapping`、`JmqConsumerRegister`、liteflow chain、easyjob、下游 consumer → `index.json` |
| `scripts/chain.py` | 从每个入口 BFS 调用链（≤8 层），解析「字段类型 → 接口 → 实现类」，收集表 / JimDB key / Ducc 开关 / RPC / MQ / 锁 / 事务 → `chains.json` |
| `scripts/condense.py` | 按「写入地图 / 不写入」规则把链路压成 `index.json` 的 `digest`（flow ≤10 步、表、缓存 key、开关、下游、MQ、风险点） |
| `scripts/render_module.py` | 由 digest 渲染 `modules/*.md`（`<repo> ALL` 一次全出） |
| `scripts/verify.py` | 自检：坐标可点性 / 独立枚举覆盖差集 / digest 常量存在性，必须全 0 |
| `scripts/refresh.py` | 增量刷新：读 `index.json` 的 `base_sha` → `git diff` → 只重跟受影响的入口（共享代码变更才全量），更新 `base_sha` |
| `main.js` | 工具 `system_map_scripts` + 3 条命令（生成/刷新地图、检查更新、更新插件）+ 启动/每 6h 自更新循环 |
| `updater.js` | 自更新模块（与 archify / subagent-board **同一份实现**，哈希一致）：拉仓库 `latest.json` → 校验 sha256/size → 解 store-only zip 覆盖自身；本地安装的插件宿主不给更新通道，必须自带 |

## Agent 工具

| 工具 / 命令 | 输入 | 作用 |
| --- | --- | --- |
| `system_map_scripts`（工具） | `{ action: "path" }` | 返回内置 `scripts/` 目录、脚本清单、用法示例。**不读写文件、不联网** |
| `System Map: 检查更新` / `System Map: 更新插件`（命令面板） | — | 手动触发自更新（启动时和每 6 小时也会自动查，有新版自动装，重启生效） |
| `System Map：为当前仓库生成 / 刷新能力地图`（命令面板） | — | 看当前工作区有没有 `doc/system-map/index.json`：有 → 复制「刷新」指令；没有 → 复制「生成」指令；弹 toast 提示粘贴回车。（宿主不允许插件直接往对话里发消息，所以走剪贴板） |

## 装进 PI-Desktop

```bash
node scripts/check.mjs plugins/agent/local.guanwenbo.system-map
node scripts/pack.mjs  plugins/agent/local.guanwenbo.system-map
# 开发期也可以 Plugins 页 → Load development plugin → 指向本目录
```

## 用法（对话里）

装好后直接说：「给 `<仓库路径>` 做一份系统能力地图」（可选：「基于 `dev` 分支分析」）。

agent 按 `skills/system-map.md` 的流程：
1. **先 fetch 最新代码**：`git fetch origin <基线分支>`，基线默认 `master`，用户指定就用指定的；
2. **基于基线分支建新分支** `docs/system-map`（独立 worktree，不动用户当前分支）；
3. 跑 5 个脚本 → 补 MAP.md 人工段 → `verify.py` 自检；
4. **提交到新分支**（不是 master），最后**告诉用户新分支名**、基线 sha、提交与是否 push。

之后每周/每次 master 前进，只需 `python3 doc/system-map/refresh.py <repo>`：它按 `index.json` 里记的 `base_sha` 做增量，只重扫改到的入口。

单仓库已知产出示例见 `airp-fdc-marketing` 的 `doc/system-map/`（411 条入口、28 个模块页、332 条链路 digest）。

## 权限与安全

- `agent.prompt.inject`：注入技能正文。
- `agent.tool.register`：注册 `system_map_scripts` 工具（只返回路径字符串）。
- `clipboard.write` + `notify`：命令面板那条命令把整段指令写剪贴板并弹 toast。
- `net.fetch`（`net.domains: raw.githubusercontent.com`）：自更新只访问仓库根 `latest.json` 与 `releases/*.piplug`。
- 插件本身**没有** `fs.*` / `net.*` 权限；扫描脚本以 Bash 方式在目标仓库里运行，只读源码，写入范围仅 `<repo>/doc/system-map/`。
- `chains.json`（1MB+）是中间产物，已 `.gitignore`，入库只有 `index.json`（~400KB）与 Markdown。

## 已知局限

- 链路是**静态正则分析**：动态分发、反射、注解路由可能漏；超深度（>8 层）标 `truncated`。
- MQ / flow / job 入口没有方法体可跟，只登记不生成 digest。
- 模块归类来自仓库的 `doc/system-map/modules.json`（`modules:[{id,cn,group,match}]`，按序正则匹配），没有就退化成类名去后缀小写；换仓库时必须写这份配置。
- 只做了 Java/JSF 一套 adapter；前端路由、Python 路由、GraphQL、MCP 工具需要在 `scan.py` 里加对应分支。
