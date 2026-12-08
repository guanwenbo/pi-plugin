#!/usr/bin/env node
/**
 * state_advance 回归测试：自动推进必须「只向前、按级别查证据、在人工闸停」。
 *
 * 为什么单独测：这是唯一一条会自己改 status 的链路。写错不是报错，而是
 * 静默跳过方案复审 / 测试团队 / 上线确认——比崩溃坏得多。所以每条现场事实
 * （停在哪个状态、缺什么产物、日志留了什么）都要断言。
 *
 * 真实链路（据此定义人工闸）：分析 → 设计 → 改代码自测 → 交测试团队（人）
 *   → 本人上线（人）→ 复盘确认（人）。
 *
 * 运行：node plugins/dev/gwb.pi-workflow-gates/test/advance.js
 * 只写系统临时目录，不碰仓库文件。
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "piw-advance-"));
const REQ = {
  t2: "REQ-20260101-auto-t2",
  t0: "REQ-20260101-auto-t0",
  t0b: "REQ-20260101-auto-t0b",
  rel: "REQ-20260101-auto-rel",
  cr: "REQ-20260101-auto-cr",
  side: "REQ-20260101-auto-side",
};

// HOME 指向临时目录：插件加载会往 ~/.pi/agent/prompts 写斜杠命令，测试必须隔离
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(path.join(process.env.HOME, ".pi", "agent", "prompts"), { recursive: true });

const abs = p => (path.isAbsolute(p) ? p : path.join(TMP, p));

global.pi = {
  fs: {
    readText: async p => fs.readFileSync(abs(p), "utf8"),
    writeText: async (p, c) => {
      const f = abs(p);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, c);
      return true;
    },
    stat: async p => {
      const s = fs.statSync(abs(p));
      if (s.isDirectory()) throw new Error("dir");
      return { isDirectory: false, size: s.size };
    },
    list: async p => fs.readdirSync(abs(p), { withFileTypes: true })
      .map(e => ({ name: e.name, isDirectory: e.isDirectory(), path: p + "/" + e.name })),
    glob: async () => [],
  },
  plugin: {
    getDataPath: async () => path.join(TMP, "data"),
    getSettings: async () => ({ autoUpdateCheck: false, autoUpdate: false }),
    getManifest: () => JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8")),
  },
  workspace: { get: async () => ({ path: TMP }) },
  agent: { registerTool: async () => {}, unregisterTool: async () => {} },
  commands: { register: async () => {}, unregister: async () => {} },
  ui: { openPanel: async () => {}, showToast: async () => {} },
};

function meta(id, status, tier, rev = 1) {
  return `---
id: ${id}
title: 自动推进测试
status: ${status}
rev: ${rev}
tier: ${tier}
dependsOn: []
priority: P2
owner: test
created: 2026-01-01
updated: 2026-01-01
---

## 状态变更日志

| 时间 | 从状态 | 到状态 | 操作人 | 备注 |
| --- | --- | --- | --- | --- |
`;
}

function put(id, name, body) {
  const f = path.join(TMP, "requirements", id, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
}

const readMeta = id => fs.readFileSync(path.join(TMP, "requirements", id, "00-meta.md"), "utf8");
const statusOf = id => (readMeta(id).match(/^status:\s*(.+)$/m) || [, ""])[1].trim();

let passed = 0;
const ok = m => { passed++; console.log("  ✔ " + m); };

(async () => {
  const plugin = require(path.join(__dirname, "..", "main.js"));
  const T = {};
  global.pi.agent.registerTool = async t => { T[t.name] = t; };
  await plugin.onLoad();
  const adv = args => T.state_advance.execute(args);
  assert.ok(T.state_advance, "应注册 state_advance");
  ok("state_advance 已注册");

  // 1) T2 保守门槛：刚建档没有澄清文档，只能走到 clarifying 就停，不许跳到 designing
  put(REQ.t2, "00-meta.md", meta(REQ.t2, "draft", "T2"));
  let r = await adv({ reqId: REQ.t2 });
  assert.strictEqual(r.to, "clarifying", "T2 从 draft 只能先到 clarifying");
  assert.strictEqual(r.steps.length, 1);
  assert.strictEqual(r.stopped.reason, "missing_evidence");
  assert.deepStrictEqual(r.stopped.missing, ["02-clarification.md"]);
  assert.strictEqual(statusOf(REQ.t2), "clarifying", "推进过的一跳要真的落盘");
  ok("T2 保守：缺产物停在原地并报缺口，不跳节点");

  // 2) 补齐产物后自己走到 reviewed，然后在「方案人工复审」前停住
  put(REQ.t2, "02-clarification.md", "## 验收标准\n\n### AC-01\n给定用户，发券成功\n");
  put(REQ.t2, "03-design.md", "# 设计\n\n七部分略\n");
  put(REQ.t2, "08-test-plan.md", "# 测试计划\n");
  r = await adv({ reqId: REQ.t2 });
  assert.strictEqual(r.from, "clarifying");
  assert.strictEqual(r.to, "reviewed");
  assert.deepStrictEqual(r.steps.map(s => s.to), ["clarified", "designing", "reviewed"]);
  assert.strictEqual(r.stopped.reason, "human_gate");
  assert.strictEqual(r.stopped.to, "confirmed");
  assert.strictEqual(r.stopped.awaitHuman, true, "人工闸要显式标记等人");
  assert.match(r.stopped.waitFor, /方案人工复审/);
  ok("T2 自动推到 reviewed，在方案人工复审前停住（不再需要父 Agent 逐跳调用）");

  // 3) dryRun 只算不写
  put(REQ.t2, "04-review.md", "# 方案评审\n\n结论：通过\n");
  r = await adv({ reqId: REQ.t2, to: "confirmed", dryRun: true });
  assert.strictEqual(r.to, "confirmed");
  assert.strictEqual(r.steps.length, 1);
  assert.strictEqual(statusOf(REQ.t2), "reviewed", "dryRun 不能改档案");
  ok("dryRun 只计算路径，不落盘");

  // 4) 显式 to = 人工授意：可穿越人工闸，并写进状态变更日志
  r = await adv({ reqId: REQ.t2, to: "confirmed", note: "方案复审通过" });
  assert.strictEqual(r.to, "confirmed");
  assert.strictEqual(statusOf(REQ.t2), "confirmed");
  assert.ok(r.warnings.some(w => /穿越人工闸/.test(w)), "穿越闸必须有 warning");
  assert.match(readMeta(REQ.t2), /人工授意/, "状态变更日志要留人工授意的痕");
  ok("显式 to 视为人工授意：放行 + warning + 日志留痕");

  // 5) T0 宽门槛：只看邻接（加既有 require），全链一路到 archived
  put(REQ.t0, "00-meta.md", meta(REQ.t0, "draft", "T0"));
  put(REQ.t0, "01-intake.md", "# 受理\n");
  put(REQ.t0, "SUMMARY.md", "# 摘要\n");
  r = await adv({ reqId: REQ.t0 });
  assert.deepStrictEqual(r.steps.map(s => s.to), ["developing", "cr-agent", "cr-human", "cr-confirmed", "archived"]);
  assert.strictEqual(r.stopped.reason, "no_next");
  assert.strictEqual(statusOf(REQ.t0), "archived");
  ok("T0 宽门槛：邻接合法即推，一条链到 archived");

  // 6) maxSteps 生效：单次不许无限连推
  put(REQ.t0b, "00-meta.md", meta(REQ.t0b, "draft", "T0"));
  put(REQ.t0b, "01-intake.md", "# 受理\n");
  put(REQ.t0b, "SUMMARY.md", "# 摘要\n");
  r = await adv({ reqId: REQ.t0b, maxSteps: 2 });
  assert.strictEqual(r.steps.length, 2);
  assert.strictEqual(r.stopped.reason, "max_steps");
  ok("maxSteps 截断生效（单次最多 N 跳）");

  // 7) 停在「测试完成」前，并顺带列出上线配置待填项
  put(REQ.rel, "00-meta.md", meta(REQ.rel, "testing", "T2"));
  put(REQ.rel, "05-tasks.md", "# 任务\n");
  put(REQ.rel, "08-test-plan.md", "# 测试计划\n");
  put(REQ.rel, "09-release.md",
    "## 发布 Checklist\n\n| 检查项 | 状态 | 备注 |\n| --- | --- | --- |\n" +
    "| 配置项（新增/变更配置已就位） | <通过> | |\n" +
    "| 回滚方案（代码回滚 + 数据回滚步骤明确） | 通过 | ok |\n");
  r = await adv({ reqId: REQ.rel });
  assert.strictEqual(r.to, "testing", "没收到测试完成信号前不许动状态");
  assert.strictEqual(r.stopped.reason, "human_gate");
  assert.strictEqual(r.stopped.to, "ready-release");
  assert.ok(r.releaseChecklist, "停在这里要给出上线配置清单");
  assert.deepStrictEqual(r.releaseChecklist.pending, ["配置项（新增/变更配置已就位）"]);
  ok("停在测试完成前，并列出 09-release.md 未通过项");

  // 8) 用户告知测试完成 → ready-release；此时没清单不许标已上线
  r = await adv({ reqId: REQ.rel, to: "ready-release", note: "测试团队已通过" });
  assert.strictEqual(r.to, "ready-release");
  assert.strictEqual(statusOf(REQ.rel), "ready-release");
  fs.unlinkSync(path.join(TMP, "requirements", REQ.rel, "09-release.md"));
  r = await adv({ reqId: REQ.rel, to: "released", note: "已上线" });
  assert.strictEqual(r.ok, true, "被证据拦是正常结果，不算异常");
  assert.strictEqual(r.stopped.reason, "missing_evidence");
  assert.deepStrictEqual(r.stopped.missing, ["09-release.md"]);
  assert.strictEqual(statusOf(REQ.rel), "ready-release", "缺清单不许标已上线");
  ok("缺上线清单时拒绝标「已上线」，并指出缺哪个文件");

  // 9) 补回清单 → released；归档前仍要人确认复盘
  put(REQ.rel, "09-release.md", "| 检查项 | 状态 | 备注 |\n| --- | --- | --- |\n| 配置项 | 通过 | |\n");
  r = await adv({ reqId: REQ.rel, to: "released", note: "已上线" });
  assert.strictEqual(statusOf(REQ.rel), "released");
  r = await adv({ reqId: REQ.rel });
  assert.strictEqual(r.stopped.reason, "human_gate");
  assert.strictEqual(r.stopped.to, "archived");
  assert.match(r.stopped.waitFor, /复盘/);
  ok("已上线后自动链在归档前停住，等复盘确认");

  // 10) 回退不自动：cr-agent 不许自己退回 developing
  put(REQ.cr, "00-meta.md", meta(REQ.cr, "cr-agent", "T2"));
  put(REQ.cr, "06a-code-review.md", "# 代码评审\n");
  put(REQ.cr, "06-cr-report.md", "# CR 报告\n");
  r = await adv({ reqId: REQ.cr });
  assert.deepStrictEqual(r.steps.map(s => s.to), ["cr-human", "cr-confirmed"]);
  assert.ok(!r.steps.some(s => s.to === "developing"), "回退目标不能被自动链选中");
  ok("回退目标（developing）不会被自动选中；CR 结论按放开后的规则自动确认");

  // 11) 旁路态与不可达目标都要明确拒绝，而不是瞎走
  put(REQ.side, "00-meta.md", meta(REQ.side, "blocked", "T2"));
  r = await adv({ reqId: REQ.side });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.stopped.reason, "side_state");
  r = await adv({ reqId: REQ.t0, to: "draft" });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.stopped.reason, "unreachable_target");
  ok("旁路态不处理、不可达目标明确拒绝");

  // 12) 全程不许绕过既有 require：T2 进 archived 缺 11-retro/SUMMARY 要停
  put(REQ.t2, "00-meta.md", meta(REQ.t2, "released", "T2", 9));
  r = await adv({ reqId: REQ.t2, to: "archived", note: "复盘完成" });
  assert.strictEqual(r.stopped.reason, "missing_evidence");
  assert.ok(r.stopped.missing.includes("11-retro.md"));
  assert.ok(r.stopped.missing.includes("SUMMARY.md"));
  ok("既有 require 一并不放宽（归档仍要求 SUMMARY + 11-retro）");

  console.log(`\n全部通过：${passed} 项断言组（临时目录 ${TMP}）`);
})().catch(e => {
  console.error("\n✘ 测试失败：", e && e.message);
  process.exit(1);
});