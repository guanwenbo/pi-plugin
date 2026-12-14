/* 会话指挥中心 PWA — 零依赖，SSE 实时刷新 */
"use strict";

const $ = sel => document.querySelector(sel);
const listEl = $("#sessions"), listEmpty = $("#list-empty");
const listView = $("#list-view"), detailView = $("#detail-view"), pairView = $("#pair-view");
const messagesEl = $("#messages"), metaEl = $("#detail-meta");
const titleEl = $("#title"), backBtn = $("#back"), connEl = $("#conn");
const composer = $("#composer"), promptEl = $("#prompt");
const attachBtn = $("#attach"), fileInput = $("#file-input"), chipsEl = $("#attach-chips");
const sendBtn = $("#send"), abortBtn = $("#abort"), earlierBtn = $("#load-earlier");
const toastEl = $("#toast"), plansEl = $("#plans"), toolsEl = $("#tools"), bellBtn = $("#bell");
const shotBtn = $("#shot"), shotOverlay = $("#shot-overlay"), shotImg = $("#shot-img");
const shotError = $("#shot-error"), shotRefresh = $("#shot-refresh"), shotClose = $("#shot-close");
const pairCode = $("#pair-code"), pairLabel = $("#pair-label"), pairSubmit = $("#pair-submit"), pairError = $("#pair-error");
const modelBtn = $("#model-btn"), modelOverlay = $("#model-overlay"), modelList = $("#model-list"), modelError = $("#model-error"), modelClose = $("#model-close");
const modelThinking = $("#model-thinking");
const newSessionBtn = $("#new-session"), projectSelect = $("#project-select");
const newProjectBtn = $("#new-project"), newProjectBox = $("#new-project-box");
const projectPathInput = $("#project-path"), projectSaveBtn = $("#project-save"), projectCancelBtn = $("#project-cancel");
const projectError = $("#project-error");
const restoreHiddenBtn = $("#restore-hidden"), hideSessionBtn = $("#hide-session");
const turnStateEl = $("#turn-state"), queueChipsEl = $("#queue-chips");
const detailToggle = $("#detail-toggle"), detailPanel = $("#detail-panel"), detailCaret = $("#detail-caret");
const sessionIdEl = $("#session-id"), copyIdBtn = $("#copy-id");
const newProjectTopBtn = $("#new-project-top");
const pairBar = $("#pair-bar"), pairText = $("#pair-text"), pairRenew = $("#pair-renew");
const bootStatus = $("#boot-status");

// ---------- 状态 ----------
let csrfToken = "";
let authKind = "device";
let toolApprovalsEnabled = false;
let currentId = null;
let currentSession = null;
let detailTimer = null;
let earliest = null;
let stickToBottom = true;
let plansKey = "";
let toolsKey = "";
let sessions = [];
let hiddenCount = 0;
let sessionRunning = false;
let turnStartedAt = 0;
// 宿主一回合一会话，所以排队由客户端自己做（对齐桌面端 renderer-owned queue）
const promptQueues = new Map();
let draining = false;
let pendingAttachments = [];

// 旧链接兼容：?token= 仍然接受（过渡期），保留在 localStorage 兜底
const url = new URL(location.href);
const qToken = url.searchParams.get("token");
if (qToken) {
  localStorage.setItem("sc-token", qToken);
  url.searchParams.delete("token");
  history.replaceState(null, "", url.pathname + url.search);
}
const legacyToken = localStorage.getItem("sc-token") ?? "";

function toast(text, ms = 2600) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toastEl.hidden = true; }, ms);
}

/** 统一请求：cookie 自动携带；旧 token 作为 query 兜底；mutation 带 CSRF。 */
async function api(path, options = {}) {
  const isMutation = (options.method ?? "GET") !== "GET";
  const headers = { "Content-Type": "application/json", ...(options.headers ?? {}) };
  if (isMutation && csrfToken) headers["X-CSRF-Token"] = csrfToken;
  let target = path;
  if (legacyToken && !getCookie("sc_session")) {
    target += `${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(legacyToken)}`;
  }
  const res = await fetch(target, { ...options, headers, credentials: "same-origin" });
  if (res.status === 401) { showPairing(); throw new Error("unauthorized"); }
  if (res.status === 403) {
    const body = await res.json().catch(() => ({}));
    if (/CSRF/i.test(String(body.error ?? ""))) {
      await loadSessionInfo();
      throw new Error("会话凭据已刷新，请重试");
    }
    throw new Error(body.message ?? body.error ?? "禁止访问");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
  return body;
}

function getCookie(name) {
  const hit = document.cookie.split(";").map(s => s.trim()).find(s => s.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : "";
}

// ---------- 配对 ----------
function showPairing() {
  pairView.hidden = false;
  listView.hidden = true;
  detailView.hidden = true;
  backBtn.hidden = true;
  titleEl.textContent = "配对本机";
  clearInterval(detailTimer);
  detailTimer = null;
}

async function submitPair() {
  const code = pairCode.value.trim();
  if (!/^\d{6}$/.test(code)) {
    pairError.textContent = "请输入 6 位数字配对码";
    pairError.hidden = false;
    return;
  }
  pairSubmit.disabled = true;
  pairError.hidden = true;
  try {
    const res = await fetch("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ code, label: pairLabel.value.trim() || undefined }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.message ?? "配对失败");
    localStorage.removeItem("sc-token");
    pairView.hidden = true;
    toast(`配对成功：${body.label ?? "本机"}`);
    await boot();
  } catch (error) {
    pairError.textContent = String(error.message);
    pairError.hidden = false;
  } finally {
    pairSubmit.disabled = false;
  }
}

pairSubmit.addEventListener("click", submitPair);
pairCode.addEventListener("keydown", event => { if (event.key === "Enter") submitPair(); });

// ---------- 状态归一化 ----------
function statusOf(raw) {
  if (!raw) return { key: "idle", label: "空闲" };
  if (typeof raw === "string") return mapStatus(raw);
  const s = raw;
  if (s.isRunning === true || s.busy === true || s.running === true || s.active === true) return { key: "running", label: "运行中" };
  const phase = s.phase ?? s.state ?? s.status;
  if (typeof phase === "string") return mapStatus(phase);
  return { key: "idle", label: "空闲" };
}
function mapStatus(value) {
  const v = String(value).toLowerCase();
  if (["running", "busy", "working", "in_progress", "streaming", "active"].includes(v)) return { key: "running", label: "运行中" };
  if (["waiting", "waiting_input", "pending", "awaiting", "paused", "plan"].includes(v)) return { key: "waiting", label: "等待输入" };
  if (["error", "failed", "aborted", "cancelled"].includes(v)) return { key: "error", label: "已中断/失败" };
  if (["done", "completed", "complete", "idle", "ready"].includes(v)) return { key: "done", label: "已完成" };
  return { key: "idle", label: value };
}

function timeAgo(ts) {
  if (!ts) return "";
  const t = typeof ts === "number" ? ts : Date.parse(ts);
  if (!Number.isFinite(t)) return "";
  const diff = Date.now() - t;
  if (diff < 60000) return "刚刚";
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return `${Math.floor(diff / 86400000)} 天前`;
}

function esc(text) {
  return String(text).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === "string") return part;
      if (part?.type === "text") return part.text ?? "";
      if (part?.text) return part.text;
      return "";
    }).filter(Boolean).join("\n");
  }
  if (content && typeof content === "object") return content.text ?? JSON.stringify(content);
  return "";
}

