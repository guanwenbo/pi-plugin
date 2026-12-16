/**
 * Subagent 看板 — PI-Desktop 插件入口。
 *
 * 面板（work panel 视图）只负责画，数据全在这里算：
 *   board.snapshot  列出会话 + 每个会话的 delegation 快照（按会话归组）
 *   board.detail    单个 delegation 的完整任务简报与报告
 *
 * 数据来源，以及为什么必须是这两处：
 *   · 会话清单 / 标题 / 最后活动时间 → pi.session.list（session.read.all）
 *   · delegation 明细 → 本应用自己的会话记录 sessions/<id>.jsonl（只读）
 * 宿主没有给插件开放 subagent 运行时 API（sidecar 的 agent.getStatus 只回
 * isRunning 一类的回合级字段，也不在插件允许的通道里），所以「进行到哪一步」
 * 只能取最后一次落盘的上报：Task 启动时的快照、父会话每次 TaskWait/TaskList
 * 查询带回来的检查点、以及结束时的结算。视图必须如实标注这一点。
 *
 * 看板本身只读：不写会话、不启动/停止/干预任何 agent。
 * 唯一的写和外网都在自更新里（updater.js）：从仓库 latest.json 查版本、按 manifest 的
 * url 下载 .piplug（sha256 + size 校验）后覆盖自己这个插件目录，旧文件先备份到临时目录。
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const store = require("./lib/session-store");
const updater = require("./updater.js");

/** 自己的目录与清单：自更新要读当前版本、并写回自己的安装目录。 */
const PLUGIN_DIR = __dirname;
const OWN_MANIFEST = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "manifest.json"), "utf8"));
/** 更新前的备份目录：applyStaged 失败可以直接 rollback 回滚。 */
const BACKUP_DIR = path.join(os.tmpdir(), "pi-subagent-board-update");

const VIEW_ID = "subagent-board";
const OPEN_COMMAND = "subagent-board.open";
const CHECK_COMMAND = "subagent-board.checkUpdate";
const APPLY_COMMAND = "subagent-board.applyUpdate";

const DEFAULT_REFRESH_MS = 1500;
const DEFAULT_SCAN_HOURS = 72;
const DEFAULT_MAX_SESSIONS = 80;
/** 一次快照最多解析多少个「变了」的会话；其余留给下一轮，首屏不会被拖死。 */
const CHANGED_BUDGET = 6;
/** 会话清单缓存窗口：面板 1.5s 一轮，没必要每轮都问宿主。 */
const SESSION_LIST_TTL_MS = 8000;

const state = {
  sessionList: null,
  sessionListAt: 0,
};

let commandsRegistered = false;
/** 定时器集合，卸载时统一清掉。 */
const updateTimers = [];
let updateTimer = null;
/** 最近一次更新检查的结果，快照里带给视图（页脚显示版本/可更新）。 */
let updateState = { checkedAt: null, available: false, latest: null, appliedTo: null, error: null };

async function pluginLocale() {
  for (const read of [
    () => pi.app?.getLocale?.(),
    async () => (await pi.app?.getAppearance?.())?.locale,
  ]) {
    try {
      const value = await read();
      if (typeof value === "string" && value !== "") return value;
    } catch {
      // 继续用下一个来源
    }
  }
  return "en";
}

function isZh(locale) {
  return String(locale ?? "").toLowerCase().startsWith("zh");
}

async function onLoad() {
  const locale = await pluginLocale();
  const zh = isZh(locale);

  await safeRegister({
    id: OPEN_COMMAND,
    title: zh ? "Subagent 看板: 在右侧打开" : "Subagent Board: Open in the work panel",
    keywords: ["subagent", "delegation", "task", "看板", "子代理"],
    run: async () => {
      const active = await safeActiveSession();
      await pi.ui.revealView({
        viewId: VIEW_ID,
        ...(active === null ? {} : { location: active.sessionId }),
      });
    },
  });
  await safeRegister({
    id: CHECK_COMMAND,
    title: zh ? "Subagent 看板: 检查更新" : "Subagent Board: Check for updates",
    keywords: ["subagent", "update", "更新", "升级"],
    run: () => commandCheckUpdate(),
  });
  await safeRegister({
    id: APPLY_COMMAND,
    title: zh ? "Subagent 看板: 更新插件" : "Subagent Board: Update plugin",
    keywords: ["subagent", "update", "更新", "升级"],
    run: () => commandApplyUpdate(),
  });
  commandsRegistered = true;

  // 加载后 20 秒查一次，之后周期性复查；默认自动装（设置 autoUpdate 可关）。
  startUpdateSchedule(await readSettings());
}

