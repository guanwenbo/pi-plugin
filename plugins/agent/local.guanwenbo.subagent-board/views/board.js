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
      note_sessionListFromFiles: "宿主会话列表不可用，按记录文件兜底",
      note_transcriptsUnavailable: "读不到会话记录目录",
      diag_title: "看板出错了",
      diag_bridge: "pluginBridge 不可用：请在 PI-Desktop 里打开这个视图",
      second: "秒",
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
      note_scanTruncated: "Only the newest {max} sessions are scanned",
      note_sessionListFromFiles: "Host session list unavailable; falling back to transcript files",
      note_transcriptsUnavailable: "Cannot read the session transcript directory",
      diag_title: "The board failed",
      diag_bridge: "pluginBridge is unavailable — open this view inside PI-Desktop",
      second: "s",
      minute: "m",
      hour: "h",
      day: "d",
    },
  };

  var LOCALE = /^zh/i.test(String(navigator.language || "")) ? "zh-CN" : "en";
  document.documentElement.lang = LOCALE;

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
  };

  var state = {
    /** follow：跟着用户正在看的会话；pinned：看用户点开的会话；all：全部会话 */
    mode: "follow",
    activeSessionId: null,
    pinnedSessionId: null,
    filter: "all",
    snapshot: null,
    /** `${sessionId}|${key}` -> {brief, report, error} | "loading" */
    details: new Map(),
    expanded: new Set(),
    search: "",
    poll: null,
    lastPaintKey: "",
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
    card.dataset.status = delegation.status;
    card.dataset.id = id;

    var head = node("button", "card-head");
    head.type = "button";
    head.setAttribute("aria-expanded", state.expanded.has(id) ? "true" : "false");
    head.appendChild(node("span", "status-dot"));

    var title = node("div", "card-title");
    var nameRow = node("div", "name");
    nameRow.appendChild(node("span", "agent", delegation.agent));
    nameRow.appendChild(node("span", "state", statusLabel(delegation.status)));
    var elapsed = node("span", "elapsed");
    elapsed.dataset.started = delegation.startedAt === null ? "" : String(delegation.startedAt);
    elapsed.dataset.finished = delegation.finished ? "1" : "0";
    elapsed.dataset.elapsed = delegation.elapsedMs === null ? "" : String(delegation.elapsedMs);
    // 运行中就用「现在 - 开始时间」自己算，别用快照里那个会过期的 elapsedMs，
    // 否则每次刷新都会看到计时器往回跳一下。
    var liveMs =
      delegation.finished || delegation.startedAt === null
        ? delegation.elapsedMs
        : Date.now() - delegation.startedAt;
    elapsed.textContent = fmtDuration(liveMs);
    nameRow.appendChild(elapsed);
    title.appendChild(nameRow);
    if (delegation.label) title.appendChild(node("div", "desc", delegation.label));
    head.appendChild(title);
    card.appendChild(head);

    var progress = node("div", "card-progress");
    if (delegation.turns !== null) progress.appendChild(node("span", "", t("kTurns", { n: delegation.turns })));
    if (delegation.toolCalls !== null) progress.appendChild(node("span", "", t("kTools", { n: delegation.toolCalls })));
    if (delegation.lastTool) progress.appendChild(node("span", "", t("kLastTool", { tool: delegation.lastTool })));
    if (delegation.status === "running") {
      var age = delegation.checkpointAt === null ? null : Date.now() - delegation.checkpointAt;
      if (age === null) progress.appendChild(node("span", "warn", t("checkpointNever")));
      else progress.appendChild(node("span", "", t("checkpointAge", { ago: fmtDuration(age) })));
    }
    if (progress.childNodes.length > 0) card.appendChild(progress);

    var body = node("div", "card-body");
    body.hidden = !state.expanded.has(id);
    if (state.expanded.has(id)) paintBody(body, group, delegation, id);
    card.appendChild(body);
    return card;
  }

  function paintBody(body, group, delegation, id) {
    body.textContent = "";
    if (delegation.error) {
      body.appendChild(node("h4", "", t("error")));
      var err = node("div", "error", (delegation.error.code ? delegation.error.code + ": " : "") + (delegation.error.message || ""));
      body.appendChild(err);
    }

    var cached = state.details.get(id);
    if (cached === undefined || cached === "loading") {
      body.appendChild(node("div", "empty", cached === "loading" ? t("loading") : t("loading")));
      if (cached === undefined) loadDetail(group.sessionId, delegation.key, id);
    } else {
      if (cached.brief) {
        body.appendChild(node("h4", "", t("brief")));
        body.appendChild(node("pre", "", cached.brief));
      }
      if (cached.report) {
        body.appendChild(node("h4", "", t("report")));
        body.appendChild(node("pre", "", cached.report));
      }
      if (!cached.brief && !cached.report && !delegation.error) {
        body.appendChild(node("div", "empty", t("dEmpty")));
      }
    }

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
    state.details.set(id, "loading");
    invoke("board.detail", { sessionId: sessionId, key: key })
      .then(function (detail) {
        state.details.set(id, { brief: detail && detail.brief ? detail.brief : "", report: detail && detail.report ? detail.report : "" });
        repaint();
      })
      .catch(function (error) {
        state.details.set(id, { brief: "", report: "", error: String(error && error.message ? error.message : error) });
        repaint();
      });
  }

  function emptyState(title, sub) {
    var wrap = node("div", "empty", title);
    if (sub) wrap.appendChild(node("div", "sub", sub));
    return wrap;
  }

  function paintList() {
    var scrollTop = el.list.scrollTop;
    el.list.textContent = "";

    if (state.error) {
      el.list.appendChild(emptyState(t("diag_title"), state.error));
      return;
    }
    if (!state.snapshot) {
      el.list.appendChild(emptyState(t("loading")));
      return;
    }

    var groups = visibleGroups();
    if (groups.length === 0) {
      el.list.appendChild(emptyState(t("noSession"), t("noSessionSub")));
      return;
    }

    var painted = 0;
    for (var i = 0; i < groups.length; i += 1) {
      var group = groups[i];
      var visible = group.delegations.filter(matchesFilter);
      if (visible.length === 0 && state.filter !== "all") continue;

      if (effectiveMode() === "all") {
        var hd = node("div", "group-head");
        hd.appendChild(node("span", "title", titleOf(group.sessionId)));
        var running = group.delegations.filter(function (d) { return d.status === "running"; }).length;
        hd.appendChild(node("span", "", String(running) + "/" + String(group.delegations.length)));
        el.list.appendChild(hd);
      }

      if (visible.length === 0) {
        el.list.appendChild(emptyState(t("noDelegations"), t("noDelegationsSub")));
        continue;
      }
      for (var j = 0; j < visible.length; j += 1) {
        el.list.appendChild(cardFor(group, visible[j]));
        painted += 1;
      }
    }

    if (painted === 0) {
      el.list.appendChild(emptyState(state.filter === "all" ? t("noDelegations") : t("noMatch"), state.filter === "all" ? t("noDelegationsSub") : ""));
    }
    el.list.scrollTop = scrollTop;
  }

  function paintFooter() {
    var snapshot = state.snapshot;
    el.footSource.textContent = t("source");
    if (!snapshot) {
      el.footUpdated.textContent = "";
      return;
    }
    var parts = [fmtClock(snapshot.generatedAt)];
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