// ---------- 列表（按项目分组，对齐桌面端） ----------
const COLLAPSE_KEY = "sc-collapsed-projects";

function collapsedProjects() {
  try { return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? "[]")); }
  catch { return new Set(); }
}

function saveCollapsedProjects(set) {
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...set])); } catch { /* 隐私模式下忽略 */ }
}

function projectLabel(path) {
  if (!path) return "未归属项目";
  return path.split("/").filter(Boolean).pop() ?? path;
}

function latestAt(items) {
  return items.reduce((max, s) => Math.max(max, Date.parse(s.updatedAt ?? 0) || 0), 0);
}

function cardHtml(s) {
  const st = statusOf(s.status);
  const planBadge = (s.plans ?? []).length ? '<span class="badge waiting">待批准</span>' : "";
  return `<div class="card-wrap" data-id="${esc(s.id)}">
      <button class="card-action" type="button" data-action="hide">隐藏</button>
      <button class="card" data-id="${esc(s.id)}">
        <div class="card-top"><span class="card-title">${esc(s.title)}</span>${planBadge}<span class="badge ${st.key}">${esc(st.label)}</span></div>
        <div class="card-sub">${esc(timeAgo(s.updatedAt))}</div>
      </button>
    </div>`;
}

let lastListHtml = "";