async function onUnload() {
  if (!commandsRegistered) return;
  commandsRegistered = false;
  for (const id of [OPEN_COMMAND, CHECK_COMMAND, APPLY_COMMAND]) {
    try {
      await pi.commands.unregister(id);
    } catch {
      // 已经没了就算了
    }
  }
  stopUpdateSchedule();
  state.sessionList = null;
}

// ---------------------------------------------------------------- 自更新
// 宿主 market.applyUpdates 只覆盖 source=marketplace 的插件，本地安装的拿不到宿主更新
// 通道，所以这里自己查仓库根 latest.json（updater.js 与 archify / excalidraw 同一份实现）。

async function commandCheckUpdate() {
  const info = await updater.checkForUpdate(OWN_MANIFEST.id, OWN_MANIFEST.version);
  const message =
    info.latest === null
      ? "更新清单里没有这个插件"
      : info.available
        ? `${OWN_MANIFEST.name} ${info.latest} 可用（当前 ${info.current}），运行命令「更新插件」安装`
        : `${OWN_MANIFEST.name} 已是最新（${info.current}）`;
  await toast(message);
  return info;
}

async function commandApplyUpdate() {
  return applyUpdate({ manual: true });
}

/**
 * 一轮「查 + 可选自动装」。
 * trigger 只用于日志（startup / interval / manual）。
 */
async function runUpdateCycle(trigger) {
  try {
    const info = await updater.checkForUpdate(OWN_MANIFEST.id, OWN_MANIFEST.version);
    updateState = {
      checkedAt: Date.now(),
      available: info.available,
      latest: info.latest,
      appliedTo: updateState.appliedTo,
      error: null,
    };
    logEvent("update.checked", { trigger, current: info.current, latest: info.latest, available: info.available });
    if (!info.available) return info;

    const settings = await readSettings();
    if (!settings.autoUpdate) {
      if (updateState.appliedTo === null) {
        await notifyUser(`${OWN_MANIFEST.name} 有新版 ${info.latest}`, "命令面板执行「Subagent 看板: 更新插件」");
      }
      return info;
    }
    const applied = await applyUpdate({ info });
    return { ...info, ...applied };
  } catch (error) {
    updateState = { ...updateState, checkedAt: Date.now(), error: String(error?.message ?? error) };
    logEvent("update.failed", { trigger, error: updateState.error });
    return null;
  }
}

/** 下载 → 校验 → 覆盖自身。manual=true 时把「已是最新」也说出来。 */
async function applyUpdate(options) {
  const info = options?.info ?? (await updater.checkForUpdate(OWN_MANIFEST.id, OWN_MANIFEST.version));
  if (!info.available || info.entry === null || typeof info.entry !== "object") {
    if (options?.manual === true) await toast(`${OWN_MANIFEST.name} 已是最新（${info.current}）`);
    return { updated: false, version: info.current };
  }
  const stagingDir = path.join(BACKUP_DIR, "staging");
  const staged = await updater.downloadAndStage(info.entry, stagingDir);
  updater.applyStaged(staged.stagingDir, PLUGIN_DIR, path.join(BACKUP_DIR, `previous-${info.current}`));
  updateState = { ...updateState, available: false, appliedTo: staged.version };
  logEvent("update.applied", { from: info.current, to: staged.version });
  await notifyUser(`${OWN_MANIFEST.name} 已更新到 ${staged.version}`, "重启 PI-Desktop 生效");
  return { updated: true, from: info.current, to: staged.version };
}

