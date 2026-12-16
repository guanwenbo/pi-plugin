"use strict";
/**
 * Subagent 看板 — 视图脚本（跑在宿主的隔离视图窗口里）。
 *
 * 只通过 window.pluginBridge 说话：
 *   board.snapshot  主进程算好的会话 + delegation 快照
 *   board.detail    单个 delegation 的完整简报/报告（点开才取）
 *   session.getActive / session:activated / session:turnEnded  跟随当前会话
 * 拿不到 `pi`，也不做任何写操作。
 */
(function () {
  var MESSAGES = {
    "zh-CN": {
      allSessions: "全部会话",
      allSessionsMeta: "{groups} 个会话有记录 · {running} 个在跑",
      filterRunning: "运行中",
      filterAll: "全部",
      filterFailed: "失败",
      loading: "读取中…",
      noSession: "还没有选中会话",
      noSessionSub: "在下面的列表里挑一个会话，或切回「全部会话」",
      noDelegations: "这个会话还没有 subagent",
      noDelegationsSub: "它一旦用 Task 委派 subagent，这里就会出现",
      noMatch: "没有匹配的会话",
      pickerPlaceholder: "搜索会话标题…",
      follow: "跟随当前会话",
      following: "跟随中",
      pinned: "已固定",
      refresh: "刷新",
      source: "进度 = 最近一次上报",
      updatedAt: "{time} 更新",
      status_running: "运行中",
      status_completed: "已完成",
      status_failed: "失败",
      status_stopped: "已停止",
      status_aborted: "已中断",
      status_ended: "已完成",
      status_unknown: "未知",
      kTurns: "第 {n} 轮",
      kTools: "{n} 次工具调用",
      kLastTool: "最近 {tool}",
      checkpointAge: "{ago}前上报",
      checkpointNever: "还没有上报过进度",
      startedAt: "{time} 开始",
      brief: "任务简报",
      report: "回传报告",
      error: "错误",
      info: "详情",
      dDelegation: "delegation",
      dModel: "模型",
      dThinking: "思考级别",
      dDuration: "用时",
      dStarted: "开始",
      dEnded: "结束",
      dResumed: "续跑自",
      dEmpty: "没有更多细节",
      note_warmingUp: "还有 {pending} 个会话在扫描",
      note_scanTruncated: "只扫描最近 {max} 个会话",
      note_tailOnly: "{sessions} 个会话记录过大，只读了最近 {mb}MB",
      note_stillReading: "还有 {sessions} 个会话在继续读记录",
      note_noLiveRuntime: "宿主没有回实时状态，显示的是记录回放",
      version: "v{version}",
      updateAvailable: "可更新 {latest}",
      updateApplied: "已装 {version}，重启生效",
      updateFailed: "更新检查失败",
      badgeLive: "实时",
      badgeReplay: "记录",
      steps: "执行步骤",
      stepsEmpty: "还没有步骤上报",
      stepsHint: "最近 {n} 步",
      stepStart: "开始",
      stepEnd: "结束",
      note_sessionListFromFiles: "宿主会话列表不可用，按记录文件兜底",
      note_transcriptsUnavailable: "读不到会话记录目录",
      diag_title: "看板出错了",
      diag_bridge: "pluginBridge 不可用：请在 PI-Desktop 里打开这个视图",
      second: "秒",
      pagerLabel: "第 {page}/{pages} 页 · 共 {total}",
      pagerPrev: "上一页",
      pagerNext: "下一页",
      minute: "分",
      hour: "小时",
      day: "天",
    },
    en: {
      allSessions: "All sessions",
      allSessionsMeta: "{groups} with records · {running} running",
      filterRunning: "Running",
      filterAll: "All",
      filterFailed: "Failed",
      loading: "Loading…",
      noSession: "No session selected",
      noSessionSub: "Pick one below, or switch back to all sessions",
      noDelegations: "No subagents yet",
      noDelegationsSub: "They show up here once this session delegates with Task",
      noMatch: "No matching session",
      pickerPlaceholder: "Search session titles…",
      follow: "Follow current session",
      following: "Following",
      pinned: "Pinned",
      refresh: "Refresh",
      source: "Progress = last reported checkpoint",
      updatedAt: "updated {time}",
      status_running: "running",
      status_completed: "completed",
      status_failed: "failed",
      status_stopped: "stopped",
      status_aborted: "aborted",
      status_ended: "completed",
      status_unknown: "unknown",
      kTurns: "turn {n}",
      kTools: "{n} tool calls",
      kLastTool: "last {tool}",
      checkpointAge: "reported {ago} ago",
      checkpointNever: "no progress report yet",
      startedAt: "started {time}",
      brief: "Brief",
      report: "Report",
      error: "Error",
      info: "Details",
      dDelegation: "delegation",
      dModel: "Model",
      dThinking: "Thinking",
      dDuration: "Duration",
      dStarted: "Started",
      dEnded: "Ended",
      dResumed: "Resumed from",
      dEmpty: "No further detail",
      note_warmingUp: "Scanning {pending} more sessions",
      note_tailOnly: "{sessions} oversized transcript(s): only the last {mb}MB read",
      note_stillReading: "Still reading {sessions} more transcript(s)",
      note_noLiveRuntime: "No live runtime state; showing transcript replay",
      version: "v{version}",
      updateAvailable: "update {latest} available",
      updateApplied: "{version} installed, restart to apply",
      updateFailed: "update check failed",
      badgeLive: "live",
      badgeReplay: "replay",
      steps: "Steps",
      stepsEmpty: "No steps reported yet",
      stepsHint: "last {n} steps",
      stepStart: "start",
      stepEnd: "end",
      note_scanTruncated: "Only the newest {max} sessions are scanned",
      note_sessionListFromFiles: "Host session list unavailable; falling back to transcript files",
      note_transcriptsUnavailable: "Cannot read the session transcript directory",
      diag_title: "The board failed",
      diag_bridge: "pluginBridge is unavailable — open this view inside PI-Desktop",
      second: "s",
      pagerLabel: "{page}/{pages} · {total} total",
      pagerPrev: "Prev",
      pagerNext: "Next",
      minute: "m",
      hour: "h",
      day: "d",
    },
  };

  var LOCALE = /^zh/i.test(String(navigator.language || "")) ? "zh-CN" : "en";
  document.documentElement.lang = LOCALE;
  /** 每页多少张卡：长会话的「全部 / 失败」动辄几十条，一页 10 张足够扫。 */
  var PAGE_SIZE = 10;

  function t(key, vars) {
    var table = MESSAGES[LOCALE] || MESSAGES["zh-CN"];
    var text = table[key];
    if (text === undefined) text = MESSAGES["zh-CN"][key];
    if (text === undefined) return key;
    if (!vars) return text;
    return text.replace(/\{(\w+)\}/g, function (match, name) {
      return name in vars ? String(vars[name]) : match;
    });
  }

  var bridge = window.pluginBridge;
  function invoke(method, payload) {
    if (!bridge || typeof bridge.invoke !== "function") {
      return Promise.reject(new Error(t("diag_bridge")));
    }
    return bridge.invoke(method, payload);
  }

  var el = {
    list: document.getElementById("list"),
    sessionBtn: document.getElementById("session-btn"),
    sessionLabel: document.getElementById("session-label"),
    followDot: document.getElementById("follow-dot"),
    chips: document.getElementById("chips"),
    picker: document.getElementById("picker"),
    pickerSearch: document.getElementById("picker-search"),
    pickerList: document.getElementById("picker-list"),
    countRunning: document.getElementById("count-running"),
    countTotal: document.getElementById("count-total"),
    countFailed: document.getElementById("count-failed"),
    footSource: document.getElementById("foot-source"),
    footUpdated: document.getElementById("foot-updated"),
    footRefresh: document.getElementById("foot-refresh"),
    pager: document.getElementById("pager"),
    pageLabel: document.getElementById("page-label"),
    pagePrev: document.getElementById("page-prev"),
    pageNext: document.getElementById("page-next"),
  };

  var state = {
    /** follow：跟着用户正在看的会话；pinned：看用户点开的会话；all：全部会话 */
    mode: "follow",
    activeSessionId: null,
    pinnedSessionId: null,
    filter: "all",
    page: 0,
    snapshot: null,
    /** `${sessionId}|${key}` -> {brief, report, error} | "loading" */
    details: new Map(),
    expanded: new Set(),
    search: "",
    poll: null,
    pageKey: "",
    preScroll: new Map(),
    /** 展开卡片拿到的最近 N 步：key -> {steps, at, available} | "loading" */
    steps: new Map(),
    /** 详情（含子 agent 步骤行）上次取到的时间，运行中按 2 秒节流重取 */
    detailAt: new Map(),
    error: null,
  };

  // ---------------------------------------------------------------- utilities
  function fmtDuration(ms) {
    if (typeof ms !== "number" || !isFinite(ms) || ms < 0) return "—";
    if (ms < 1000) return Math.round(ms) + "ms";
    var s = Math.floor(ms / 1000);
    if (s < 60) return s + t("second");
    var m = Math.floor(s / 60);
    if (m < 60) return m + t("minute") + String(s % 60).padStart(2, "0") + t("second");
    var h = Math.floor(m / 60);
    if (h < 24) return h + t("hour") + String(m % 60).padStart(2, "0") + t("minute");
    return Math.floor(h / 24) + t("day");
  }

  function fmtClock(value) {
    if (typeof value !== "number" || value <= 0) return "";
    try {
      return new Date(value).toLocaleTimeString(LOCALE, { hour12: false });
    } catch (error) {
      return "";
    }
  }

  function statusLabel(status) {
    var key = "status_" + String(status || "unknown");
    var text = t(key);
    return text === key ? String(status || "") : text;
  }

  function node(tag, className, text) {
    var created = document.createElement(tag);
    if (className) created.className = className;
    if (text !== undefined && text !== null) created.textContent = String(text);
    return created;
  }

  // ------------------------------------------------------------------ subject
  function subjectSessionId() {
    if (state.mode === "follow") return state.activeSessionId;
    if (state.mode === "pinned") return state.pinnedSessionId;
    return null;
  }

  function groupFor(sessionId) {
    var snapshot = state.snapshot;
    if (!snapshot) return null;
    for (var i = 0; i < snapshot.groups.length; i += 1) {
      if (snapshot.groups[i].sessionId === sessionId) return snapshot.groups[i];
    }
    return null;
  }

  function sessionMeta(sessionId) {
    var snapshot = state.snapshot;
    if (!snapshot) return null;
    for (var i = 0; i < snapshot.sessions.length; i += 1) {
      if (snapshot.sessions[i].sessionId === sessionId) return snapshot.sessions[i];
    }
    return null;
  }

  function titleOf(sessionId) {
    var meta = sessionMeta(sessionId);
    if (meta && meta.title) return meta.title;
    var group = groupFor(sessionId);
    if (group && group.title) return group.title;
    return sessionId ? String(sessionId).slice(0, 8) : t("allSessions");
  }

  // 「跟随」但没有可跟随的会话时按「全部会话」显示，否则面板会一直空着。
  function effectiveMode() {
    if (state.mode === "follow" && state.activeSessionId === null) return "all";
    return state.mode;
  }

  function visibleGroups() {
    var snapshot = state.snapshot;
    if (!snapshot) return [];
    if (effectiveMode() === "all") return snapshot.groups;
    var sessionId = subjectSessionId();
    if (!sessionId) return [];
    var group = groupFor(sessionId);
    return group ? [group] : [{ sessionId: sessionId, title: titleOf(sessionId), stats: { running: 0, total: 0, failed: 0 }, delegations: [] }];
  }

  function matchesFilter(delegation) {
    if (state.filter === "running") return delegation.status === "running";
    if (state.filter === "failed") return delegation.status === "failed";
    return true;
  }

  function renderHeader() {
    var snapshot = state.snapshot;
    var subject = subjectSessionId();
    var label;
    if (effectiveMode() === "all") {
      label = t("allSessions");
    } else if (subject) {
      label = titleOf(subject);
    } else {
      label = t("noSession");
    }
    el.sessionLabel.textContent = label;
    el.followDot.dataset.follow = state.mode === "follow" ? "on" : "off";
    el.sessionBtn.title = state.mode === "follow" ? t("following") : state.mode === "pinned" ? t("pinned") : t("allSessions");

    var groups = snapshot ? (effectiveMode() === "all" ? snapshot.groups : visibleGroups()) : [];
    var running = 0;
    var total = 0;
    var failed = 0;
    for (var i = 0; i < groups.length; i += 1) {
      for (var j = 0; j < groups[i].delegations.length; j += 1) {
        var d = groups[i].delegations[j];
        total += 1;
        if (d.status === "running") running += 1;
        if (d.status === "failed") failed += 1;
      }
    }
    el.countRunning.textContent = String(running);
    el.countTotal.textContent = String(total);
    el.countFailed.textContent = String(failed);

    var chips = el.chips.querySelectorAll("[data-filter]");
    for (var k = 0; k < chips.length; k += 1) {
      chips[k].setAttribute("aria-pressed", chips[k].dataset.filter === state.filter ? "true" : "false");
    }
  }

  function cardFor(group, delegation) {
    var id = group.sessionId + "|" + delegation.key;
    var card = node("section", "card");
    card.dataset.id = id;

    var head = node("button", "card-head");
    head.type = "button";
    head.setAttribute("aria-expanded", state.expanded.has(id) ? "true" : "false");
    head.appendChild(node("span", "status-dot"));

    var title = node("div", "card-title");
    var nameRow = node("div", "name");
    nameRow.appendChild(node("span", "agent", delegation.agent));
    nameRow.appendChild(node("span", "state", statusLabel(delegation.status)));
    nameRow.appendChild(node("span", "badge"));
    nameRow.appendChild(node("span", "elapsed"));
    title.appendChild(nameRow);
    if (delegation.label) title.appendChild(node("div", "desc", delegation.label));
    head.appendChild(title);
    card.appendChild(head);

    var progress = progressFor(delegation);
    if (progress.childNodes.length > 0) card.appendChild(progress);

    var body = node("div", "card-body");
    body.hidden = !state.expanded.has(id);
    if (state.expanded.has(id)) paintBody(body, group.sessionId, delegation, id);
    card.appendChild(body);

    applyLiveFields(card, delegation);
    return card;
  }

  /** 状态点 / 状态文字 / 用时：这三样每次轮询都可能变，原地改。 */
  function applyLiveFields(card, delegation) {
    card.dataset.status = delegation.status;
    var stateEl = card.querySelector(".state");
    if (stateEl !== null) stateEl.textContent = statusLabel(delegation.status);
    var badge = card.querySelector(".badge");
    if (badge !== null) {
      badge.textContent = delegation.live ? t("badgeLive") : t("badgeReplay");
      badge.dataset.live = delegation.live ? "yes" : "no";
      badge.title = delegation.live ? "agent 运行时实时状态" : "来自会话记录，非实时";
    }
    var elapsedEl = card.querySelector(".elapsed");
    if (elapsedEl !== null) {
      elapsedEl.dataset.started = delegation.startedAt === null ? "" : String(delegation.startedAt);
      elapsedEl.dataset.finished = delegation.finished ? "1" : "0";
      elapsedEl.dataset.elapsed = delegation.elapsedMs === null ? "" : String(delegation.elapsedMs);
      // 运行中用「现在 - 开始时间」现算，别用快照里会过期的 elapsedMs，否则看着像往回跳。
      var liveMs =
        delegation.finished || delegation.startedAt === null
          ? delegation.elapsedMs
          : Date.now() - delegation.startedAt;
      elapsedEl.textContent = fmtDuration(liveMs);
    }
  }

  function progressFor(delegation) {
    var progress = node("div", "card-progress");
    // 模型放最前面：这条委派是谁在跑（模型没变过的话只有一个；变过会带 modelChangedFrom）
    if (delegation.model) {
      var modelText = delegation.model + (delegation.thinking ? " · " + delegation.thinking : "");
      var modelEl = node("span", "model", modelText);
      modelEl.title = t("dModel");
      progress.appendChild(modelEl);
    }
    if (delegation.turns !== null) progress.appendChild(node("span", "", t("kTurns", { n: delegation.turns })));
    if (delegation.toolCalls !== null) progress.appendChild(node("span", "", t("kTools", { n: delegation.toolCalls })));
    if (delegation.lastTool) progress.appendChild(node("span", "", t("kLastTool", { tool: delegation.lastTool })));
    // 实时委派的进度不是「上报」，别给它加检查点年龄；只有记录回放才需要。
    if (delegation.status === "running" && !delegation.live) {
      var age = delegation.checkpointAt === null ? null : Date.now() - delegation.checkpointAt;
      if (age === null) progress.appendChild(node("span", "warn", t("checkpointNever")));
      else progress.appendChild(node("span", "", t("checkpointAge", { ago: fmtDuration(age) })));
    }
    return progress;
  }

  /**
   * 原地同步一张已有的卡：状态、用时、进度行、展开/收起。
   * 已经展开且详情没变化的卡**不重绘 body** —— 那样才不会把用户正在读的简报滚回顶部。
   */
  function syncCard(card, group, delegation) {
    applyLiveFields(card, delegation);

    var nextProgress = progressFor(delegation);
    var currentProgress = card.querySelector(".card-progress");
    if (currentProgress !== null) {
      if (nextProgress.childNodes.length > 0) card.replaceChild(nextProgress, currentProgress);
      else card.removeChild(currentProgress);
    } else if (nextProgress.childNodes.length > 0) {
      var bodyEl = card.querySelector(".card-body");
      if (bodyEl !== null) card.insertBefore(nextProgress, bodyEl);
    }

    var id = card.dataset.id;
    var body = card.querySelector(".card-body");
    if (body === null) return;
    var expanded = state.expanded.has(id);
    body.hidden = !expanded;
    if (!expanded) {
      if (state.steps.get(id) === "loading") state.steps.delete(id);
      return;
    }
    var cached = state.details.get(id);
    var loaded = cached !== undefined && cached !== "loading";
    if (delegation.live && delegation.status === "running") {
      var lastAt = state.detailAt.get(id) || 0;
      if (Date.now() - lastAt > 2000) loadDetail(group.sessionId, delegation.key, id);
    }
    if (body.dataset.loaded !== (loaded ? "1" : "0")) paintBody(body, group.sessionId, delegation, id);
    syncSteps(card, group.sessionId, delegation, id);
  }

  /**
   * 只更新 steps 那一块，不碰简报的 <pre> —— 否则读简报时又被刷回顶部。
   */
  function syncSteps(card, sessionId, delegation, id) {
    var block = card.querySelector(".card-steps");
    if (block === null) return;
    if (!delegation.live) {
      block.textContent = "";
      return;
    }
    var entry = state.steps.get(id);
    var stale = entry !== undefined && entry !== "loading" && delegation.status === "running" && Date.now() - entry.at > 2000;
    if (entry === undefined || stale) {
      loadSteps(sessionId, delegation.delegationId, id);
      entry = state.steps.get(id);
    }
    if (entry === "loading" || entry === undefined) {
      // 已经有列表就别拆掉换「读取中」：那样会顺带丢掉滚动位置，看着像被刷新回顶部。
      if (block.dataset.hasList === "1") return;
      if (block.dataset.rev !== "loading") {
        block.textContent = "";
        block.appendChild(node("div", "steps-hint", t("loading")));
        block.dataset.rev = "loading";
      }
      return;
    }
    if (block.dataset.rev === String(entry.at)) return;
    // 正在读旧步骤时别把它拽回顶部：记住滚动位置，重绘后还原（贴顶就继续贴顶，跟最新）
    var previousList = block.querySelector("ol");
    var previousTop = previousList === null ? 0 : previousList.scrollTop;
    block.textContent = "";
    block.dataset.rev = String(entry.at);

    // 有子 agent 自己的步骤行就渲染它（能看读取了什么、搜了什么、改了哪个文件），
    // 只有实时通道的「工具名」时才退回那个简版列表。
    var detailCache = state.details.get(id);
    var rows = detailCache !== undefined && detailCache !== "loading" && Array.isArray(detailCache.rows) ? detailCache.rows : [];
    if (rows.length > 0) {
      renderStepRows(block, rows, previousTop);
      return;
    }
    if (!entry.available) {
      block.appendChild(node("div", "steps-hint", t("note_noLiveRuntime")));
      block.dataset.hasList = "0";
      return;
    }
    if (entry.steps.length === 0) {
      block.appendChild(node("div", "steps-hint", t("stepsEmpty")));
      block.dataset.hasList = "0";
      return;
    }
    var list = node("ol", "");
    for (var i = entry.steps.length - 1; i >= 0; i -= 1) {
      var step = entry.steps[i];
      var li = node("li", "");
      li.dataset.phase = step.phase;
      if (step.status && step.status !== "completed") li.dataset.status = step.status;
      li.appendChild(node("span", "step-time", fmtClock(step.at)));
      li.appendChild(node("span", "step-tool", step.toolName));
      li.appendChild(
        node(
          "span",
          "step-meta",
          step.phase === "start" ? t("stepStart") : step.durationMs !== null ? fmtDuration(step.durationMs) : t("stepEnd"),
        ),
      );
      list.appendChild(li);
    }
    block.appendChild(list);
    block.appendChild(node("div", "steps-hint", t("stepsHint", { n: entry.steps.length })));
    block.dataset.hasList = "1";
    if (previousTop > 0) list.scrollTop = previousTop;
  }

  /** 真正的步骤行：时间 · 动词 · 内容 · 右侧小标签。 */
  function renderStepRows(block, rows, previousTop) {
    var list = node("ol", "");
    for (var i = rows.length - 1; i >= 0; i -= 1) {
      var row = rows[i];
      var li = node("li", "");
      li.dataset.kind = row.kind || "tool";
      if (row.status && row.status !== "success" && row.status !== "completed") li.dataset.status = row.status;
      li.appendChild(node("span", "step-time", fmtClock(row.at)));
      var main = node("span", "step-main");
      if (row.verb) main.appendChild(node("span", "step-verb", row.verb));
      main.appendChild(node("span", "step-label", row.label || ""));
      li.appendChild(main);
      var metaText = row.meta || (row.durationMs !== null && row.durationMs !== undefined ? fmtDuration(row.durationMs) : "");
      li.appendChild(node("span", "step-meta", metaText));
      list.appendChild(li);
    }
    block.appendChild(list);
    block.appendChild(node("div", "steps-hint", t("stepsHint", { n: rows.length })));
    block.dataset.hasList = "1";
    if (previousTop > 0) list.scrollTop = previousTop;
  }

  function loadSteps(sessionId, delegationId, id) {
    if (delegationId === "") return;
    var current = state.steps.get(id);
    if (current === "loading") return;
    state.steps.set(id, "loading");
    invoke("board.steps", { sessionId: sessionId, delegationId: delegationId, stepLimit: 50 })
      .then(function (result) {
        state.steps.set(id, { steps: (result && result.steps) || [], available: !!(result && result.available), at: Date.now() });
        repaint();
      })
      .catch(function () {
        state.steps.set(id, { steps: [], available: false, at: Date.now() });
        repaint();
      });
  }

  function paintBody(body, sessionId, delegation, id) {
    body.textContent = "";
    if (delegation.error) {
      body.appendChild(node("h4", "", t("error")));
      var err = node("div", "error", (delegation.error.code ? delegation.error.code + ": " : "") + (delegation.error.message || ""));
      body.appendChild(err);
    }

    var cached = state.details.get(id);
    var loaded = cached !== undefined && cached !== "loading";
    if (!loaded) {
      body.appendChild(node("div", "empty", t("loading")));
      if (cached === undefined) loadDetail(sessionId, delegation.key, id);
    } else {
      if (cached.brief) {
        body.appendChild(node("h4", "", t("brief")));
        body.appendChild(node("pre", "is-brief", cached.brief));
      }
      if (delegation.live) {
        body.appendChild(node("h4", "", t("steps")));
        body.appendChild(node("div", "card-steps"));
      }
      if (cached.report) {
        body.appendChild(node("h4", "", t("report")));
        body.appendChild(node("pre", "is-report", cached.report));
      }
      var hasRows = Array.isArray(cached.rows) && cached.rows.length > 0;
      if (!cached.brief && !cached.report && !hasRows && !delegation.error) {
        body.appendChild(node("div", "empty", t("dEmpty")));
      }
    }
    body.dataset.loaded = loaded ? "1" : "0";

    var kv = node("dl", "kv");
    function row(label, value) {
      if (value === null || value === undefined || value === "") return;
      kv.appendChild(node("dt", "", label));
      kv.appendChild(node("dd", "", value));
    }
    row(t("dModel"), delegation.model);
    row(t("dThinking"), delegation.thinking);
    row(t("dDuration"), delegation.startedAt === null ? "" : fmtDuration(delegation.elapsedMs));
    row(t("dStarted"), fmtClock(delegation.startedAt));
    row(t("dEnded"), fmtClock(delegation.completedAt));
    row(t("dDelegation"), delegation.delegationId || delegation.callId);
    row(t("dResumed"), delegation.resumedFrom);
    if (kv.childNodes.length > 0) {
      body.appendChild(node("h4", "", t("info")));
      body.appendChild(kv);
    }
  }

  function loadDetail(sessionId, key, id) {
    if (state.details.get(id) === undefined) state.details.set(id, "loading");
    invoke("board.detail", { sessionId: sessionId, key: key })
      .then(function (detail) {
        state.details.set(id, {
          brief: detail && detail.brief ? detail.brief : "",
          report: detail && detail.report ? detail.report : "",
          rows: detail && Array.isArray(detail.rows) ? detail.rows : [],
          stepsTotal: detail && typeof detail.stepsTotal === "number" ? detail.stepsTotal : 0,
        });
        state.detailAt.set(id, Date.now());
        repaint();
      })
      .catch(function (error) {
        if (state.details.get(id) !== "loading") return;
        state.details.set(id, {
          brief: "",
          report: "",
          rows: [],
          stepsTotal: 0,
          error: String(error && error.message ? error.message : error),
        });
        state.detailAt.set(id, Date.now());
        repaint();
      });
  }

  function emptyState(title, sub) {
    var wrap = node("div", "empty", title);
    if (sub) wrap.appendChild(node("div", "sub", sub));
    return wrap;
  }

  /** 当前应该显示的行序列：会话标题行 / 卡片 / 空态。 */
  /** 过滤后的卡片序列（按会话顺序展开），分页就在它上面切。 */
  function visibleCards() {
    var groups = visibleGroups();
    var cards = [];
    for (var i = 0; i < groups.length; i += 1) {
      var visible = groups[i].delegations.filter(matchesFilter);
      for (var j = 0; j < visible.length; j += 1) cards.push({ group: groups[i], delegation: visible[j] });
    }
    return cards;
  }

  /**
   * 当前应该显示的行序列：会话标题行 / 卡片 / 空态。
   * 每页 PAGE_SIZE 张卡；为了不让长会话一次铺几百张卡（也为了刷新别拖慢）。
   */
  function desiredRows() {
    var groups = visibleGroups();
    if (groups.length === 0) {
      return [{ kind: "empty", group: null, title: t("noSession"), sub: t("noSessionSub") }];
    }
    var cards = visibleCards();
    if (cards.length === 0) {
      return [
        {
          kind: "empty",
          group: null,
          title: state.filter === "all" ? t("noDelegations") : t("noMatch"),
          sub: state.filter === "all" ? t("noDelegationsSub") : "",
        },
      ];
    }
    var pageCount = Math.max(1, Math.ceil(cards.length / PAGE_SIZE));
    if (state.page > pageCount - 1) state.page = pageCount - 1;
    if (state.page < 0) state.page = 0;
    var start = state.page * PAGE_SIZE;
    var slice = cards.slice(start, start + PAGE_SIZE);

    var rows = [];
    var allMode = effectiveMode() === "all";
    var lastGroupId = null;
    for (var k = 0; k < slice.length; k += 1) {
      var item = slice[k];
      if (allMode && item.group.sessionId !== lastGroupId) {
        rows.push({ kind: "head", group: item.group });
        lastGroupId = item.group.sessionId;
      }
      rows.push({ kind: "card", group: item.group, delegation: item.delegation });
    }
    return rows;
  }

  function rowKey(row) {
    if (row.kind === "card") return "c:" + row.group.sessionId + "|" + row.delegation.key;
    if (row.kind === "head") return "h:" + row.group.sessionId;
    return "e:" + (row.group ? row.group.sessionId : "page") + "|" + row.title;
  }

  /** 分页条：只有超过一页才显示。 */
  function paintPager() {
    var cards = visibleCards();
    var pageCount = Math.max(1, Math.ceil(cards.length / PAGE_SIZE));
    if (cards.length <= PAGE_SIZE) {
      el.pager.hidden = true;
      return;
    }
    el.pager.hidden = false;
    var page = Math.min(state.page, pageCount - 1);
    el.pageLabel.textContent = t("pagerLabel", { page: page + 1, pages: pageCount, total: cards.length });
    el.pagePrev.disabled = page <= 0;
    el.pageNext.disabled = page >= pageCount - 1;
  }
  function buildRow(row) {
    if (row.kind === "card") return cardFor(row.group, row.delegation);
    if (row.kind === "empty") return emptyState(row.title, row.sub);
    var head = node("div", "group-head");
    head.appendChild(node("span", "title", titleOf(row.group.sessionId)));
    var running = row.group.delegations.filter(function (item) {
      return item.status === "running";
    }).length;
    head.appendChild(node("span", "", String(running) + "/" + String(row.group.delegations.length)));
    return head;
  }

  /**
   * 刷新列表。
   *
   * 结构没变（还是那几张卡、顺序一样）时**绝不重建 DOM**：只原地改状态、用时、进度行。
   * 整块重建会连带清空 `pre` 的 scrollTop —— 那就是「看简报时被刷新回顶部」的原因。
   */
  function paintList() {
    if (state.error) {
      el.list.textContent = "";
      el.list.appendChild(emptyState(t("diag_title"), state.error));
      state.listSignature = "error";
      return;
    }
    if (!state.snapshot) {
      el.list.textContent = "";
      el.list.appendChild(emptyState(t("loading")));
      state.listSignature = "loading";
      return;
    }

    var pageKey = effectiveMode() + "|" + String(subjectSessionId()) + "|" + state.filter;
    if (pageKey !== state.pageKey) {
      state.pageKey = pageKey;
      state.page = 0;
    }
    var rows = desiredRows();
    var signature = rows.map(rowKey).join("\n");

    if (signature === state.listSignature) {
      var byId = new Map();
      for (var n = 0; n < el.list.children.length; n += 1) {
        var child = el.list.children[n];
        if (child.classList && child.classList.contains("card")) byId.set(child.dataset.id, child);
      }
      for (var r0 = 0; r0 < rows.length; r0 += 1) {
        if (rows[r0].kind !== "card") continue;
        var card = byId.get(rows[r0].group.sessionId + "|" + rows[r0].delegation.key);
        if (card !== undefined) syncCard(card, rows[r0].group, rows[r0].delegation);
      }
      return;
    }

    // 结构变了才重建：简报/报告的滚动位置记在 state.preScroll 里，重建后还原。
    // 这个表跨重建保留，所以「切筛选再切回来」也能回到原来的阅读位置。
    var oldCards = el.list.querySelectorAll(".card");
    for (var o = 0; o < oldCards.length; o += 1) {
      var oldPre = oldCards[o].querySelector(".card-body pre");
      if (oldPre !== null) state.preScroll.set(oldCards[o].dataset.id, oldPre.scrollTop);
    }
    var listScroll = el.list.scrollTop;

    el.list.textContent = "";
    for (var r = 0; r < rows.length; r += 1) el.list.appendChild(buildRow(rows[r]));

    for (var k = 0; k < el.list.children.length; k += 1) {
      var fresh = el.list.children[k];
      if (!fresh.classList || !fresh.classList.contains("card")) continue;
      var saved = state.preScroll.get(fresh.dataset.id);
      var freshPre = fresh.querySelector(".card-body pre");
      if (saved !== undefined && freshPre !== null) freshPre.scrollTop = saved;
    }
    state.listSignature = signature;
    el.list.scrollTop = listScroll;
  }

  function paintFooter() {
    var snapshot = state.snapshot;
    el.footSource.textContent = t("source");
    if (!snapshot) {
      el.footUpdated.textContent = "";
      return;
    }
    var parts = [];
    if (snapshot.pluginVersion) parts.push(t("version", { version: snapshot.pluginVersion }));
    var update = snapshot.update || null;
    if (update && update.appliedTo) parts.push(t("updateApplied", { version: update.appliedTo }));
    else if (update && update.available && update.latest) parts.push(t("updateAvailable", { latest: update.latest }));
    else if (update && update.error) parts.push(t("updateFailed"));
    parts.push(fmtClock(snapshot.generatedAt));
    var notes = snapshot.notes || [];
    for (var i = 0; i < notes.length; i += 1) {
      var note = notes[i];
      var text = t("note_" + note.code, note.params || {});
      if (text && text.indexOf("note_") !== 0) parts.push(text);
    }
    el.footUpdated.textContent = parts.join(" · ");
  }

  function paintPicker() {
    var snapshot = state.snapshot;
    el.pickerList.textContent = "";
    if (!snapshot) return;

    var rows = [];
    rows.push({
      mode: "all",
      label: t("allSessions"),
      meta: t("allSessionsMeta", {
        groups: snapshot.groups.length,
        running: snapshot.totals && typeof snapshot.totals.running === "number" ? snapshot.totals.running : 0,
      }),
      count: snapshot.totals ? snapshot.totals.running : 0,
    });

    var query = state.search.trim().toLowerCase();
    var sessions = snapshot.sessions.slice();
    if (query !== "") {
      sessions = sessions.filter(function (session) {
        var title = (session.title || session.sessionId).toLowerCase();
        var project = String(session.projectPath || "").toLowerCase();
        return title.indexOf(query) !== -1 || project.indexOf(query) !== -1;
      });
    }
    for (var i = 0; i < sessions.length && rows.length < 200; i += 1) {
      var session = sessions[i];
      rows.push({
        mode: "pinned",
        sessionId: session.sessionId,
        label: session.title || String(session.sessionId).slice(0, 8),
        meta: session.updatedAt ? t("updatedAt", { time: fmtClock(session.updatedAt) }) : "",
        count: session.running,
      });
    }

    for (var r = 0; r < rows.length; r += 1) {
      var row = rows[r];
      var li = document.createElement("li");
      var button = node("button", "picker-row");
      button.type = "button";
      var selected =
        (row.mode === "all" && state.mode === "all") ||
        (row.mode === "pinned" && state.mode === "pinned" && state.pinnedSessionId === row.sessionId);
      button.setAttribute("aria-selected", selected ? "true" : "false");
      button.appendChild(node("span", "title", row.label));
      if (row.meta) button.appendChild(node("span", "meta", row.meta));
      var count = node("span", "count", row.count === null || row.count === undefined ? "…" : String(row.count));
      count.dataset.running = typeof row.count === "number" && row.count > 0 ? "yes" : "no";
      button.appendChild(count);
      button.addEventListener("click", function (target) {
        return function () {
          if (target.mode === "all") {
            state.mode = "all";
          } else {
            state.mode = "pinned";
            state.pinnedSessionId = target.sessionId;
          }
          closePicker();
          repaint();
          void poll();
        };
      }(row));
      li.appendChild(button);
      el.pickerList.appendChild(li);
    }

    if (state.mode !== "follow") {
      var li2 = document.createElement("li");
      var followBtn = node("button", "picker-row");
      followBtn.type = "button";
      followBtn.appendChild(node("span", "title", t("follow")));
      followBtn.appendChild(node("span", "meta", t("following")));
      followBtn.addEventListener("click", function () {
        state.mode = "follow";
        closePicker();
        repaint();
        void poll();
      });
      li2.appendChild(followBtn);
      el.pickerList.appendChild(li2);
    }
  }

  function repaint() {
    renderHeader();
    paintList();
    paintPager();
    paintFooter();
    if (!el.picker.hidden) paintPicker();
  }

  function openPicker() {
    el.picker.hidden = false;
    el.sessionBtn.setAttribute("aria-expanded", "true");
    paintPicker();
    el.pickerSearch.focus();
  }

  function closePicker() {
    el.picker.hidden = true;
    el.sessionBtn.setAttribute("aria-expanded", "false");
  }

  // ------------------------------------------------------------------ polling
  function poll() {
    var subject = subjectSessionId();
    return invoke("board.snapshot", subject ? { sessionId: subject } : {})
      .then(function (snapshot) {
        state.error = null;
        state.snapshot = snapshot;
        var interval = snapshot && snapshot.settings && snapshot.settings.refreshMs ? snapshot.settings.refreshMs : 1500;
        schedule(interval);
        repaint();
      })
      .catch(function (error) {
        state.error = String(error && error.message ? error.message : error);
        schedule(3000);
        repaint();
      });
  }

  function schedule(interval) {
    if (state.poll !== null) clearInterval(state.poll);
    state.poll = setInterval(function () {
      if (document.visibilityState === "hidden") return;
      void poll();
    }, Math.min(Math.max(interval, 600), 10000));
  }

  // 运行中的计时器每秒走一格，不依赖快照刷新。
  setInterval(function () {
    var nodes = el.list.querySelectorAll(".elapsed[data-started]");
    for (var i = 0; i < nodes.length; i += 1) {
      var started = Number(nodes[i].dataset.started);
      if (!started) continue;
      var finished = nodes[i].dataset.finished === "1";
      var ms = finished ? Number(nodes[i].dataset.elapsed) : Date.now() - started;
      nodes[i].textContent = fmtDuration(ms);
    }
  }, 1000);

  // -------------------------------------------------------------------- wiring
  el.sessionBtn.addEventListener("click", function () {
    if (el.picker.hidden) openPicker();
    else closePicker();
  });
  el.pickerSearch.addEventListener("input", function () {
    state.search = el.pickerSearch.value;
    paintPicker();
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !el.picker.hidden) closePicker();
  });
  el.chips.addEventListener("click", function (event) {
    var button = event.target && event.target.closest ? event.target.closest("[data-filter]") : null;
    if (!button) return;
    state.filter = button.dataset.filter;
    repaint();
  });
  el.list.addEventListener("click", function (event) {
    var head = event.target && event.target.closest ? event.target.closest(".card-head") : null;
    if (!head) return;
    var card = head.closest(".card");
    if (!card) return;
    var id = card.dataset.id;
    if (state.expanded.has(id)) state.expanded.delete(id);
    else state.expanded.add(id);
    repaint();
  });
  el.pagePrev.addEventListener("click", function () {
    if (state.page <= 0) return;
    state.page -= 1;
    el.list.scrollTop = 0;
    repaint();
  });
  el.pageNext.addEventListener("click", function () {
    state.page += 1;
    el.list.scrollTop = 0;
    repaint();
  });
  el.footRefresh.addEventListener("click", function () {
    void poll();
  });

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "hidden") void poll();
  });

  function applyAppearance(appearance) {
    var base = appearance && appearance.base;
    document.documentElement.dataset.base =
      base === "light" || base === "dark"
        ? base
        : window.matchMedia("(prefers-color-scheme: light)").matches
          ? "light"
          : "dark";
    if (appearance && typeof appearance.locale === "string" && appearance.locale) {
      var next = /^zh/i.test(appearance.locale) ? "zh-CN" : "en";
      if (next !== LOCALE) {
        LOCALE = next;
        document.documentElement.lang = LOCALE;
        repaint();
      }
    }
  }

  if (bridge && typeof bridge.on === "function") {
    bridge.on("appearance:changed", applyAppearance);
    bridge.on("view:open", function (payload) {
      var next = payload && typeof payload.path === "string" ? payload.path : payload && typeof payload.location === "string" ? payload.location : "";
      if (next) {
        state.mode = "pinned";
        state.pinnedSessionId = next;
        repaint();
        void poll();
      }
    });
    // 用户切会话：跟随模式下立刻换主题会话。
    bridge.on("session:activated", function (payload) {
      var sessionId = payload && typeof payload.sessionId === "string" ? payload.sessionId : "";
      if (sessionId === "") return;
      state.activeSessionId = sessionId;
      if (state.mode === "follow") {
        repaint();
        void poll();
      }
    });
    // 一个回合结束 = 这次委派大概率刚结算，立刻取一轮。
    bridge.on("session:turnEnded", function (payload) {
      var sessionId = payload && typeof payload.sessionId === "string" ? payload.sessionId : "";
      if (sessionId === "") return;
      if (state.mode === "follow" && state.activeSessionId !== null && sessionId !== state.activeSessionId) return;
      void poll();
    });
  }

  // 初始主题会话：URL 里带进来的 subject 优先，否则问宿主当前在看哪个会话。
  function readLocation() {
    try {
      var raw = new URLSearchParams(window.location.search).get("piViewOpen");
      if (raw === null) return "";
      var value = raw.trim();
      if (value.startsWith("{")) {
        try {
          var parsed = JSON.parse(value);
          if (parsed && typeof parsed.sessionId === "string") return parsed.sessionId.trim();
          if (parsed && typeof parsed.location === "string") return parsed.location.trim();
          if (typeof parsed === "string") return parsed.trim();
        } catch (error) {
          return value;
        }
      }
      return value.startsWith('"') ? value.replace(/^"|"$/g, "") : value;
    } catch (error) {
      return "";
    }
  }

  invoke("app.getAppearance")
    .then(applyAppearance)
    .catch(function () {
      applyAppearance(null);
    });

  var initial = readLocation();
  if (initial) {
    state.mode = "pinned";
    state.pinnedSessionId = initial;
    void poll();
  } else {
    invoke("session.getActive")
      .then(function (active) {
        if (active && typeof active.sessionId === "string" && active.sessionId !== "") {
          state.activeSessionId = active.sessionId;
        }
        return poll();
      })
      .catch(function () {
        return poll();
      });
  }
})();