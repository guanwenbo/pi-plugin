# plugins/dev/ — 开发工具

放「写代码 / 改代码 / 交付代码」这条链路上的插件。

## 适合放

- Git：状态、提交、分支、diff 浏览
- 构建、测试、调试辅助（拉日志、跑用例、看结果）
- 代码检索、批量重构、目录结构分析
- 依赖 / 配置 / 环境检查
- 交付流程的机械层门禁（状态机、账本、评审判定）

## 不适合放

- 纯 agent 工具能力的（没有开发场景绑定）→ `../agent/`
- 数据表格、CSV/JSON 查看 → `../data/`
- 文件管理器、进程、窗口这类桌面级操作 → `../system/`

## 本目录的插件

| 插件 | 作用 |
| --- | --- |
| [`gwb.pi-workflow-gates`](./gwb.pi-workflow-gates) | 工作流机械层门禁：建档与体量分级、状态机、EP-07 账本、分层扫描、跨仓承接、文档机械检查、验收证据、自更新 |
| [`gwb.pi-code-review`](./gwb.pi-code-review) | 代码级评审判定层：`cr_begin → cr_ingest → cr_gate → cr_report`，含存量基线与豁免台账 |

这两个是 `gwb.*` 前缀（随原 [pi-workflow](https://github.com/guanwenbo/pi-workflow) 仓库并入），**不改成 `local.guanwenbo.*`**：改 id 对宿主等于换了个新插件，本机安装目录、`registry.json`、`~/.pi/agent/prompts` 里的 `managed-by` 标记全对不上。

它们用的工作流资产在仓库根 [`workflow/`](../../workflow)（命令、角色、模板、评审规则）。打包前必须先 `node scripts/build-scaffold.mjs` 把这些资产内嵌成 `scaffold.generated.js`，否则 `adopt_project` 与 `/` 菜单在别人机器上会失效。

## 目录约定

一个插件一个目录，目录名 = manifest id：`local.guanwenbo.<名字>/`，目录内自带 `README.md` 写清用途、权限范围、会对仓库做的写操作。