function renderList() {
  listEmpty.hidden = sessions.length > 0;
  const groups = new Map();
  for (const s of sessions) {
    const key = s.projectPath ?? "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const collapsed = collapsedProjects();
  // 组按最近活跃排序；组内按更新时间倒序
  const ordered = [...groups.entries()].sort((a, b) => latestAt(b[1]) - latestAt(a[1]));
  const html = ordered.map(([path, items]) => {
    const isCollapsed = collapsed.has(path);
    const sorted = [...items].sort((x, y) => (Date.parse(y.updatedAt ?? 0) || 0) - (Date.parse(x.updatedAt ?? 0) || 0));
    return `<section class="group">
      <button class="group-head" data-path="${esc(path)}">
        <span class="group-caret">${isCollapsed ? "▸" : "▾"}</span>
        <span class="group-name">📁 ${esc(projectLabel(path))}</span>
        <span class="group-count">${items.length}</span>
      </button>
      <div class="group-body"${isCollapsed ? " hidden" : ""}>${sorted.map(cardHtml).join("")}</div>
    </section>`;
  }).join("");
  // 3 秒一次的 SSE tick 会反复渲染；内容没变就别动 DOM，
  // 否则手指按下与抬起之间节点被替换，那一下点击会丢
  if (html === lastListHtml) return;
  lastListHtml = html;
  listEl.innerHTML = html;
}

async function refreshList() {
  try {
    const state = await api("/api/state");
    sessions = state.sessions ?? [];
    hiddenCount = Number(state.hiddenCount ?? 0);
    listEmpty.textContent = "暂无会话";
    restoreHiddenBtn.hidden = hiddenCount === 0;
    restoreHiddenBtn.textContent = `恢复已隐藏的 ${hiddenCount} 个会话`;
    renderList();
  } catch (error) {
    if (String(error.message) !== "unauthorized") toast(`刷新失败：${error.message}`);
  }
}

// ---------- 详情 ----------
function renderMessages(messages) {
  const html = messages.map(m => {
    const role = m.role ?? "unknown";
    const text = textOf(m.content);
    if (role === "tool" || m.toolName) {
      const name = m.toolName ?? "tool";
      const preview = text.slice(0, 120).replace(/\s+/g, " ");
      return `<details class="msg tool"><summary>🔧 ${esc(name)} <span class="preview">${esc(preview)}</span></summary><pre>${esc(text)}</pre></details>`;
    }
    if (role === "user") return `<div class="msg user"><pre>${esc(text)}</pre></div>`;
    if (role === "assistant") return `<div class="msg assistant"><pre>${esc(text)}</pre></div>`;
    return `<div class="msg other"><pre>${esc(text)}</pre></div>`;
  }).join("");
  messagesEl.innerHTML = html;
  if (stickToBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
}

async function refreshDetail() {
  if (!currentId) return;
  try {
    const result = await api(`/api/session?id=${encodeURIComponent(currentId)}`);
    const session = result.session;
    if (!session) return;
    currentSession = session;
    const st = statusOf(session.status ?? session.state);
    const running = st.key === "running";
    if (running && !sessionRunning) turnStartedAt = Date.now();
    if (!running) turnStartedAt = 0;
    sessionRunning = running;
    metaEl.innerHTML = `<span class="badge ${st.key}">${esc(st.label)}</span> <span class="meta-path">${esc(session.projectPath ?? "")}</span>`;
    renderModelButton();
    sessionIdEl.textContent = currentId ?? "";
    renderTurnState();
    earliest = session.hasMoreBefore ? session.messageStart : null;
    earlierBtn.hidden = earliest == null;
    renderMessages(session.messages ?? []);
    refreshPlans();
    refreshTools();
    if (!running) drainQueue();
  } catch (error) {
    if (String(error.message) !== "unauthorized") toast(`会话刷新失败：${error.message}`);
  }
}

function openDetail(id, options = {}) {
  currentId = id;
  sessionRunning = false;
  turnStartedAt = 0;
  // 让 Android 返回键/侧滑手势能回到列表，而不是直接退出页面
  if (options.push !== false) {
    try { history.pushState({ view: "detail", id }, ""); } catch { /* 忽略 */ }
  }
  stickToBottom = true;
  const session = sessions.find(s => s.id === id);
  titleEl.textContent = session?.title ?? "会话";
  listView.hidden = true;
  pairView.hidden = true;
  detailView.hidden = false;
  backBtn.hidden = false;
  messagesEl.innerHTML = "";
  plansEl.innerHTML = "";
  toolsEl.innerHTML = "";
  plansKey = "";
  toolsKey = "";
  refreshDetail();
  clearInterval(detailTimer);
  detailTimer = setInterval(refreshDetail, 2500);
}

function closeDetail(fromPop = false) {
  currentId = null;
  currentSession = null;
  clearInterval(detailTimer);
  detailTimer = null;
  detailView.hidden = true;
  listView.hidden = false;
  backBtn.hidden = true;
  titleEl.textContent = "会话指挥中心";
  refreshList();
  // 点左上角返回时先退历史，让浏览器手势与按钮行为一致
  if (!fromPop && history.state?.view === "detail") history.back();
}

backBtn.addEventListener("click", () => closeDetail(false));

window.addEventListener("popstate", event => {
  const state = event.state;
  if (state?.view === "detail" && state.id) { openDetail(state.id, { push: false }); return; }
  if (!detailView.hidden) closeDetail(true);
});

messagesEl.addEventListener("scroll", () => {
  const gap = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
  stickToBottom = gap < 80;
});

earlierBtn.addEventListener("click", async () => {
  if (!currentId || earliest == null) return;
  try {
    const result = await api(`/api/session?id=${encodeURIComponent(currentId)}&before=${earliest}`);
    const older = result.session?.messages ?? [];
    if (older.length) {
      stickToBottom = false;
      const prevHeight = messagesEl.scrollHeight;
      const merged = older.concat(currentSession?.messages ?? []);
      renderMessages(merged);
      currentSession = { ...currentSession, messages: merged };
      messagesEl.scrollTop = messagesEl.scrollHeight - prevHeight;
      earliest = result.session?.hasMoreBefore ? result.session.messageStart : null;
      earlierBtn.hidden = earliest == null;
    }
  } catch (error) { toast(`加载失败：${error.message}`); }
});

// ---------- 计划批准 ----------
async function refreshPlans() {
  if (!currentId) return;
  try {
    const { plans } = await api(`/api/plans?id=${encodeURIComponent(currentId)}`);
    const key = JSON.stringify(plans.map(p => [p.proposalId, p.version]));
    if (key === plansKey) return;
    plansKey = key;
    renderPlans(plans);
  } catch { /* 计划拉取失败不打断消息流 */ }
}

function renderPlans(plans) {
  plansEl.innerHTML = plans.map(p => `<div class="plan-card" data-proposal="${esc(p.proposalId)}">
    <div class="plan-title">📋 ${esc(p.title)}${p.kind === "goal" ? "（Goal）" : ""}</div>
    ${p.summary ? `<pre class="plan-summary">${esc(p.summary)}</pre>` : ""}
    <div class="plan-btns">
      <button class="primary plan-approve">批准执行</button>
      <button class="danger plan-reject">拒绝</button>
    </div>
    <p class="hint">提交后仍需在桌面确认宿主授权。</p>
  </div>`).join("");
  for (const card of plansEl.querySelectorAll(".plan-card")) {
    const plan = plans.find(p => p.proposalId === card.dataset.proposal);
    card.querySelector(".plan-approve").addEventListener("click", () => resolvePlan(plan, "approve"));
    card.querySelector(".plan-reject").addEventListener("click", () => resolvePlan(plan, "reject"));
  }
}

async function resolvePlan(plan, action) {
  if (!currentId || !plan) return;
  if (action === "reject" && !confirm("确定拒绝这个计划？")) return;
  try {
    await api("/api/plan/resolve", {
      method: "POST",
      body: JSON.stringify({
        id: currentId, proposalId: plan.proposalId, action,
        turnId: plan.turnId, toolCallId: plan.toolCallId,
        ...(typeof plan.version === "number" ? { version: plan.version } : {}),
      }),
    });
    toast(action === "approve" ? "已批准，等待桌面确认授权" : "已拒绝");
    plansKey = "";
    refreshPlans();
    refreshDetail();
  } catch (error) { toast(`操作失败：${error.message}`); }
}

// ---------- 工具审批（仅设备开启时可用） ----------
async function refreshTools() {
  if (!currentId || !toolApprovalsEnabled) { toolsEl.innerHTML = ""; toolsKey = ""; return; }
  try {
    const { tools, enabled, supported } = await api(`/api/tools/pending?id=${encodeURIComponent(currentId)}`);
    const key = JSON.stringify((tools ?? []).map(t => [t.requestId, t.turnId]));
    if (key === toolsKey) return;
    toolsKey = key;
    renderTools(enabled ? (tools ?? []) : [], supported !== false);
  } catch { /* 工具审批不可用不影响主流程 */ }
}

function renderTools(tools, supported) {
  if (!supported) {
    toolsEl.innerHTML = '<div class="plan-card"><div class="plan-title">⚠️ 当前宿主不支持工具审批</div><p class="hint">请在桌面完成工具授权。</p></div>';
    return;
  }
  toolsEl.innerHTML = tools.map(t => `<div class="tool-card" data-request="${esc(t.requestId)}">
    <div class="plan-title">🔐 工具审批：${esc(t.toolName)}</div>
    <p class="hint">仅单次授权，不显示命令内容。完整审阅请在桌面进行。</p>
    <div class="plan-btns">
      <button class="primary tool-allow">允许一次</button>
      <button class="danger tool-deny">拒绝</button>
    </div>
  </div>`).join("");
  for (const card of toolsEl.querySelectorAll(".tool-card")) {
    const tool = tools.find(t => t.requestId === card.dataset.request);
    card.querySelector(".tool-allow").addEventListener("click", () => resolveTool(tool, "allow-once"));
    card.querySelector(".tool-deny").addEventListener("click", () => resolveTool(tool, "deny"));
  }
}

async function resolveTool(tool, decision) {
  if (!currentId || !tool) return;
  if (decision === "deny" && !confirm(`拒绝这次 ${tool.toolName} 调用？`)) return;
  try {
    await api("/api/tool/resolve", {
      method: "POST",
      body: JSON.stringify({ id: currentId, requestId: tool.requestId, turnId: tool.turnId, decision }),
    });
    toast(decision === "allow-once" ? "已允许一次" : "已拒绝");
    toolsKey = "";
    refreshTools();
    refreshDetail();
  } catch (error) { toast(`操作失败：${error.message}`); }
}

// ---------- 截屏兜底 ----------
async function loadScreenshot() {
  shotError.hidden = true;
  shotImg.hidden = false;
  shotRefresh.disabled = true;
  try {
    let target = `/api/screenshot?_=${Date.now()}`;
    if (legacyToken && !getCookie("sc_session")) target += `&token=${encodeURIComponent(legacyToken)}`;
    const res = await fetch(target, { credentials: "same-origin" });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    if (shotImg.src.startsWith("blob:")) URL.revokeObjectURL(shotImg.src);
    shotImg.src = URL.createObjectURL(blob);
  } catch (error) {
    shotImg.hidden = true;
    shotError.textContent = String(error.message);
    shotError.hidden = false;
  } finally { shotRefresh.disabled = false; }
}

shotBtn.addEventListener("click", () => { shotOverlay.hidden = false; loadScreenshot(); });
shotRefresh.addEventListener("click", loadScreenshot);
shotClose.addEventListener("click", () => { shotOverlay.hidden = true; });

// ---------- 通知 ----------
function notify(data) {
  const text = `${data.title ?? "会话"}：${data.text ?? ""}`;
  if (document.hidden && "Notification" in window && Notification.permission === "granted") {
    try {
      const n = new Notification("会话指挥中心", { body: text, tag: `sc-${data.kind}-${data.id ?? ""}` });
      n.onclick = () => { window.focus(); if (data.id) openDetail(data.id); n.close(); };
    } catch { /* 部分 WebView 不支持构造器 */ }
  } else if (!document.hidden) {
    toast(text);
  }
}

bellBtn.addEventListener("click", async () => {
  if (!("Notification" in window)) { toast("当前浏览器不支持系统通知"); return; }
  if (Notification.permission === "granted") { toast("通知已开启"); return; }
  const result = await Notification.requestPermission();
  toast(result === "granted" ? "通知已开启：页面在后台时也能收到提醒" : "通知权限被拒绝");
  updateBell();
});

function updateBell() {
  if (!("Notification" in window)) { bellBtn.hidden = true; return; }
  bellBtn.textContent = Notification.permission === "granted" ? "🔔" : "🔕";
  bellBtn.title = Notification.permission === "granted" ? "通知已开启" : "开启通知";
}

// ---------- 下指令 / 停止 ----------
// 列表点击用事件委托：列表会周期性重渲染，逐卡片绑定会丢失点击
listEl.addEventListener("click", event => {
  const head = event.target.closest?.(".group-head");
  if (head) {
    const set = collapsedProjects();
    if (set.has(head.dataset.path)) set.delete(head.dataset.path);
    else set.add(head.dataset.path);
    saveCollapsedProjects(set);
    lastListHtml = "";    // 折叠状态变了，强制重建
    renderList();
    return;
  }
  const action = event.target.closest?.(".card-action");
  if (action) {
    const wrap = action.closest(".card-wrap");
    const id = wrap?.dataset.id;
    if (id) hideSessionById(id);
    return;
  }
  const card = event.target.closest?.(".card");
  if (!card) return;
  if (Date.now() < suppressClickUntil) return;   // 触摸设备已由 touchend 处理
  const wrap = card.closest(".card-wrap");
  if (wrap?.classList.contains("open")) { closeSwipe(wrap); return; }   // 已滑开时先收起
  openDetail(card.dataset.id);
});

/** 复制文本：https/localhost 用 clipboard API，http 明文环境回退 execCommand */
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 继续走回退 */ }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

copyIdBtn.addEventListener("click", async () => {
  if (!currentId) return;
  const ok = await copyText(currentId);
  toast(ok ? "会话 ID 已复制" : "复制失败，请长按上面的 ID 手动复制");
});

// 详情页头部折叠：默认收起，省出聊天区域；状态记住
const DETAIL_OPEN_KEY = "sc-detail-open";

function applyDetailOpen(open) {
  detailPanel.hidden = !open;
  detailCaret.textContent = open ? "▾" : "▸";
  detailToggle.setAttribute("aria-expanded", open ? "true" : "false");
}

function detailOpenPref() {
  try { return localStorage.getItem(DETAIL_OPEN_KEY) === "1"; } catch { return false; }
}

applyDetailOpen(detailOpenPref());

// 状态条可点：立即重试，不用等退避
bootStatus.addEventListener("click", () => {
  if (bootStatus.hidden) return;
  bootDelay = 400;
  bootAttempts = 0;
  boot();
});

detailToggle.addEventListener("click", () => {
  const open = detailPanel.hidden;
  applyDetailOpen(open);
  try { localStorage.setItem(DETAIL_OPEN_KEY, open ? "1" : "0"); } catch { /* 忽略 */ }
});

// ---------- 附件上传 ----------
function humanSize(bytes) {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function renderChips() {
  chipsEl.hidden = pendingAttachments.length === 0;
  chipsEl.innerHTML = "";
  pendingAttachments.forEach((item, index) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = `${item.kind === "image" ? "🖼" : "📄"} ${item.name}${item.size ? ` (${humanSize(item.size)})` : ""}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", "移除附件");
    remove.addEventListener("click", () => {
      pendingAttachments.splice(index, 1);
      renderChips();
    });
    chip.appendChild(remove);
    chipsEl.appendChild(chip);
  });
}

async function uploadOne(file) {
  // 原始字节流上传：Content-Type 用文件自身类型，文件名走自定 header
  const params = new URLSearchParams();
  if (legacyToken && !getCookie("sc_session")) params.set("token", legacyToken);
  if (currentId) params.set("id", currentId);
  const query = params.toString();
  const target = query ? `/api/upload?${query}` : "/api/upload";
  const res = await fetch(target, {
    method: "POST",
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      "X-File-Name": encodeURIComponent(file.name || "file"),
      ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}),
    },
    body: file,
    credentials: "same-origin",
  });
  if (res.status === 401) { showPairing(); throw new Error("unauthorized"); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `上传失败 HTTP ${res.status}`);
  return body.attachment;
}

async function hideSessionById(id) {
  try {
    await api("/api/hidden", { method: "POST", body: JSON.stringify({ id, hidden: true }) });
    toast("已从手机列表隐藏（底部可恢复）");
    if (currentId === id) {
      currentId = null;
      currentSession = null;
      detailView.hidden = true;
      listView.hidden = false;
      backBtn.hidden = true;
      titleEl.textContent = "会话指挥中心";
      clearInterval(detailTimer);
      detailTimer = null;
      if (history.state?.view === "detail") history.replaceState(null, "");
    }
    await refreshList();
  } catch (error) { toast(`隐藏失败：${error.message}`); }
}

hideSessionBtn.addEventListener("click", async () => {
  if (!currentId) return;
  if (!confirm("从手机列表隐藏这个会话？（不删除，桌面端仍可见）")) return;
  await hideSessionById(currentId);
});

// --- 3) 左滑露出「隐藏」按钮（对齐 iOS swipe action 的手感） ---
const SWIPE_ACTION_WIDTH = 72;        // 按钮宽度（收窄，更易滑出）
const SWIPE_OPEN_RATIO = 0.3;         // 松手时超过按钮宽度的比例就吸附展开（越低越灵敏）
const SWIPE_FLICK_VELOCITY = 0.3;     // px/ms，快速轻扫按速度判定方向
const SWIPE_RUBBER_FACTOR = 0.28;     // 超出边界后的阻尼系数（橡皮筋）
const SWIPE_COMMIT_RATIO = 0.25;      // 滑出屏幕宽度的 1/4 就隐藏（iOS full swipe）
const SWIPE_DRAG_DAMPING = 0.9;       // 超过按钮宽度后继续拖动的跟手系数
let swipeState = null;
let suppressClickUntil = 0;

function cardOf(wrap) { return wrap?.querySelector(".card") ?? null; }

function setSwipeOffset(wrap, offset) {
  const card = cardOf(wrap);
  if (card) card.style.transform = offset ? `translateX(${offset}px)` : "";
  // 红色区域跟着滑出的宽度变宽，滑到底时铺满（iOS 观感）
  const action = wrap.querySelector(".card-action");
  if (action) action.style.width = offset < 0 ? `${Math.min(-offset, 260)}px` : "";
  wrap.classList.toggle("open", offset <= -SWIPE_ACTION_WIDTH / 2);
}

function closeSwipe(wrap) { if (wrap) setSwipeOffset(wrap, 0); }
function openSwipe(wrap) { if (wrap) setSwipeOffset(wrap, -SWIPE_ACTION_WIDTH); }

function closeAllSwipes(except) {
  for (const wrap of listEl.querySelectorAll(".card-wrap.open")) {
    if (wrap !== except) closeSwipe(wrap);
  }
}

listEl.addEventListener("touchstart", event => {
  const wrap = event.target.closest?.(".card-wrap");
  if (!wrap) { swipeState = null; return; }
  const touch = event.touches[0];
  wrap.classList.add("dragging");   // 拖动期间关闭过渡，避免跟手发飘
  const onAction = Boolean(event.target.closest?.(".card-action"));
  const base = wrap.classList.contains("open") ? -SWIPE_ACTION_WIDTH : 0;
  swipeState = {
    wrap,
    onAction,
    sessionId: wrap.dataset.id,
    moved: false,          // 只要在卡片上拖动过，就绝不进入详情
    startX: touch.clientX,
    startY: touch.clientY,
    base,
    shift: base,
    lastX: touch.clientX,
    lastAt: Date.now(),
    velocity: 0,
    locked: null,   // "x" | "y" | null，锁定方向后不再反复判断
  };
}, { passive: true });

listEl.addEventListener("touchmove", event => {
  if (!swipeState) return;
  const touch = event.touches[0];
  const totalX = touch.clientX - swipeState.startX;
  const totalY = touch.clientY - swipeState.startY;

  // 只要位移超过 6px 就标记「拖动过」——无论横竖，松手都不该跳转
  if (Math.abs(totalX) > 6 || Math.abs(totalY) > 6) swipeState.moved = true;
  // 方向锁定：横向占优才算滑动手势（否则交给页面滚动）
  if (!swipeState.locked && (Math.abs(totalX) > 6 || Math.abs(totalY) > 6)) {
    swipeState.locked = Math.abs(totalX) > Math.abs(totalY) ? "x" : "y";
  }
  if (swipeState.locked !== "x") return;

  const now = Date.now();
  const dt = now - swipeState.lastAt;
  if (dt > 0) swipeState.velocity = (touch.clientX - swipeState.lastX) / dt;
  swipeState.lastX = touch.clientX;
  swipeState.lastAt = now;

  let target = swipeState.base + totalX;
  if (target > 0) target = target * SWIPE_RUBBER_FACTOR;                                    // 右拉阻尼
  else if (target < -SWIPE_ACTION_WIDTH) target = -SWIPE_ACTION_WIDTH
    + (target + SWIPE_ACTION_WIDTH) * SWIPE_DRAG_DAMPING;                                   // 超过按钮宽度：继续跟手
  swipeState.shift = target;
  setSwipeOffset(swipeState.wrap, Math.round(target));
}, { passive: true });

listEl.addEventListener("touchend", () => {
  const current = swipeState;
  swipeState = null;
  if (!current) return;
  current.wrap.classList.remove("dragging");
  // 触摸设备上合成 click 不可信：无论是否拖动都作废，导航由这里决定
  suppressClickUntil = Date.now() + 700;

  // 拖动过：只处理滑动手势，绝不跳转
  if (current.moved) {
    if (current.locked !== "x") return;
    decideSwipeSnap(current);
    return;
  }

  // 没有拖动 = 真正的点按
  if (current.onAction) { hideSessionById(current.sessionId); return; }
  if (current.wrap.classList.contains("open")) { closeSwipe(current.wrap); return; }
  if (current.sessionId) openDetail(current.sessionId);
});

/** 整条滑出：iOS 那种「滑到底就消失」 */
function flingHide(wrap, sessionId) {
  const card = cardOf(wrap);
  if (card) {
    card.style.transition = "transform 0.22s ease-out, opacity 0.22s ease-out";
    card.style.transform = "translateX(-110%)";
    card.style.opacity = "0";
  }
  if (navigator.vibrate) { try { navigator.vibrate(12); } catch { /* 忽略 */ } }
  setTimeout(() => hideSessionById(sessionId), 210);
}

function decideSwipeSnap(current) {
  const shifted = Math.abs(current.shift - current.base);

  // full swipe：滑出约 1/4 屏宽就隐藏（不低于按钮宽度 + 一点余量）
  const commitDistance = Math.max(SWIPE_ACTION_WIDTH + 16, Math.round(window.innerWidth * SWIPE_COMMIT_RATIO));
  const pastAction = current.shift <= -SWIPE_ACTION_WIDTH;
  const shouldCommit = current.shift <= -commitDistance
    || (pastAction && current.velocity < -0.5);
  if (shouldCommit && current.sessionId) {
    flingHide(current.wrap, current.sessionId);
    return;
  }

  const threshold = SWIPE_ACTION_WIDTH * SWIPE_OPEN_RATIO;
  const wasOpen = current.base !== 0;
  let shouldOpen;
  if (current.velocity < -SWIPE_FLICK_VELOCITY) shouldOpen = true;        // 快速左扫 → 打开
  else if (current.velocity > SWIPE_FLICK_VELOCITY) shouldOpen = false;   // 快速右扫 → 收起
  else if (wasOpen) shouldOpen = shifted < threshold;                     // 已开：右移不足阈值就保持
  else shouldOpen = shifted >= threshold;                                 // 已关：左移够阈值才打开

  if (shouldOpen) {
    closeAllSwipes(current.wrap);
    openSwipe(current.wrap);
    if (navigator.vibrate) { try { navigator.vibrate(8); } catch { /* 忽略 */ } }   // Android 轻触反馈
  } else {
    closeSwipe(current.wrap);
  }
}

// 点列表外任意处收起已滑开的行（对齐 iOS：点空白收起）
document.addEventListener("click", event => {
  if (event.target.closest?.(".card-wrap")) return;
  closeAllSwipes(null);
}, true);

// --- 4) 列表下拉刷新 ---
let pullState = null;
listView.addEventListener("touchstart", event => {
  if (listView.scrollTop > 0) { pullState = null; return; }
  const touch = event.touches[0];
  pullState = { x: touch.clientX, y: touch.clientY };
}, { passive: true });

listView.addEventListener("touchmove", event => {
  if (!pullState) return;
  const touch = event.touches[0];
  const dy = touch.clientY - pullState.y;
  const dx = Math.abs(touch.clientX - pullState.x);
  if (dy > 80 && dx < 60) {
    pullState = null;
    refreshList();
    toast("已刷新");
  }
}, { passive: true });

listView.addEventListener("touchend", () => { pullState = null; });

restoreHiddenBtn.addEventListener("click", async () => {
  try {
    await api("/api/hidden", { method: "POST", body: JSON.stringify({ restoreAll: true }) });
    toast("已恢复全部隐藏会话");
    await refreshList();
  } catch (error) { toast(`恢复失败：${error.message}`); }
});

// 配对续期：续一次把到期时间推后一个完整周期（30 天）
pairRenew.addEventListener("click", async () => {
  if (pairRenew.dataset.mode === "pair") { showPairing(); return; }
  pairRenew.disabled = true;
  try {
    const result = await api("/api/device/renew", { method: "POST" });
    if (typeof result.validDays === "number") deviceValidDays = result.validDays;
    if (typeof result.expiresAt === "number") deviceExpiresAt = result.expiresAt;
    renderPairBar();
    await loadSessionInfo();   // 拿最新到期时间与 csrf
    toast(`已续期：还剩 ${deviceValidDays} 天`);
  } catch (error) {
    toast(`续期失败：${error.message}`);
  } finally {
    pairRenew.disabled = false;
  }
});

attachBtn.addEventListener("click", () => fileInput.click());

fileInput.addEventListener("change", async () => {
  const files = [...(fileInput.files ?? [])];
  fileInput.value = "";
  if (!files.length) return;
  attachBtn.disabled = true;
  try {
    for (const file of files) {
      attachBtn.textContent = `上传中 ${file.name.slice(0, 12)}…`;
      const attachment = await uploadOne(file);
      if (attachment) pendingAttachments.push(attachment);
    }
    toast(`已添加 ${files.length} 个附件`);
  } catch (error) {
    toast(`附件上传失败：${error.message}`);
  } finally {
    attachBtn.disabled = false;
    attachBtn.textContent = "📎 附件";
    renderChips();
  }
});

function queueFor(sessionId) {
  if (!promptQueues.has(sessionId)) promptQueues.set(sessionId, []);
  return promptQueues.get(sessionId);
}

function renderTurnState() {
  const queued = currentId ? queueFor(currentId).length : 0;
  if (!currentId) { turnStateEl.hidden = true; queueChipsEl.hidden = true; return; }
  turnStateEl.hidden = false;
  if (sessionRunning) {
    const seconds = turnStartedAt ? Math.max(0, Math.round((Date.now() - turnStartedAt) / 1000)) : 0;
    turnStateEl.className = "turn-state running";
    turnStateEl.textContent = `⏳ 正在处理 · 已 ${seconds}s${queued ? ` · 排队 ${queued} 条` : ""}`;
  } else {
    turnStateEl.className = "turn-state";
    turnStateEl.textContent = queued ? `空闲 · 排队 ${queued} 条，即将发送` : "✓ 空闲";
  }
  queueChipsEl.hidden = queued === 0;
  queueChipsEl.innerHTML = "";
  queueFor(currentId).forEach((item, index) => {
    const chip = document.createElement("span");
    chip.className = "chip queued";
    chip.textContent = `⏳ ${item.text.slice(0, 18)}${item.text.length > 18 ? "…" : ""}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      queueFor(currentId).splice(index, 1);
      renderTurnState();
    });
    chip.appendChild(remove);
    queueChipsEl.appendChild(chip);
  });
  sendBtn.textContent = sessionRunning ? "排队发送" : "发送";
}

