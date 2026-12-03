/**
 * lib/ledger.js — 把会话记录归并成「delegation 账本」。
 *
 * 为什么需要这一层：PI-Desktop 的 subagent（Task 委派）没有向插件开放运行时
 * API，它的生命周期只落在父会话的 transcript 里：
 *
 *   1. Task 调用本身
 *      { type: "tool_call", name: "Task", callId,
 *        args: { agent, description, task, model },
 *        result: { details: { delegationId, agent, modelId, thinkingLevel,
 *                             status, startedAt, completedAt, turns,
 *                             toolCalls, lastToolName, report?, error? } } }
 *   2. 父会话对委派状态的每一次「查询」
 *      TaskWait / TaskList → result.details.delegations[]
 *      TaskStop            → result.details.stopped[]
 *
 * 账本 = 按 delegationId 归并所有快照：状态「已结束 > 运行中」，进度取已知
 * 最大值（只增不减），report/error 取最新非空。运行中 subagent 的进度因此
 * 是**最近一次落盘上报的检查点**，不是逐 token 实时流 —— 视图必须如实标注。
 *
 * 设计成增量对象而不是一次性函数：主进程每轮只读文件新增的尾部字节，
 * 把新条目喂给同一个账本，避免反复解析几 MB 的历史记录。
 */

/** 一个会话最多保留多少条 delegation（按开始时间倒序截断）。 */
const MAX_DELEGATIONS = 200;
/** 单个委派最多留多少步摘要（够翻很久了，避免几百 MB 会话把内存吃掉）。 */
const MAX_STEPS_PER_DELEGATION = 400;

const { describeRow } = require("./steps");

