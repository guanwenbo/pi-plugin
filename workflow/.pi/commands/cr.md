---
description: 架构师 Agent CR：分级审查改动、循环修复直至无 blocker/major，并生成人工复验交接文档
---


> **EP-05 门禁**：任何改动（含 CR 修复、minor 加固、父 Agent 直接小修）都必须过架构师CR 后才算完成；增量改动走**聚焦增量 CR**（评审范围限定为该增量 commit），流程与本命令相同。
# /cr

## 可选：Jev 复核争议定级

对评审员与实现方有争议的问题，用 `JevClassify` 做 blocker/major/minor 的 choice 复核；结论写进 `log/`，仍以人工 CR 复验为最终门禁。无 Jev 则按评审员判断。

## 机械门禁

1. **进 CR 前 `converge {reqId}` 必须 clean=true**；不干净就补齐后重跑（它会追加任务到 05-tasks）
2. `trace_matrix` 与 `design_lint` 的结论并入 06-cr-report 顶部「结论」段，分轮明细落 `reviews/issues.json`
3. 每个 blocker/major 修完重新 `converge`；`dispatch_record` 记录每轮 CR 的模型
4. 提交时机：`cr-confirmed` 之前不得 push / 开 PR


参数：`REQ-YYYYMMDD-<slug>`（必填）

## 前置校验

1. 读取 `requirements/REQ-YYYYMMDD-<slug>/00-meta.md`，校验 `status`。
2. 期望状态：`developing`（首次进入或被打回后重进）或 `cr-agent`/`cr-human`（CR 流程续跑）。
   - 若 status 为 `planned` 或更早，提示：「开发尚未完成，请先执行 /dev <需求编号>」，停止执行。
   - 若 status 为 `cr-confirmed`，提示：「CR 已通过人工确认，请先执行 /test-plan <需求编号>」，停止执行。
   - **例外**：`cr-human`/`cr-confirmed` 状态下若出现**新的未过 CR 改动**（含父 Agent 直接小修、minor 加固补交），状态视为回到 `cr-agent`，必须派发**聚焦增量 CR**（只评审该增量 commit）并追加轮次后，方可回到 `cr-human`（EP-05：任何改动必须过架构师CR，不得以改动小为由跳过）。
   - 若 status 为 `testing` 或之后，提示：「需求已进入测试及之后阶段；如需改动，请先执行 /change <变更描述>」，停止执行。
3. 校验 `05-tasks.md` 全部任务已勾选 `- [x]`；存在未完成任务时提示先执行 /dev 完成剩余任务。

## 执行流程

### 第零阶段：方案一致性比对（硬性前置，每次必做）

0. 每次进入本命令（即每次开发完成后），先派发「架构师CR」做**实现 vs `03-design.md` 一致性比对**：
   - 比对范围：业务流程（第二部分）、领域划分（第三部分）、数据建模（第五部分）、分层架构与域间调用（第六部分，含接口契约）、边界场景（第七部分）
   - **无冲突** → 直接进入第一阶段
   - **有冲突** → 架构师评估并裁定修改方向：
     - **设计合理** → 派发「开发工程师」按设计稿修改代码，直至一致
     - **实现合理** → 派发「架构设计师」修订 `03-design.md` 至与实现一致（正文直接改为最终态；**禁止保留「CHG-NN 改了什么」式过程结论**，过程记录只留在 `changes/CHANGES.md` 与 `06-cr-report.md`）
   - 收敛标准：**代码与设计 1:1 还原**、比对无冲突后，才允许进入第一阶段 CR 循环；比对与裁定过程记入 `06-cr-report.md`（标注「第 0 轮 · 方案一致性比对」）

### 第一阶段：Agent CR 循环