async function postPrompt(sessionId, content, attachments) {
  const key = (crypto.randomUUID?.() ?? String(Date.now()) + Math.random());
  return api("/api/prompt", {
    method: "POST",
    headers: { "Idempotency-Key": key },
    body: JSON.stringify({ id: sessionId, content, attachments }),
  });
}

/** 回合结束后把队列里的下一条发出去 */
async function drainQueue() {
  if (draining || !currentId || sessionRunning) return;
  const queue = queueFor(currentId);
  if (!queue.length) return;
  const next = queue.shift();
  renderTurnState();
  draining = true;
  try {
    await postPrompt(currentId, next.text, next.attachments);
    toast("队列中的指令已发出");
    setTimeout(() => { if (currentId) refreshDetail(); }, 1200);
  } catch (error) {
    toast(`队列发送失败：${error.message}`);
    queue.unshift(next);   // 失败放回队首，不丢
    renderTurnState();
  } finally {
    draining = false;
  }
}

setInterval(() => { if (currentId) renderTurnState(); }, 1000);

composer.addEventListener("submit", async event => {
  event.preventDefault();
  const content = promptEl.value.trim();
  if ((!content && !pendingAttachments.length) || !currentId) return;
  const carried = pendingAttachments.slice();
  // 先清空界面，手机上「点了没动静」是最难受的
  promptEl.value = "";
  promptEl.style.height = "auto";
  pendingAttachments = [];
  renderChips();

  // 运行中：进本地队列，回合结束后自动发下一条
  if (sessionRunning) {
    queueFor(currentId).push({ text: content, attachments: carried });
    renderTurnState();
    toast(`已排队（第 ${queueFor(currentId).length} 条）`);
    return;
  }

  const restore = content;
  sendBtn.disabled = true;
  sendBtn.textContent = "发送中…";
  try {
    await postPrompt(currentId, content, carried);
    stickToBottom = true;
    toast(carried.length ? `已发送（含 ${carried.length} 个附件）` : "已发送");
    refreshDetail();
    setTimeout(() => { if (currentId) refreshDetail(); }, 1200);
    setTimeout(() => { if (currentId) refreshDetail(); }, 3500);
    refreshList();
  } catch (error) {
    promptEl.value = restore;   // 失败把内容还回去，不丢字
    promptEl.style.height = "auto";
    toast(`发送失败：${error.message}`);
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = sessionRunning ? "排队发送" : "发送";
  }
});

