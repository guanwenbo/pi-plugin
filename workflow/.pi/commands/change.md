---
description: 变更管理：创建变更单、评估影响，审批后回流受影响阶段
---

# /change

参数：`REQ-YYYYMMDD-<slug> <变更描述>`（均必填）

## 机械门禁

1. `state_transition {reqId, to:"change-requested", note:"<变更原因>"}`
2. 若变更扩大了范围（例如 T1 要加表、加对外接口）：**必须同时升级 tier**（只升不降），在变更单写明理由
3. 变更单产出后先过架构师方案评审（`dispatch_record` + `design_lint`），再交用户审批

## 前置校验

1. 若参数缺失，提示：「格式：`/change REQ-YYYYMMDD-<slug> <变更描述>`」，停止执行。
2. 读取 `requirements/REQ-YYYYMMDD-<slug>/00-meta.md`，确认需求档案存在；不存在时提示先执行 /req-new。
3. 若 status 为 `archived`，提示：「需求已归档，如需变更请执行 /req-new 创建新需求并关联原编号」，停止执行。
4. 其余**任意状态均可发起变更**；发起前记录原状态，供审批通过后回流使用。

## 执行流程

1. 确定本次变更编号：**插件可用时调用 `plugin_gwb_pi_workflow_gates_chg_next` 获取下一个编号（禁止手数）**；插件不可用时读取 `requirements/REQ-YYYYMMDD-<slug>/changes/CHANGES.md`（**单文件变更台账**；不存在则按模板创建），取已有最大 `CHG-NN` 编号自增（首个为 `CHG-01`）。**不新建文件**。
2. 派发 Task 子代理，任务简报：
   - 角色：风险官
   - 任务：创建变更单，完成影响分析
   - 可读文件白名单：`requirements/REQ-YYYYMMDD-<slug>/` 目录下已存在的全部档案、`docs/PROFILE.md`、`docs/templates/CHANGES.md`
   - 产出文件：`requirements/REQ-YYYYMMDD-<slug>/changes/CHANGES.md`（在台账末尾追加一节）
   - 返回格式：≤200 字摘要（结论 + 产出路径 + 待决策事项）
3. 在 `changes/CHANGES.md` **追加一节**（`## 需求变更 — CHG-NN（...）`，不新建文件），内容要求：
   - 变更编号、提出日期、变更描述（原样记录用户输入）
   - **变更原因**
   - **影响分析**：影响范围（涉及的档案文件/代码模块/任务编号）、工期影响（基于 05-tasks.md 工时重估）、风险影响（新增/升级的风险，同步登记到 10-risks.md）
   - **受影响阶段判定**：列出需回流的阶段（如 clarified → 需重跑 /design；developing → 需重跑 /dev 与 /cr）
   - **审批结论**：留空待用户填写（批准/拒绝 + 日期 + 备注）
4. **架构师方案评审（门禁，EP-03）**：该变更节产出后、提交用户审批前，派发 Task 子代理做方案评审（角色 架构师CR=cr-architect，模型 `custom/gpt-6-sol`），评审意见**追加到该变更节的「架构师评审意见」小节**；简报须写明判定纪律（用户已决策事项不得判 blocker|major）；不通过先修订再复评（同一方案最多复评 2 轮，未收敛上报用户决策）。
5. 父 Agent 调 `state_transition {reqId, to:"change-requested", note:"<变更原因>"}`，并将变更单全文呈现给用户审批。
6. 用户审批后：
  - **批准** → 在台账该变更节填写审批结论；父 Agent 按「受影响阶段判定」用 `state_transition {reqId, to:"<对应阶段状态>", note:"变更批准回流"}` 回退（如回到 `clarified`/`designing`/`developing`），并明确提示用户下一步执行哪个命令（如「请执行 /design <需求编号>」）
  - **拒绝** → 在台账该变更节填写拒绝结论；status 恢复为变更前的原状态
7. 变更引起的返工计入 `00-meta.md` 的 `metrics.返工次数`。
8. **设计文档最终态同步**：变更实施（回流阶段重跑）完成后，派发架构设计师将 `03-design.md` 正文**直接更新为最终态**（与最终实现 1:1）；禁止在设计正文保留「CHG-NN 改了什么」式过程结论——变更过程只留在本台账，修订过程只留在 04-review.md / 06-cr-report.md。

## 产出与状态流转

- 产出文件：`requirements/REQ-YYYYMMDD-<slug>/changes/CHANGES.md`（**单文件变更台账**，追加一节）；必要时更新 `10-risks.md`
- 状态流转：发起时置 `change-requested`；**变更单产出后先过架构师方案评审（EP-03 门禁）**，评审通过后再交用户审批；审批批准后回退到受影响阶段状态，拒绝则恢复原状态。
- 更新 `SUMMARY.md`：追加「变更 CHG-NN」摘要（≤5 行），含变更原因、影响范围、审批结论。