/** 通知优先用 notify（需要 notify 权限），不行就退回 toast，再不行只留日志。 */
async function notifyUser(title, body) {
  try {
    await pi.ui.notify({ title, body });
    return true;
  } catch {
    // notify 不可用：继续试 toast
  }
  try {
    await pi.ui.showToast(`${title} · ${body}`);
    return true;
  } catch {
    logEvent("update.notifyFailed", { title });
    return false;
  }
}

/**
 * 加载后 20 秒首查，之后按 updateCheckHours 复查。
 * 只在加载时查一次是不够的：app 常常连开几天，第一次查的时候新版本可能还没发。
 */
function startUpdateSchedule(settings) {
  stopUpdateSchedule();
  const first = setTimeout(() => {
    void runUpdateCycle("startup");
  }, 20000);
  if (typeof first.unref === "function") first.unref();
  const hours = Math.max(1, Math.min(72, settings.updateCheckHours));
  updateTimer = setInterval(() => {
    void runUpdateCycle("interval");
  }, hours * 3600 * 1000);
  if (typeof updateTimer.unref === "function") updateTimer.unref();
  updateTimers.push(first, updateTimer);
}

function stopUpdateSchedule() {
  for (const timer of updateTimers) {
    clearTimeout(timer);
    clearInterval(timer);
  }
  updateTimers.length = 0;
  updateTimer = null;
}

/** 单条命令注册失败（例如 id 冲突）不应该连带让后面的事情全不执行。 */
async function safeRegister(spec) {
  try {
    await pi.commands.register(spec);
    return true;
  } catch (error) {
    logEvent("command.registerFailed", { id: spec?.id, error: String(error?.message ?? error) });
    return false;
  }
}

function logEvent(event, data) {
  try {
    console.log(`[subagent-board] ${event} ${JSON.stringify(data ?? {})}`);
  } catch {
    // 日志失败不影响任何功能
  }
}

async function toast(message) {
  try {
    await pi.ui.showToast(message);
  } catch {
    // toast 不可用就算了，返回值里也有结果
  }
}

async function safeActiveSession() {
  try {
    const snapshot = await pi.session.getActive();
    const sessionId = typeof snapshot?.sessionId === "string" ? snapshot.sessionId.trim() : "";
    return sessionId === "" ? null : { sessionId };
  } catch {
    return null;
  }
}

async function readSettings() {
  let settings = {};
  try {
    settings = (await pi.plugin.getSettings()) ?? {};
  } catch {
    settings = {};
  }
  return {
    refreshMs: clampInt(settings.refreshMs, 600, 10000, DEFAULT_REFRESH_MS),
    scanHours: clampInt(settings.scanHours, 1, 720, DEFAULT_SCAN_HOURS),
    maxSessions: clampInt(settings.maxSessions, 20, 400, DEFAULT_MAX_SESSIONS),
    autoUpdate: settings.autoUpdate !== false,
    updateCheckHours: clampInt(settings.updateCheckHours, 1, 72, 6),
  };
}

function clampInt(value, min, max, fallback) {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(numeric)));
}

async function onPanelInvoke(channel, payload) {
  if (channel === "board.snapshot") return buildSnapshot(payload);
  if (channel === "board.detail") return buildDetail(payload);
  if (channel === "board.steps") return buildSteps(payload);
  throw new Error(`unknown channel: ${String(channel)}`);
}

/* ---------------------------------------------------------------- 实时委派
 * 宿主 0.27.9 起对插件开放了两个通道（权限 session.read.delegations）：
 *   pi.delegations.list({ sessionId })                     → { delegations: [...] }
 *   pi.delegations.get({ sessionId, delegationId, stepLimit }) → { delegationId, ..., steps: [...] }
 * 前者是 agent 运行时里还活着的委派（只覆盖本次运行内有 runtime 的会话），
 * 后者带最近 N 步工具调用。落盘记录（store）仍是历史会话的唯一来源，两个合起来用：
 * 活着的会话以实时数据为准，历史会话走记录回放。
 */