1. 父 Agent 调 `state_advance {reqId, note:"进入 CR"}`（自动推进到 cr-agent；禁止手工改 status）。
2. 派发 Task 子代理，任务简报：
   - 角色：架构师CR
   - **模型：`custom/GPT-6-Sol-joybuilder`（首选，provider=oxygen-gpt）→ 回退 `custom/GPT-6-Astra-joybuilder`**（强制显式指定，禁止用默认模型；前置：oxygen-gpt 的 api_style 必须为 `responses`；回退时须在 06-cr-report.md 注明实际模型）
   - 任务：对照设计稿与架构约束，审查本需求全部代码改动（git diff / 提交记录）
   - 可读文件白名单：`requirements/REQ-YYYYMMDD-<slug>/03-design.md`、`docs/ARCHITECTURE.md`、`docs/PROFILE.md`、`docs/templates/06-cr-report.md`、`requirements/REQ-YYYYMMDD-<slug>/05-tasks.md`、改动涉及的源码
   - 产出文件：`requirements/REQ-YYYYMMDD-<slug>/06-cr-report.md`（**每轮追加，不覆盖**，标注「第 N 轮」）
   - 返回格式：≤200 字摘要（结论 + 产出路径 + 待决策事项）
3. 审查要点（写入任务简报）：
   - 设计一致性：实现是否符合 03-design.md 的领域划分（第三部分）与分层架构（第六部分）
   - 架构硬性规则：单向调用无循环依赖；业务逻辑只在业务层；API层仅入参校验+防腐+参数转化；外部依赖层绝对无业务逻辑；下层无冗余校验
   - **依赖物理扫描（插件可用时必调）**：调用 `plugin_gwb_pi_workflow_gates_layer_scan`（basePackage 按项目根包；layers 按 API层/业务层/外部依赖层包名正则；增量 CR 传改动文件清单；SPI 接口模式经 allow 参数豁免），输出 blocker 直接计入本轮报告；扫描未覆盖的判断项（业务逻辑泄漏、冗余校验语义）仍由架构师判定
   - 提交信息格式：`REQ-YYYYMMDD-<slug>: <描述>`
   - 代码质量：命名、重复代码、错误处理、并发与边界
   - 分布式红线与边界：无单机假设（本地内存缓存/本地文件共享/单机锁/单机定时任务/内存态跨请求）；接口幂等；上下文/接口/事务/数据边界无违规（见 ARCHITECTURE.md 第五、六节）。**按本轮「端归属清单」判宽严（不靠参数，由评审方据入口/调用方/鉴权/页面来源取证）**：`非运营端` 全量检查；`运营端` 不得因「缺并发控制/缺幂等」判 blocker 或 major（批量、跨系统同步、改金额或状态除外），只记 minor 或接受风险；`批量任务` 查幂等与重跑安全；判不准标「待确认」并按非运营端从严
   - 工程规范：关键路径日志完备（带业务标识、异常带堆栈、敏感信息脱敏）；公共接口与复杂逻辑有 why 注释（见 ARCHITECTURE.md 第七节）
4. 问题按三级分级写入 06-cr-report.md：
   - **blocker**：架构违规 / 功能错误 / 数据安全风险，必须修复
   - **major**：明显质量问题 / 设计偏差，必须修复
   - **minor**：建议性优化，记录即可
5. 循环逻辑：
   - 本轮发现 blocker 或 major → 派发「开发工程师」修复（按 /dev 的派发简报格式，额外附可读文件 06-cr-report.md），提交信息仍为 `REQ-YYYYMMDD-<slug>: <描述>`，并注明「修复 CR 第 N 轮」
   - 修复完成 → 再次派发「架构师CR」复审，追加「第 N+1 轮」
   - 每轮修复计入 `00-meta.md` 的 `metrics.返工次数`，每轮 CR 计入 `metrics.CR轮次`
   - 直至**一整轮无任何 blocker/major**（minor 可遗留并登记），进入编译验证