abortBtn.addEventListener("click", async () => {
  if (!currentId) return;
  if (!confirm("确定停止这个会话当前的任务？")) return;
  abortBtn.disabled = true;
  try {
    await api("/api/abort", { method: "POST", body: JSON.stringify({ id: currentId }) });
    toast("已发送中断请求");
    refreshDetail();
  } catch (error) { toast(`中断失败：${error.message}`); }
  finally { abortBtn.disabled = false; }
});

promptEl.addEventListener("input", () => {
  promptEl.style.height = "auto";
  promptEl.style.height = Math.min(promptEl.scrollHeight, 140) + "px";
});

// ---------- SSE ----------
let sseSource = null;
let sseRetryTimer = null;
let sseDelay = 1000;
// ---------- 模型切换 ----------
let modelChoices = null;

function shortModelName(id) {
  if (!id) return "模型";
  const tail = String(id).split("/").pop();
  return tail.length > 22 ? `${tail.slice(0, 21)}…` : tail;
}

function renderModelButton() {
  modelBtn.textContent = `模型：${shortModelName(currentSession?.modelId)}`;
  modelBtn.disabled = !currentId;
}

async function openModelPicker() {
  // 列表页也能打开（新建会话不需要先选中某个会话）
  modelError.hidden = true;
  modelOverlay.hidden = false;
  // 思考强度默认跟随当前会话
  if (!pickedThinking && currentSession?.thinkingLevel) pickedThinking = currentSession.thinkingLevel;
  loadProjects();
  renderThinkingRow();
  modelList.innerHTML = '<p class="empty">加载模型列表…</p>';
  try {
    if (!modelChoices) modelChoices = (await api("/api/models")).models ?? [];
  } catch (error) {
    modelChoices = [];
    modelError.hidden = false;
    modelError.textContent = `模型列表加载失败：${error.message}`;
  }
  renderModelChoices();
}