/** 运行时返回的委派投影 → 看板卡片形状。字段名两边不一样（modelId/lastToolName）。 */
function normalizeLiveDelegation(entry) {
  const status = String(entry?.status ?? "unknown").trim().toLowerCase();
  const finished = status === "completed" || status === "failed" || status === "stopped" || status === "aborted";
  return {
    key: entry?.delegationId ? `live:${entry.delegationId}` : `live:${Math.random().toString(36).slice(2)}`,
    delegationId: typeof entry?.delegationId === "string" ? entry.delegationId : "",
    callId: "",
    agent: typeof entry?.agent === "string" && entry.agent !== "" ? entry.agent : "subagent",
    label: "",
    briefPreview: "",
    model: typeof entry?.modelId === "string" ? entry.modelId : "",
    thinking: typeof entry?.thinkingLevel === "string" ? entry.thinkingLevel : "",
    status: status === "" ? "unknown" : status,
    finished,
    live: true,
    startedAt: Number.isFinite(entry?.startedAt) ? entry.startedAt : null,
    completedAt: Number.isFinite(entry?.completedAt) ? entry.completedAt : null,
    elapsedMs: Number.isFinite(entry?.startedAt) ? Math.max(0, (entry.completedAt ?? Date.now()) - entry.startedAt) : null,
    turns: Number.isFinite(entry?.turns) ? entry.turns : null,
    toolCalls: Number.isFinite(entry?.toolCalls) ? entry.toolCalls : null,
    lastTool: typeof entry?.lastToolName === "string" ? entry.lastToolName : "",
    checkpointAt: Date.now(),
    progressSource: "live",
    hasReport: false,
    error: entry?.error ?? null,
    resumedFrom: typeof entry?.resumedFrom === "string" ? entry.resumedFrom : "",
    contextCompactions: Number.isFinite(entry?.contextCompactions) ? entry.contextCompactions : null,
  };
}

/** 读运行时里活着的委派；宿主不支持/会话没有 runtime 时返回 null（不是错误）。 */
async function readLiveDelegations(sessionId) {
  if (typeof pi?.delegations?.list !== "function") return null;
  try {
    const result = await pi.delegations.list({ sessionId });
    const rows = Array.isArray(result?.delegations) ? result.delegations : Array.isArray(result) ? result : null;
    if (rows === null) return null;
    return rows.map(normalizeLiveDelegation);
  } catch {
    return null;
  }
}

/** 实时委派覆盖在记录回放之上：同 delegationId 以实时为准，历史条目保留。 */
function mergeLiveDelegations(recorded, live) {
  const byId = new Map();
  for (const item of recorded) {
    if (typeof item.delegationId === "string" && item.delegationId !== "") byId.set(item.delegationId, item);
  }
  const merged = [];
  const seen = new Set();
  for (const item of live) {
    const base = item.delegationId === "" ? undefined : byId.get(item.delegationId);
    if (item.delegationId !== "") seen.add(item.delegationId);
    merged.push(
      base === undefined
        ? item
        : {
            ...base,
            ...item,
            // key 必须沿用账本那条（`d:<delegationId>`）：board.detail 是按它查账本的，
            // 用实时的 `live:` 前缀会永远查不到，简报和步骤就都空了。
            key: base.key,
            callId: base.callId,
            briefPreview: base.briefPreview ?? "",
            hasReport: base.hasReport === true,
            label: base.label ?? "",
          },
    );
  }
  // 对账：运行时里有委派（live 非空）就说明这个会话的 runtime 还在，而且它从不修剪仍然
  // running 的委派 —— 所以「账本里还标 running、运行时里却没有」的，是**已经结束但没收到
  // 结算快照**的历史委派（父会话之后没再 TaskWait/TaskList）。把它们标成 ended，别再当在跑。
  // live 为空时无法区分「运行时没了」和「运行时里没有委派」，保守不动。
  const runtimeLive = live.length > 0;
  for (const item of recorded) {
    if (item.delegationId !== "" && seen.has(item.delegationId)) continue;
    if (runtimeLive && item.status === "running") {
      const lastKnown = item.checkpointAt ?? item.startedAt;
      const knownMs = item.startedAt === null || lastKnown === null ? null : Math.max(0, lastKnown - item.startedAt);
      merged.push({
        ...item,
        live: false,
        // 不在运行时里 = 已经结束了。没有结算快照就不知道它是成功还是被停/失败，
        // 但「还在跑」这件事是确定的否定，所以按已结束算：状态记 completed、标 reconciled。
        status: "completed",
        finished: true,
        progressSource: "reconciled",
        // 只知道「开始 → 最后一条落盘」，不到 1 秒的差值没意义，宁可不显示用时
        elapsedMs: knownMs !== null && knownMs >= 1000 ? knownMs : null,
      });
      continue;
    }
    merged.push({ ...item, live: false });
  }
  merged.sort((left, right) => (right.startedAt ?? right.checkpointAt ?? 0) - (left.startedAt ?? left.checkpointAt ?? 0));
  return merged.slice(0, 200);
}