const TASK_TOOLS = new Set(["Task", "TaskWait", "TaskList", "TaskStop"]);
const SETTLED = new Set(["completed", "failed", "stopped", "aborted"]);

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value) {
  return typeof value === "string" ? value : "";
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * `result` 正常是 `{content, details}`，但历史记录里也可能是被扁平化成 JSON
 * 字符串的同一份内容（block.text）。两种都认，取不到就是 null。
 */
function readDetails(result, fallbackText) {
  if (isObject(result) && isObject(result.details)) return result.details;
  for (const candidate of [result, fallbackText]) {
    if (typeof candidate === "string") {
      if (!candidate.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(candidate);
        if (isObject(parsed) && isObject(parsed.details)) return parsed.details;
      } catch {
        // 不是完整 JSON，换下一个候选
      }
      continue;
    }
    if (isObject(candidate) && isObject(candidate.details)) return candidate.details;
  }
  return null;
}

/** 快照的观测时间：工具调用自身的完成时间优先，退回到消息时间。 */
function observedAt(block, entry) {
  const completed = Date.parse(str(block.completedAt));
  if (Number.isFinite(completed)) return completed;
  const created = Date.parse(str(entry.createdAt));
  if (Number.isFinite(created)) return created;
  return null;
}

/**
 * 子 agent 的每一步都被宿主写进父会话记录，靠 meta.parentToolCallId 指回那次 Task 调用。
 * 这里按 parentToolCallId 归集，压缩成 {verb,label,meta,at,toolName,status,durationMs} 一行。
 */
function ingestDelegateRow(ledger, entry) {
  const meta = isObject(entry.meta) ? entry.meta : null;
  if (meta === null) return;
  const parent = typeof meta.parentToolCallId === "string" && meta.parentToolCallId !== ""
    ? meta.parentToolCallId
    : typeof meta.nestedParentToolCallId === "string" ? meta.nestedParentToolCallId : "";
  if (parent === "") return;
  const id = typeof entry.id === "string" ? entry.id : "";
  if (id !== "") {
    if (ledger.seenRows.has(id)) return;
    ledger.seenRows.add(id);
  }
  const row = describeRow(entry);
  if (row === null) return;
  row.agent = typeof meta.agentName === "string" ? meta.agentName : "";
  const list = ledger.rowsByParent.get(parent) ?? [];
  list.push(row);
  if (list.length > MAX_STEPS_PER_DELEGATION) list.splice(0, list.length - MAX_STEPS_PER_DELEGATION);
  ledger.rowsByParent.set(parent, list);
}

function errorOf(value) {
  if (!isObject(value)) return null;
  const code = str(value.code);
  const message = str(value.message);
  if (code === "" && message === "") return null;
  return { code, message };
}

function emptyRecord(key, delegationId, callId) {
  return {
    key,
    delegationId,
    callId,
    agent: "",
    label: "",
    brief: "",
    model: "",
    thinking: "",
    status: "unknown",
    startedAt: null,
    completedAt: null,
    turns: null,
    toolCalls: null,
    lastTool: "",
    checkpointAt: null,
    progressSource: "unknown",
    report: "",
    error: null,
    resumedFrom: "",
    contextCompactions: null,
    job: null,
  };
}

/** 归并一份快照。快照可以来自 Task 的 details，也可以是查询结果数组里的元素。 */
function mergeSnapshot(ledger, snapshot, meta) {
  if (!isObject(snapshot)) return;
  const delegationId = str(snapshot.delegationId).trim();
  const callId = str(meta.callId);

  // 没有 delegationId 的（例如还没建立委派就失败）用 callId 单独成条，别丢证据。
  let key = ledger.byDelegation.get(delegationId);
  if (delegationId !== "" && key === undefined) {
    key = `d:${delegationId}`;
    ledger.byDelegation.set(delegationId, key);
  }
  if (key === undefined) {
    if (callId === "") return;
    key = `c:${callId}`;
  }

  const record = ledger.records.get(key) ?? emptyRecord(key, delegationId, callId);
  if (record.callId === "" && callId !== "") record.callId = callId;
  if (record.delegationId === "" && delegationId !== "") record.delegationId = delegationId;

  if (isObject(meta.args)) {
    if (record.label === "") record.label = str(meta.args.description).trim();
    if (record.brief === "") record.brief = str(meta.args.task);
    if (record.agent === "") record.agent = str(meta.args.agent).trim();
    if (record.model === "") record.model = str(meta.args.model).trim();
  }

  const at = meta.at;
  const isFresh = at !== null && (record.checkpointAt === null || at >= record.checkpointAt);

  const status = str(snapshot.status).trim().toLowerCase();
  // 已结束的状态不会被更晚的 "running" 覆盖：父会话重复查询时可能带回旧快照。
  if (status !== "" && (SETTLED.has(status) || !SETTLED.has(record.status))) record.status = status;

  const agent = str(snapshot.agent).trim();
  if (agent !== "") record.agent = agent;

  const modelId = str(snapshot.modelId).trim();
  if (modelId !== "") record.model = modelId;

  const thinking = str(snapshot.thinkingLevel).trim();
  if (thinking !== "") record.thinking = thinking;

  const startedAt = num(snapshot.startedAt);
  if (startedAt !== null) record.startedAt = record.startedAt === null ? startedAt : Math.min(record.startedAt, startedAt);

  const completedAt = num(snapshot.completedAt);
  if (completedAt !== null) record.completedAt = record.completedAt === null ? completedAt : Math.max(record.completedAt, completedAt);

  // 进度只增不减：同一委派被多次查询时保留最大的那次。
  const incomingTurns = num(snapshot.turns);
  const incomingTools = num(snapshot.toolCalls);
  for (const field of ["turns", "toolCalls", "contextCompactions"]) {
    const value = num(snapshot[field]);
    if (value === null) continue;
    const current = record[field];
    record[field] = current === null ? value : Math.max(current, value);
  }

  // lastTool 跟着「进度最大的那次快照」走，而不是跟着读到它的先后 ——
  // 父会话重试查询时可能把旧快照写在后面。
  const lastTool = str(snapshot.lastToolName);
  if (lastTool !== "") {
    const turnsOk = incomingTurns === null || incomingTurns >= (record.lastToolTurns ?? -1);
    const toolsOk = incomingTools === null || incomingTools >= (record.lastToolTools ?? -1);
    if (record.lastTool === "" || (turnsOk && toolsOk)) {
      record.lastTool = lastTool;
      record.lastToolTurns = incomingTurns ?? record.lastToolTurns ?? null;
      record.lastToolTools = incomingTools ?? record.lastToolTools ?? null;
    }
  }

  const report = str(snapshot.report);
  if (report.trim() !== "") record.report = report;

  const error = errorOf(snapshot.error);
  if (error !== null) record.error = error;

  const resumedFrom = str(snapshot.resumedFrom).trim();
  if (resumedFrom !== "") record.resumedFrom = resumedFrom;

  if (snapshot.job !== undefined) record.job = snapshot.job;

  if (isFresh) {
    record.checkpointAt = at;
    record.progressSource = meta.source;
  }

  ledger.records.set(key, record);
}

/**
 * 新建一本账本。
 *
 * @returns {{ingest: (entries: object[]) => void, snapshot: () => {delegations: object[], stats: object}, detail: (key: string) => object|null}}
 */
function createLedger() {
  const ledger = { records: new Map(), byDelegation: new Map(), rowsByParent: new Map(), seenRows: new Set() };

  function ingest(entries) {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (!isObject(entry) || entry.type !== "message") continue;
      ingestDelegateRow(ledger, entry);
      const blocks = Array.isArray(entry.blocks) ? entry.blocks : [];
      for (const block of blocks) {
        if (!isObject(block) || block.type !== "tool_call") continue;
        const name = str(block.name);
        if (!TASK_TOOLS.has(name)) continue;

        const details = readDetails(block.result, block.text);
        if (details === null) continue;
        const at = observedAt(block, entry);
        const callId = str(block.callId);

        if (name === "Task") {
          const settled = SETTLED.has(str(details.status).trim().toLowerCase());
          mergeSnapshot(ledger, details, {
            at,
            source: settled ? "settled" : "launch",
            callId,
            args: block.args,
          });
          continue;
        }

        const list = name === "TaskStop" ? details.stopped : details.delegations;
        if (!Array.isArray(list)) continue;
        for (const item of list) mergeSnapshot(ledger, item, { at, source: "checkpoint", callId: "" });
      }
    }
  }

  function snapshot() {
    const delegations = [];
    for (const record of ledger.records.values()) {
      const status = record.status === "" ? "unknown" : record.status;
      const finished = SETTLED.has(status);
      const endedAt = record.completedAt;
      delegations.push({
        key: record.key,
        delegationId: record.delegationId,
        callId: record.callId,
        agent: record.agent === "" ? "subagent" : record.agent,
        label: record.label,
        briefPreview: truncate(record.brief, 320),
        model: record.model,
        thinking: record.thinking,
        status,
        finished,
        startedAt: record.startedAt,
        completedAt: endedAt,
        elapsedMs:
          record.startedAt === null ? null : Math.max(0, (endedAt ?? Date.now()) - record.startedAt),
        turns: record.turns,
        toolCalls: record.toolCalls,
        lastTool: record.lastTool,
        checkpointAt: record.checkpointAt,
        progressSource: record.progressSource,
        hasReport: record.report !== "",
        error: record.error,
        resumedFrom: record.resumedFrom,
        contextCompactions: record.contextCompactions,
        steps: record.callId === "" ? 0 : (ledger.rowsByParent.get(record.callId) ?? []).length,
      });
    }

    delegations.sort((left, right) => {
      const a = left.startedAt ?? left.checkpointAt ?? 0;
      const b = right.startedAt ?? right.checkpointAt ?? 0;
      return b - a;
    });

    const kept = delegations.slice(0, MAX_DELEGATIONS);
    return {
      delegations: kept,
      stats: {
        total: kept.length,
        running: kept.filter((item) => item.status === "running").length,
        completed: kept.filter((item) => item.status === "completed").length,
        failed: kept.filter((item) => item.status === "failed").length,
        stopped: kept.filter((item) => item.status === "stopped" || item.status === "aborted").length,
        truncated: delegations.length > kept.length,
        lastStartedAt: maxOf(kept, "startedAt"),
        lastCheckpointAt: maxOf(kept, "checkpointAt"),
      },
    };
  }

  function detail(key) {
    const record = typeof key === "string" ? ledger.records.get(key) : undefined;
    if (record === undefined) return null;
    const rows = record.callId === "" ? [] : ledger.rowsByParent.get(record.callId) ?? [];
    return {
      key: record.key,
      delegationId: record.delegationId,
      brief: record.brief,
      report: record.report,
      error: record.error,
      rows: rows.slice(-MAX_STEPS_PER_DELEGATION),
      stepsTotal: rows.length,
    };
  }

  return { ingest, snapshot, detail };
}

function maxOf(items, field) {
  let max = 0;
  for (const item of items) {
    const value = item[field];
    if (typeof value === "number" && value > max) max = value;
  }
  return max === 0 ? null : max;
}

function truncate(text, max) {
  const value = str(text).replace(/\r/g, "");
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

module.exports = { createLedger, MAX_DELEGATIONS };