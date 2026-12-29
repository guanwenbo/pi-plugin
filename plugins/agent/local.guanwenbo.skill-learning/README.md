# Skill Learning

PI-Desktop 插件。做完一轮，把还能再用的流程写成 SKILL.md。长会话会静默复盘。

> **Fork 说明**：本插件是 `cn.star.skill-learning` 0.2.0（作者 TheFlareStar）的 fork，沿用 **MPL-2.0**（见 [LICENSE](./LICENSE)）。按 MPL-2.0 第 3.2 条，本目录下被修改的文件仍以 MPL-2.0 授权，源码即本仓库 `plugins/agent/local.guanwenbo.skill-learning/`。改动（0.3.0）：插件 id 改为 `local.guanwenbo.skill-learning`（命令 id `local.guanwenbo.skill-learning.open` / `.review-now`，提示词分片 `~/.pi/agent/prompt.d/local.guanwenbo.skill-learning.md`）；`skills/skill-learning.md` 与 `src/review-prompt.js` 的 `REVIEW_SYSTEM` 增加四条硬门槛（没有可观察的前后行为对比就不写；只建立在 confounded 上的教训收窄到单一机制或写 NO_ENTRY；一次最多沉淀一条 lesson；KEEP_BASE 与 NO_ENTRY 是合法结果）。0.3.1 修 `repository` 必须是字符串（对象会被宿主 `PLUGIN_INVALID` 拒绝）。原版与本版不要同时启用。

## 安装

用本仓库脚本打包后，在 PI-Desktop 的 Plugins 页安装 `.piplug`：

```bash
node scripts/check.mjs plugins/agent/local.guanwenbo.skill-learning
node scripts/pack.mjs plugins/agent/local.guanwenbo.skill-learning
# → dist/local.guanwenbo.skill-learning-0.3.1.piplug
```

导入后彻底退出 PI（含托盘）再开。

## 配置

- `Max learned skills (0 = unlimited)`（`maxSkills`）：自动学习与手动创建技能的上限，默认 `80`，设为 `0` 即无上限。
- 其余设置项与原版一致（学习开关、长回合后后台复盘、最少工具调用数、作用域、写入提示、复盘模型）。

## 权限

与原版一致：`agent.extension`、`agent.complete`、`agent.prompt.inject`、`background.service`、`ui.view`、`notify`、`models.list`。

## 硬门槛（0.3.0 起）

1. 没有可观察的前后行为对比就不写。
2. 只建立在 confounded 证据上的教训，收窄到单一机制，或写 NO_ENTRY。
3. 一次最多沉淀一条 lesson（一个 create 或一个 patch）。
4. KEEP_BASE（不改）与 NO_ENTRY 是合法结果，不为了“有产出”硬造条目。