function renderModelChoices() {
  if (!modelChoices?.length) {
    modelList.innerHTML = '<p class="empty">宿主没有返回可选模型</p>';
    return;
  }
  const currentModelId = currentSession?.modelId;
  const currentProviderId = currentSession?.providerId;
  modelList.innerHTML = '<p class="hint">点按模型＝用该模型新建一个会话（不需要桌面确认）；当前会话不会被改。</p>'
    + modelChoices.map((model, index) => {
      const isCurrent = model.id === currentModelId
        && (!model.providerId || !currentProviderId || model.providerId === currentProviderId);
      const sub = [model.providerName, model.id !== model.name ? model.id : null].filter(Boolean).join(" · ");
      return `<button class="model-item${isCurrent ? " current" : ""}" data-index="${index}">
      <div>${esc(model.name)}${isCurrent ? " ✓" : ""}</div>
      ${sub ? `<div class="model-sub">${esc(sub)}</div>` : ""}
    </button>`;
    }).join("");
  for (const item of modelList.querySelectorAll(".model-item")) {
    item.addEventListener("click", () => applyModel(Number(item.dataset.index)));
  }
}

let pickedThinking = "";
let projects = [];
let pickedProjectPath = "";

function renderProjectSelect() {
  projectSelect.innerHTML = "";
  if (!projects.length) {
    const option = document.createElement("option");
    option.textContent = "（宿主暂无项目）";
    option.value = "";
    projectSelect.appendChild(option);
    projectSelect.disabled = true;
    return;
  }
  projectSelect.disabled = false;
  for (const project of projects) {
    const option = document.createElement("option");
    option.value = project.path;
    option.textContent = project.name;
    option.selected = project.path === pickedProjectPath;
    projectSelect.appendChild(option);
  }
  if (!pickedProjectPath) {
    pickedProjectPath = projectSelect.value;
  }
}