function summarize(delegations) {
  const count = (status) => delegations.filter((item) => item.status === status).length;
  return {
    total: delegations.length,
    running: count("running"),
    completed: count("completed"),
    failed: count("failed"),
    stopped: count("stopped") + count("aborted"),
    ended: 0,
    truncated: false,
    lastStartedAt: delegations.reduce((acc, item) => Math.max(acc, item.startedAt ?? 0), 0) || null,
    lastCheckpointAt: delegations.reduce((acc, item) => Math.max(acc, item.checkpointAt ?? 0), 0) || null,
  };
}

/** 单个委派的最近 N 步（工具开始/结束）。 */
async function buildSteps(payload) {
  const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
  const delegationId = typeof payload?.delegationId === "string" ? payload.delegationId.trim() : "";
  if (sessionId === "" || delegationId === "") throw new Error("board.steps requires sessionId and delegationId");
  const stepLimit = clampInt(payload?.stepLimit, 1, 50, 20);
  if (typeof pi?.delegations?.get !== "function") return { available: false, steps: [] };
  let detail;
  try {
    detail = await pi.delegations.get({ sessionId, delegationId, stepLimit });
  } catch {
    return { available: false, steps: [] };
  }
  const record = detail?.delegation ?? detail;
  const raw = Array.isArray(record?.steps) ? record.steps : [];
  const steps = raw.map((step) => ({
    toolCallId: typeof step?.toolCallId === "string" ? step.toolCallId : "",
    toolName: typeof step?.toolName === "string" ? step.toolName : "",
    phase: step?.phase === "start" ? "start" : "end",
    at: Number.isFinite(step?.at) ? step.at : null,
    durationMs: Number.isFinite(step?.durationMs) ? step.durationMs : null,
    status: typeof step?.status === "string" ? step.status : "",
  }));
  return { available: true, stepLimit, steps };
}

function buildDetail(payload) {
  const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
  const key = typeof payload?.key === "string" ? payload.key.trim() : "";
  if (sessionId === "" || key === "") throw new Error("board.detail requires sessionId and key");
  let detail = store.detail(sessionId, key);
  if (detail === null) {
    // 实时条目可能带着 `live:<delegationId>` 的 key 过来（账本还没这条时），按 id 再找一次。
    const delegationId = key.startsWith("live:") ? key.slice(5) : key.startsWith("d:") ? key.slice(2) : "";
    if (delegationId !== "") detail = store.detailByDelegation(sessionId, delegationId);
  }
  // report 可能很长，视图只渲染窗口内的一段，这里先截断，避免把 MB 级文本推过桥。
  const rows = Array.isArray(detail?.rows) ? detail.rows : [];
  return {
    sessionId,
    key,
    brief: truncate(detail?.brief ?? "", 4000),
    report: truncate(detail?.report ?? "", 12000),
    error: detail?.error ?? null,
    // 子 agent 自己的每一步（读取/搜索/修改/思考…），已压成一行摘要
    rows: rows.length > 400 ? rows.slice(-400) : rows,
    stepsTotal: Number.isFinite(detail?.stepsTotal) ? detail.stepsTotal : rows.length,
  };
}

