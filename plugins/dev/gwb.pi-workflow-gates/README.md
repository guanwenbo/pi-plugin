# PI-Workflow Gates

pi-workflow 的**机械层门禁插件**：把「建档 / 状态机 / 账本」从 Markdown 软约束下沉为代码物理执行。判断类工作（设计、评审、CR）仍由角色 Agent 在 Markdown 规则下承担——软硬分层。

## 提供的 Agent 工具

| 工具 | 作用 | 风险 |
|---|---|---|
| `req_init` | 创建需求档案：生成编号、建目录、拷贝模板、填 frontmatter；重复建档拒绝 | medium |
| `state_check` | 命令前置状态校验，ok=false 附「请先执行 /xxx」话术 | low |
| `state_transition` | 状态流转：按状态机邻接表校验，非法流转物理拒绝；自动写 frontmatter + 状态变更日志 | medium |
| `state_advance` | 节点完成后**自动连推**：沿本级别流转表向前推进，只在四处人工闸停（方案复审 `reviewed→confirmed`、测试完成 `testing→ready-release`、上线完成 `ready-release→released`、复盘确认 `released→archived`）；T0/T1 只看邻接，T2-T4 每跳要产物证据；回退不自动走；带 `to` 表示人工授意可穿越闸并留痕；停在 ready-release 时返回 `09-release.md` 上线配置待填项 | medium |
| `layer_scan` | 分层与域间依赖物理扫描（Java import 分析）：①下层调上层 ②域间直接调用（组装层豁免）③类级循环依赖；支持增量（传改动文件）、SPI 豁免（allow）、默认排除 src/test | low |
| `chg_next` | 变更编号自增：读 CHANGES.md 返回最大 CHG-NN + 1 | low |
| `registry_dep` | 跨项目依赖：add/remove/list，双写注册中心与档案 dependsOn，只告警不阻塞 | medium |
| `registry_list` | 跨项目全景：所有项目需求按项目分组，含 blockedBy 未发布依赖 | low |
| `metrics_record` | EP-07 账本：CR 轮次/返工次数/人工打回原因，写 `N = N-1 + 1` 可核算式；人工打回联动返工 +1 | medium |
| `adopt_project` | 一键接入新仓：同步 `.pi/commands` + `docs/` + `requirements/README.md`、补 `.gitignore` 镜像忽略、自检；旧 docs 自动备份；幂等。**斜杠命令不用你操心**——插件加载时已写入用户级 `~/.pi/agent/prompts`，全局生效 | high |
| `req_derive` | 跨项目承接（派生需求）：校验目标仓已接入 → 本仓/目标仓各放一份建档简报 → 父需求 dependsOn 挂子需求 → 回填 `01-intake` 承接记录；幂等 | medium |
| `check_update` | 更新检查：比对 `latest.json` 与本机版本，`download=true` 时把新版 `.piplug` 下到 `~/Downloads`（安装仍需用户在 Plugins 页面确认）；离线返回 ok=false 不影响本地 | low |

## 文件操作范围（manifest fs 声明）

- 读：`requirements/**`、`docs/**`
- 写：仅 `requirements/**`（跨仓操作 `adopt_project` / `req_derive` 按显式目标路径走原生 fs，见 manifest safetyNotes）
- 网络：仅更新检查（读 `latest.json` + 下载 `.piplug`），不采集、不上传；不删文件，不改业务代码

## 自动推进（state_advance）

真实链路是「分析 → 设计 → 改代码自测 → 交测试团队 → 本人上线 → 复盘」，插件的自动链据此只在**需要外部信号**的四处停：

| 停点 | 等谁 | 之后怎么走 |
|---|---|---|
| `reviewed → confirmed` | 用户看方案与用例 | 用户确认后 `state_advance {reqId, to:"confirmed", note:"方案复审通过"}` |
| `testing → ready-release` | 测试团队 | 用户告知测试完成后 `state_advance {to:"ready-release"}`；此时返回 `09-release.md` 上线配置待填项 |
| `ready-release → released` | 用户本人上线 | 用户告知已上线后 `state_advance {to:"released", note:"已上线"}`（要求 `09-release.md` 已填，插件不执行上线动作） |
| `released → archived` | 用户确认复盘 | 复盘确认后 `state_advance {to:"archived"}` |

其余节点（澄清、设计、评审、拆解、开发、Agent CR、一致性 CR、测试）由 `state_advance` 一次调用连着推，父 Agent 不需要逐跳算。

- **证据门槛**：T0/T1 宽（只看邻接 + 既有 `require`），T2-T4 保守（每跳额外要求证据表里的产物齐）；既有 `require` 一并不放宽。
- **回退不自动**：`developing`/`designing` 这类回退目标是判断动作，自动链不选。
- **取舍已记录**：`cr-human → cr-confirmed` 与 `ready-release → released` 按业务现状不再作为人工闸内停（CR 结论自动确认、上线由用户告知后推进），这两步在 payload 里会带 `warnings`，日志写 `人工授意`/`自动推进`。

## 与命令的关系

`.pi/commands/` 的 15 个命令在插件可用时必须先走对应插件工具（见 `docs/ORCHESTRATOR.md` 门禁执行段）；插件不可用时才走手工兜底。

## 安装

| 场景 | 做法 |
| --- | --- |
| 使用者（拿到 `.piplug`） | Plugins 页面 → **Install package** → 选包 → 启用 → 重启窗口或重载插件。斜杠命令自动写入 `~/.pi/agent/prompts`，无需任何手工步骤 |
| 维护者（本仓库内开发） | Plugins 页面 → **Load development plugin** → 指向 `plugins/dev/gwb.pi-workflow-gates`，保存即热加载 |
| 本机安装副本 | 在仓库根执行 `bash scripts/sync-install.sh`（会先重建内嵌脚手架，再同步两个工作流插件） |

**自包含说明**：插件把工作流脚手架（`.pi/commands` + `docs/` + `requirements/README.md`）压进 `scaffold.generated.js` 随包分发，源是本仓库的 `workflow/`。
因此安装后即使用户机器上没有本仓库，`adopt_project` 也能接入新仓、`/` 菜单也能出命令。
它是构建产物（随源码提交），改了 `workflow/` 里的命令或文档后必须 `node scripts/build-scaffold.mjs` 重建，否则分发包是旧内容（`--check` 可校验）。

## 更新通道

自更新读本仓库（`pi-plugin`）main 分支的 `latest.json`：按 id 取 `plugins["gwb.pi-workflow-gates"]` 条目，
`url` 指向 `releases/<id>-<version>.piplug`，落盘前先校验 `sha256`。旧的 Release 清单格式（`{version, tag, downloadUrl}`）仍然能读，
所以从 pi-workflow 时代装上的版本也能跑这套逻辑。发版步骤见仓库根 `README.md`。