async function loadProjects() {
  try {
    const result = await api("/api/projects");
    projects = result.projects ?? [];
  } catch (error) {
    projects = [];
    projectError.hidden = false;
    projectError.textContent = `项目列表加载失败：${error.message}`;
  }
  // 默认选中当前会话所在项目
  const current = currentSession?.projectPath ?? "";
  if (projects.some(project => project.path === current)) pickedProjectPath = current;
  else if (!projects.some(project => project.path === pickedProjectPath)) pickedProjectPath = projects[0]?.path ?? "";
  renderProjectSelect();
}

projectSelect.addEventListener("change", () => { pickedProjectPath = projectSelect.value; });

newProjectBtn.addEventListener("click", () => {
  newProjectBox.hidden = !newProjectBox.hidden;
  projectError.hidden = true;
  if (!newProjectBox.hidden) projectPathInput.focus();
});
projectCancelBtn.addEventListener("click", () => { newProjectBox.hidden = true; });

projectSaveBtn.addEventListener("click", async () => {
  const path = projectPathInput.value.trim();
  if (!path) { projectError.hidden = false; projectError.textContent = "请填写 Mac 上的绝对路径"; return; }
  projectSaveBtn.disabled = true;
  projectError.hidden = true;
  try {
    const result = await api("/api/project", { method: "POST", body: JSON.stringify({ path }) });
    projects = result.projects ?? projects;
    pickedProjectPath = path;
    renderProjectSelect();
    newProjectBox.hidden = true;
    projectPathInput.value = "";
    toast("项目已建立，选好模型即可新建会话");
    await refreshList();
  } catch (error) {
    projectError.hidden = false;
    projectError.textContent = `建立项目失败：${error.message}`;
  } finally {
    projectSaveBtn.disabled = false;
  }
});