/**
 * 会话清单：优先问宿主（有标题、项目、最后活动时间），
 * 宿主不可用时退回到会话目录里的文件名，至少让看板能用。
 */
async function listSessions(settings) {
  const now = Date.now();
  if (state.sessionList !== null && now - state.sessionListAt < SESSION_LIST_TTL_MS) {
    return state.sessionList;
  }

  const files = store.listSessionFiles();
  const byId = new Map(files.files.map((file) => [file.sessionId, file]));
  const sessions = [];
  let source = "files";

  try {
    // 不传参数：宿主的 session.list 会严格校验入参，多传字段会被直接拒绝。
    const result = await pi.session.list();
    const rows = Array.isArray(result?.sessions) ? result.sessions : Array.isArray(result) ? result : [];
    for (const row of rows) {
      const sessionId = String(row?.sessionId ?? row?.id ?? "").trim();
      if (sessionId === "") continue;
      sessions.push({
        sessionId,
        title: String(row?.title ?? "").trim(),
        projectPath: typeof row?.projectPath === "string" ? row.projectPath : null,
        updatedAt: parseTime(row?.updatedAt) ?? parseTime(row?.createdAt),
        messageCount: typeof row?.messageCount === "number" ? row.messageCount : null,
        hasTranscript: byId.has(sessionId),
      });
    }
    if (sessions.length > 0) source = "host";
  } catch {
    // 宿主不可用就用文件兜底
  }

  if (source === "files") {
    for (const file of files.files) {
      sessions.push({
        sessionId: file.sessionId,
        title: "",
        projectPath: null,
        updatedAt: file.mtimeMs,
        messageCount: null,
        hasTranscript: true,
      });
    }
  }

  sessions.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
  const value = { source, sessions, transcriptsAvailable: files.available, at: now };
  state.sessionList = value;
  state.sessionListAt = now;
  return value;
}

function parseTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