6. **编译验证（通过门禁，硬性前置）**：派发子代理执行本地构建（按仓库类型自动探测：`mvn -q compile` / `./gradlew compileJava` / `npm run build` / `go build ./...` 等，探测不到则读 README 或询问用户）：
   - 编译失败 → 视为 blocker，派发「开发工程师」修复后重新执行本步骤 + 重新 CR，计入 `metrics.返工次数`
   - 编译成功 + 本轮无 blocker/major → Agent CR 才算通过，将 `status` 从 `cr-agent` 推进为 `cr-human`

### 第二阶段：生成人工复验交接文档

7. 派发 Task 子代理，任务简报：
   - 角色：架构师CR
   - 任务：生成人工复验交接文档，让人工评审者无需翻代码即可定位重点
   - 可读文件白名单：`06-cr-report.md`、`03-design.md`、`05-tasks.md`、全部改动源码、`docs/templates/07-cr-handoff.md`
   - 产出文件：`requirements/REQ-YYYYMMDD-<slug>/07-cr-handoff.md`
   - 返回格式：≤200 字摘要
8. `07-cr-handoff.md` 必须包含：
   - **改动范围**：文件/模块清单，按功能域分组
   - **入口清单**：API 路由 / 页面路由 / 消息消费 / 定时任务 / 事件监听，逐项标注穿透路径（如 `POST /orders/timeout → API层 OrderController → 业务层 TimeoutService → 外部依赖层 OrderRepository`）
   - **核心流程**：mermaid 时序图或流程图，标注关键分支
   - **重点风险区**：建议人工重点核对的代码段及原因
   - **Agent 已确认项清单**：架构师CR 已逐条确认通过的检查项（人工可免检）
9. 父 Agent 将 07-cr-handoff.md 呈现给用户，等待人工复验结论：
   - **通过** → `state_advance {reqId, to:"cr-confirmed", note:"CR 通过"}`（CR 结论自动确认，状态变更日志留痕）
   - **打回** → 将打回原因记录到 `00-meta.md` 的 `metrics.人工打回原因`（追加，含日期），`metrics.返工次数` +1，`status` 回退为 `developing`；待开发修复后重新执行本命令（/cr）

## 产出与状态流转

- 产出文件：
  - `requirements/REQ-YYYYMMDD-<slug>/06-cr-report.md`（每轮追加）
  - `requirements/REQ-YYYYMMDD-<slug>/07-cr-handoff.md`
- 状态流转：`developing → cr-agent →（循环修复）→ cr-human → cr-confirmed`；打回时 `cr-human → developing`。
- 更新 `00-meta.md` 的 `metrics.CR轮次`、`metrics.返工次数`、`metrics.人工打回原因`。
- 更新 `SUMMARY.md`：追加「CR 阶段」摘要（≤5 行），含 CR 轮次、blocker/major/minor 数量、人工复验结论。
- cr-confirmed 后提示用户执行 `/test-plan <需求编号>`。

## 过程纪律（EP-07，强制）

- **账本口径**：`CR 轮次` = 同一提交内已落盘的**最高**轮次（= `06-cr-report.md` 最后一条，**不是上一值 + 1**）；`返工次数` = 同一档案链每次「不通过」计 1（通过轮、限定范围收敛通过轮不计）；**EP-05 代码 CR 不计入档案链返工**。两者与该轮记录**同批**提交，并写 `N = N-1 + 1` 形式可核。
- **M 项修订后必须收敛复核**：本轮判 major 的问题，父 Agent 修订后须再派一轮**限定范围收敛复核**（只核上轮 M/m 是否闭环 + 有无新引入实质矛盾，不重开全案），不得自行宣布闭环；评审明示「改字后可提交、不再开轮」时按该结论落盘，不额外加轮。
- **关键判据变异验证**：结论依赖的日志字段位/报文键/常量/开关位必须有断言钉住，并由改动方做「临时摘掉必 FAILURE」自证（验证后恢复源码），结果写入本轮记录。