newSessionBtn.addEventListener("click", () => { openModelPicker(); });

// 列表页的「＋ 新建项目」：打开面板并直接展开路径输入
newProjectTopBtn.addEventListener("click", () => {
  openModelPicker().then(() => {
    newProjectBox.hidden = false;
    projectError.hidden = true;
    projectPathInput.focus();
  });
});

const THINKING_CHOICES = [
  { value: "", label: "默认" },
  { value: "off", label: "关" },
  { value: "minimal", label: "极低" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "很高" },
  { value: "max", label: "最大" },
];

function renderThinkingRow() {
  const supported = currentSession?.supportedThinkingLevels ?? [];
  modelThinking.innerHTML = "";
  const hint = document.createElement("span");
  hint.className = "thinking-hint";
  hint.textContent = "思考强度";
  modelThinking.appendChild(hint);
  for (const item of THINKING_CHOICES) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "level-chip" + (pickedThinking === item.value ? " active" : "");
    button.textContent = item.label;
    // 当前会话声明支持的档位之外仍可点，最终由宿主按目标模型校验
    if (supported.length && item.value && !supported.includes(item.value)) button.classList.add("weak");
    button.addEventListener("click", () => {
      pickedThinking = item.value;
      renderThinkingRow();
    });
    modelThinking.appendChild(button);
  }
}

async function applyModel(index) {
  const choice = modelChoices?.[index];
  if (!choice) return;
  // 直接改当前会话的模型是宿主的危险操作，必须桌面确认；手机端改用「新开会话」实现零确认。
  modelError.hidden = false;
  modelError.textContent = "正在用该模型新建会话…";
  try {
    const result = await api("/api/new-session", {
      method: "POST",
      body: JSON.stringify({
        providerId: choice.providerId ?? undefined,
        modelId: choice.id,
        projectPath: pickedProjectPath || currentSession?.projectPath || undefined,
        thinkingLevel: pickedThinking || undefined,
      }),
    });
    modelOverlay.hidden = true;
    modelChoices = null;
    toast(`已用 ${shortModelName(choice.id)} 新建会话`);
    await refreshList();
    const id = result?.session?.id;
    if (id) openDetail(id);
  } catch (error) {
    modelError.hidden = false;
    modelError.textContent = `新建会话失败：${error.message}`;
  }
}

modelBtn.addEventListener("click", openModelPicker);
modelClose.addEventListener("click", () => { modelOverlay.hidden = true; });
function connectSse() {
  clearTimeout(sseRetryTimer);
  sseSource?.close();
  const query = legacyToken && !getCookie("sc_session") ? `?token=${encodeURIComponent(legacyToken)}` : "";
  const source = new EventSource(`/api/events${query}`);
  sseSource = source;
  source.onopen = () => {
    connEl.className = "conn on";
    sseDelay = 1000;
    // 重连成功后补一次刷新，补上断线期间错过的回合结束信号
    if (currentId) refreshDetail(); else refreshList();
  };
  source.onerror = () => {
    connEl.className = "conn off";
    // EventSource 遇到 4xx 会永久放弃重连（PI-Desktop 重启期间就是这样），这里自己接管
    source.close();
    sseRetryTimer = setTimeout(connectSse, sseDelay);
    sseDelay = Math.min(sseDelay * 2, 10000);
  };
  source.onmessage = event => {
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data.type === "tick") {
      if (!currentId) refreshList();
    } else if (data.type === "refresh") {
      if (currentId && (!data.id || data.id === currentId)) refreshDetail();
      if (!currentId) refreshList();
    } else if (data.type === "notify") {
      notify(data);
      if (!currentId) refreshList();
    }
  };
}

// ---------- 启动 ----------
let deviceExpiresAt = null;
let deviceValidDays = null;

function renderPairBar() {
  // 旧 token 链接没有配对记录：没有有效期也不能续期，明确告诉用户该怎么办
  if (authKind === "legacy") {
    pairBar.hidden = false;
    pairText.textContent = "当前是旧 token 链接：没有有效期、不能续期";
    pairRenew.textContent = "用配对码重新配对";
    pairRenew.dataset.mode = "pair";
    return;
  }
  const isDevice = authKind === "device" && deviceValidDays !== null;
  pairBar.hidden = !isDevice;
  if (!isDevice) return;
  pairText.textContent = `本机配对有效：还剩 ${deviceValidDays} 天`;
  pairRenew.dataset.mode = "renew";
  // 快到期时才提醒续期（7 天内），平时按钮保留可用
  pairRenew.textContent = deviceValidDays <= 7 ? "续期（即将过期）" : "续期";
}

async function loadSessionInfo() {
  const info = await api("/api/session-info");
  csrfToken = info.csrf;
  authKind = info.kind;
  toolApprovalsEnabled = info.toolApprovals === true;
  deviceExpiresAt = typeof info.expiresAt === "number" ? info.expiresAt : null;
  deviceValidDays = typeof info.validDays === "number" ? info.validDays : null;
  renderPairBar();
  return info;
}

let bootDelay = 1000;
let bootAttempts = 0;

async function boot() {
  bootStatus.hidden = false;
  try {
    await loadSessionInfo();
  } catch (error) {
    // 401 时 api() 已切到配对界面，重试没有意义；其余（宿主重启中/网络差）按退避重试
    if (String(error?.message ?? error) === "unauthorized") { bootStatus.hidden = true; return; }
    bootAttempts += 1;
    bootStatus.textContent = bootAttempts === 1
      ? "正在连接服务器…"
      : `连不上（第 ${bootAttempts} 次）· 点这里立即重试`;
    // 首次重试要快，别让人干等
    bootDelay = bootAttempts === 1 ? 400 : Math.min(bootDelay * 2, 4000);
    setTimeout(boot, bootDelay);
    return;
  }
  bootAttempts = 0;
  bootStatus.hidden = true;
  bootDelay = 1000;
  pairView.hidden = true;
  listView.hidden = false;
  titleEl.textContent = "会话指挥中心";
  backBtn.hidden = true;
  updateBell();
  refreshList();
  connectSse();
}

// 扫码不自动提交：码放在 URL fragment 里，只回填输入框，必须点「配对」
const fragment = new URLSearchParams(location.hash.slice(1));
if (/^\d{6}$/.test(fragment.get("code") ?? "")) {
  pairCode.value = fragment.get("code");
  history.replaceState(null, "", location.pathname + location.search);
}

boot();