async function buildSnapshot(payload) {
  const settings = await readSettings();
  const selectedId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
  const listing = await listSessions(settings);
  const cutoff = Date.now() - settings.scanHours * 3600 * 1000;

  // 候选会话：最近活动在窗口内的（运行中的委派不会被时间窗口挡住 ——
  // 只要它的记录文件在这个会话里，扫描时自然会被读出来）。
  const candidates = listing.sessions
    .filter((session) => session.hasTranscript && (session.updatedAt ?? 0) >= cutoff)
    .slice(0, settings.maxSessions);

  const index = new Map();
  const order = [];
  for (const session of candidates) {
    index.set(session.sessionId, session);
    order.push(session.sessionId);
  }

  // 选中的会话永远排在最前面，先解析它，面板一打开就是准的。
  const queue = [];
  if (selectedId !== "" && !index.has(selectedId)) {
    index.set(selectedId, { sessionId: selectedId, title: "", projectPath: null, updatedAt: null, messageCount: null, hasTranscript: true });
  }
  if (selectedId !== "") queue.push(selectedId);
  for (const sessionId of order) if (sessionId !== selectedId) queue.push(sessionId);

  const refreshed = new Map();
  let pending = 0;
  let tailOnly = 0;
  let stillReading = 0;
  let liveSessions = 0;
  let budget = CHANGED_BUDGET;
  for (const sessionId of queue.slice(0, settings.maxSessions + 1)) {
    let changed;
    try {
      changed = store.isChanged(sessionId);
    } catch {
      continue;
    }
    // 先按预算决定要不要解析：剩下的留给下一轮，首屏不会被几十个文件拖成几秒。
    if (changed) {
      if (budget <= 0) {
        pending += 1;
        continue;
      }
      budget -= 1;
    }
    let result;
    try {
      result = store.refresh(sessionId);
    } catch {
      continue;
    }
    if (result.truncatedHead) tailOnly += 1;
    if (result.pending) stillReading += 1;
    refreshed.set(sessionId, result);
  }
  store.prune(new Set(refreshed.keys()));

  const groups = [];
  const sessions = [];
  const totals = { running: 0, failed: 0, sessionsWithRunning: 0, scanned: 0, pending };

  for (const [sessionId, result] of refreshed) {
    const meta = index.get(sessionId) ?? { sessionId, title: "", projectPath: null, updatedAt: null };
    let delegations = result.delegations ?? [];
    let stats = result.stats ?? { running: 0, total: 0, failed: 0, truncated: false, lastStartedAt: null, lastCheckpointAt: null };
    // 选中的会话优先用运行时实时状态：它才知道「第几步 / 上一次用了什么工具」。
    let live = false;
    if (sessionId === selectedId) {
      const liveRows = await readLiveDelegations(sessionId);
      if (liveRows !== null) {
        delegations = mergeLiveDelegations(delegations, liveRows);
        stats = summarize(delegations);
        live = true;
        liveSessions += 1;
      }
    }
    totals.scanned += 1;
    totals.running += stats.running;
    totals.failed += stats.failed;
    if (stats.running > 0) totals.sessionsWithRunning += 1;
    sessions.push({
      sessionId,
      title: meta.title ?? "",
      projectPath: meta.projectPath ?? null,
      updatedAt: meta.updatedAt ?? null,
      running: stats.running,
      total: stats.total,
      failed: stats.failed,
      scanned: true,
    });
    if (delegations.length === 0) continue;
    groups.push({
      sessionId,
      title: meta.title ?? "",
      projectPath: meta.projectPath ?? null,
      updatedAt: meta.updatedAt ?? null,
      live,
      stats,
      delegations,
    });
  }

  // 没扫到的会话也带上（计数为未知），让选择器能点开、也不会凭空消失。
  // 上限是为了让桥消息别因为几百个会话变成几 MB。
  const PICKER_EXTRA = 120;
  const listed = new Set(sessions.map((session) => session.sessionId));
  let extra = 0;
  for (const session of listing.sessions) {
    if (extra >= PICKER_EXTRA) break;
    if (listed.has(session.sessionId)) continue;
    listed.add(session.sessionId);
    extra += 1;
    sessions.push({
      sessionId: session.sessionId,
      title: session.title ?? "",
      projectPath: session.projectPath ?? null,
      updatedAt: session.updatedAt ?? null,
      running: null,
      total: null,
      failed: null,
      scanned: false,
      hasTranscript: session.hasTranscript === true,
    });
  }

  groups.sort((left, right) => (right.stats.running - left.stats.running) || ((right.updatedAt ?? 0) - (left.updatedAt ?? 0)));
  sessions.sort((left, right) => ((right.running ?? -1) - (left.running ?? -1)) || ((right.updatedAt ?? 0) - (left.updatedAt ?? 0)));

  const notes = [];
  if (!listing.transcriptsAvailable) notes.push({ code: "transcriptsUnavailable" });
  if (listing.source === "files") notes.push({ code: "sessionListFromFiles" });
  if (pending > 0) notes.push({ code: "warmingUp", params: { pending } });
  if (liveSessions === 0) notes.push({ code: "noLiveRuntime" });
  if (tailOnly > 0) notes.push({ code: "tailOnly", params: { sessions: tailOnly, mb: 48 } });
  if (stillReading > 0) notes.push({ code: "stillReading", params: { sessions: stillReading } });
  if (candidates.length >= settings.maxSessions) notes.push({ code: "scanTruncated", params: { max: settings.maxSessions } });

  return {
    generatedAt: Date.now(),
    pluginVersion: OWN_MANIFEST.version,
    update: updateState,
    settings,
    selectedSessionId: selectedId === "" ? null : selectedId,
    sessions,
    groups,
    totals,
    notes,
  };
}

function truncate(text, max) {
  const value = String(text ?? "").replace(/\r/g, "");
  return value.length <= max ? value : `${value.slice(0, max)}\n…`;
}

module.exports = { onLoad, onUnload, onPanelInvoke };