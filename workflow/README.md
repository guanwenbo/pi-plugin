# pi-workflow（工作流资产）

> 本目录是原 `guanwenbo/pi-workflow` 仓库的全部内容，**已并入 `pi-plugin` 仓库**（原仓库归档，提交历史在 git 里保留）。
> 插件源码已迁到 [`plugins/dev/`](../plugins/dev)：`gwb.pi-workflow-gates`（门禁）、`gwb.pi-code-review`（代码级评审）。
> 这里只放工作流资产（命令、文档、模板、规则、需求档案规范），插件打包时把它们内嵌成 `scaffold.generated.js`。

企业级应用需求承接工作流 —— 运行在 PI-Desktop 上的多角色 Agent 协作体系。

## 快速开始

1. 在要跑需求的仓里执行 `/req-adopt <该仓绝对路径>`（插件自带脚手架，不依赖本仓库路径）
2. 输入 `/req-new <需求名>` 创建需求档案
3. 按流程推进：`/req-clarify → /design → /review → /breakdown → /dev → /code-review → /cr → /test-plan → /pre-release → /retro`

## 体系结构

- **父 Agent 总控**：唯一与用户对话，维护状态机，派发任务简报
- **12 个角色 Agent**：需求分析师 / 架构设计师 / 评审员 / 计划工程师 / 开发工程师 / 架构师CR / 代码评审员 / 代码评审验证官 / 测试工程师 / 发布工程师 / 风险官 / 复盘主持
- **架构宪法**：设计层严格 DDD，实现层分层架构（默认 `API 层 → 业务层 → 领域层 → 外部依赖层`，**层数上限 5 层**），上层调下层、同层跨子域禁止互调、禁止循环依赖
- **自我进化**：每个需求复盘产出流程优化提案，沉淀个人编码习惯

## 目录结构

| 目录 | 内容 | 变更节奏 |
|---|---|---|
| `docs/` | 流程总说明、角色定义、阶段模板、架构宪法 | 随流程演进 |
| `.pi/commands/` | 斜杠命令定义；接入到别的仓时**复制到那个仓的根**（PI-Desktop 宿主约定） | 随命令演进 |
| `assets/` | 要复制进**被评审项目根**的执行资产：`rules/`（severity 映射 + semgrep 红线）、`scripts/review/`（run-l1.sh） | 随规则/执行器演进 |
| `requirements/` | 需求档案规范与示例（真实档案落在各自业务仓内） | 随需求累积 |
| `scripts/` | 早期一次性运维脚本（在 dev / 正式版之间切换插件），基本不再改动 | 基本不动 |
| `~/.pi/agent/prompts/` | **`/` 菜单的提示模板**（用户级，全局生效）——由插件加载时从 `.pi/commands` 自动生成，不需要任何命令 | 插件版本驱动 |

插件本体、构建脚本与发版通道都在仓库根：`plugins/dev/*`、`scripts/build-scaffold.mjs`、`scripts/sync-install.sh`、`scripts/release.mjs`。

## 文档索引

| 文档 | 说明 |
|---|---|
| [docs/WORKFLOW.md](docs/WORKFLOW.md) | 工作流总说明与命令速查 |
| [docs/ORCHESTRATOR.md](docs/ORCHESTRATOR.md) | 父 Agent 总控协议 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构宪法 |
| [docs/SEMANTICS.md](docs/SEMANTICS.md) | 语义口径机制与模板（真实台账落在被评审项目内） |
| [docs/PROFILE.md](docs/PROFILE.md) | 开发者画像 |
| [docs/EVOLUTION.md](docs/EVOLUTION.md) | 流程进化记录 |
| [requirements/README.md](requirements/README.md) | 需求档案规范 |

## 给别人用：安装

插件 `gwb.pi-workflow-gates` 自带一份工作流脚手架（把本目录的 `.pi/commands` + `docs/` + `requirements/README.md` 压进 `scaffold.generated.js`），
所以**装完即可用**：斜杠命令自动进 `/` 菜单，接入新仓只需一条命令，不依赖本仓库路径。

### 方式 A：安装已发布的包

1. 打开 https://github.com/guanwenbo/pi-plugin 的 `releases/`，取 `gwb.pi-workflow-gates-<版本>.piplug`（当前版本以根 `latest.json` 为准）。
2. PI-Desktop → **Plugins** 页面 → **Install package** → 选该文件 → 启用。
3. 重启窗口或重载插件。此时：
   - `/` 菜单的「提示词模板」组出现 `/req-new` `/req-derive` 等命令（写入 `~/.pi/agent/prompts`，全局生效）；
   - 命令面板出现「打开需求看板」与「检查 PI-Workflow 插件更新」；
   - Agent 工具多出 `req_init` / `adopt_project` / `req_derive` / `check_update` 等 23 个。
4. 在要跑需求的仓里执行 `/req-adopt <该仓绝对路径>` 接入该仓，然后 `/req-new` 建档。

### 自动更新

- 插件加载时（30 分钟节流）读 `pi-plugin` main 分支的 `latest.json`，按 id 取自己的条目；落后就自动下载 `.piplug`（校验 sha256）就地覆盖安装目录，重启 App 生效。
- 命令面板「检查 PI-Workflow 插件更新」：强制检查并把新版下载到 `~/Downloads`（只想手工安装时用）。
- 不想联网：插件设置里置 `autoUpdate: false`（不自动装）或 `autoUpdateCheck: false`（完全不查）。

### 方式 B：从源码加载（维护者/改造者）

1. `git clone git@github.com:guanwenbo/pi-plugin.git`
2. PI-Desktop → Plugins → **Load development plugin** → 指向 `pi-plugin/plugins/dev/gwb.pi-workflow-gates`。
3. 改完保存即热加载；提交前在仓库根跑 `node scripts/check.mjs` 与插件自带的 5 个测试（`plugins/dev/gwb.pi-workflow-gates/test/*.js`）。

### 方式 C：发版（维护者，命令都在仓库根执行）

```bash
# 1. 改 plugins/dev/gwb.pi-workflow-gates/manifest.json 的版本号
# 2. 动过 workflow/ 里的命令或文档 → 必须先重建内嵌脚手架
node scripts/build-scaffold.mjs
# 3. 校验 + 回归
node scripts/check.mjs plugins/dev/gwb.pi-workflow-gates
node plugins/dev/gwb.pi-workflow-gates/test/smoke.js   # 另有 lint / contract / packed-install / update-check
# 4. 打包 + 重写 releases/ 与 latest.json（提交这两个产物就是发版）
node scripts/release.mjs --notes "本次改了什么"
```

发版纪律：`releases/<id>-<version>.piplug` 与根 `latest.json` 必须一起提交——它们是自更新通道的唯一数据源；
tag 按插件打，格式 `pi-workflow-gates-v<版本>`（约定见仓库根 `README.md`）。
`node scripts/build-scaffold.mjs --check` 可校验脚手架是否过期。
