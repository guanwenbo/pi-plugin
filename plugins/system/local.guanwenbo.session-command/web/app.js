/* 会话指挥中心 PWA — 零依赖，SSE 实时刷新 */
"use strict";

const $ = sel => document.querySelector(sel);
const listEl = $("#sessions"), listEmpty = $("#list-empty");
const listView = $("#list-view"), detailView = $("#detail-view");
const messagesEl = $("#messages"), metaEl = $("#detail-meta");
const titleEl = $("#title"), backBtn = $("#back"), connEl = $("#conn");
const composer = $("#composer"), promptEl = $("#prompt");
const sendBtn = $("#send"), abortBtn = $("#abort"), earlierBtn = $("#load-earlier");
const toastEl = $("#toast"), plansEl = $("#plans"), bellBtn = $("#bell");
const shotBtn = $("#shot"), shotOverlay = $("#shot-overlay"), shotImg = $("#shot-img");
const shotError = $("#shot-error"), shotRefresh = $("#shot-refresh"), shotClose = $("#shot-close");

// ---------- token ----------
const url = new URL(location.href);
const qToken = url.searchParams.get("token");
if (qToken) {
  localStorage.setItem("sc-token", qToken);
  url.searchParams.delete("token");
  history.replaceState(null, "", url.pathname + url.search);
}
const TOKEN = localStorage.getItem("sc-token") ?? "";

function toast(text, ms = 2600) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toastEl.hidden = true; }, ms);
}

async function api(path, options = {}) {
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${path}${sep}token=${encodeURIComponent(TOKEN)}`, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) { toast("token 无效：请用桌面面板里的完整链接打开", 5000); throw new Error("unauthorized"); }
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

// ---------- 状态归一化 ----------
function statusOf(raw) {
  if (!raw) return { key: "idle", label: "空闲" };
  if (typeof raw === "string") return mapStatus(raw);
  const s = raw;
  if (s.busy === true || s.running === true || s.active === true) return { key: "running", label: "运行中" };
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

// ---------- 列表 ----------
let sessions = [];

function renderList() {
  listEmpty.hidden = sessions.length > 0;
  listEl.innerHTML = sessions.map(s => {
    const st = statusOf(s.status);
    const project = s.projectPath ? s.projectPath.split("/").filter(Boolean).pop() : "";
    const planBadge = (s.plans ?? []).length ? '<span class="badge waiting">待批准</span>' : "";
    return `<button class="card" data-id="${esc(s.id)}">
      <div class="card-top"><span class="card-title">${esc(s.title)}</span>${planBadge}<span class="badge ${st.key}">${esc(st.label)}</span></div>
      <div class="card-sub">${project ? esc(project) + " · " : ""}${esc(timeAgo(s.updatedAt))}</div>
    </button>`;
  }).join("");
  for (const card of listEl.querySelectorAll(".card")) {
    card.addEventListener("click", () => openDetail(card.dataset.id));
  }
}

async function refreshList() {
  try {
    const state = await api("/api/state");
    sessions = state.sessions ?? [];
    renderList();
  } catch (error) {
    if (String(error.message) !== "unauthorized") toast(`刷新失败：${error.message}`);
  }
}

// ---------- 详情 ----------
let currentId = null;
let currentSession = null;
let detailTimer = null;
let earliest = null;
let stickToBottom = true;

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
    metaEl.innerHTML = `<span class="badge ${st.key}">${esc(st.label)}</span> <span class="meta-path">${esc(session.projectPath ?? "")}</span>`;
    earliest = session.hasMoreBefore ? session.messageStart : null;
    earlierBtn.hidden = earliest == null;
    renderMessages(session.messages ?? []);
    refreshPlans();
  } catch (error) {
    if (String(error.message) !== "unauthorized") toast(`会话刷新失败：${error.message}`);
  }
}

function openDetail(id) {
  currentId = id;
  stickToBottom = true;
  const session = sessions.find(s => s.id === id);
  titleEl.textContent = session?.title ?? "会话";
  listView.hidden = true;
  detailView.hidden = false;
  backBtn.hidden = false;
  messagesEl.innerHTML = "";
  plansEl.innerHTML = "";
  refreshDetail();
  detailTimer = setInterval(refreshDetail, 2500);
}

function closeDetail() {
  currentId = null;
  currentSession = null;
  clearInterval(detailTimer);
  detailTimer = null;
  detailView.hidden = true;
  listView.hidden = false;
  backBtn.hidden = true;
  titleEl.textContent = "会话指挥中心";
  refreshList();
}

backBtn.addEventListener("click", closeDetail);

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
let plansKey = "";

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

// ---------- 截屏兜底 ----------
async function loadScreenshot() {
  shotError.hidden = true;
  shotImg.hidden = false;
  shotRefresh.disabled = true;
  try {
    const res = await fetch(`/api/screenshot?token=${encodeURIComponent(TOKEN)}&_=${Date.now()}`);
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
composer.addEventListener("submit", async event => {
  event.preventDefault();
  const content = promptEl.value.trim();
  if (!content || !currentId) return;
  sendBtn.disabled = true;
  try {
    await api("/api/prompt", { method: "POST", body: JSON.stringify({ id: currentId, content }) });
    promptEl.value = "";
    promptEl.style.height = "auto";
    stickToBottom = true;
    toast("指令已送达");
    refreshDetail();
  } catch (error) { toast(`发送失败：${error.message}`); }
  finally { sendBtn.disabled = false; }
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
function connectSse() {
  const source = new EventSource(`/api/events?token=${encodeURIComponent(TOKEN)}`);
  source.onopen = () => { connEl.className = "conn on"; };
  source.onerror = () => { connEl.className = "conn off"; };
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
if (!TOKEN) {
  document.body.innerHTML = `<div class="no-token"><h2>需要配对链接</h2><p>请在桌面端打开「会话指挥中心」面板，复制带 token 的完整链接到手机浏览器打开。</p></div>`;
} else {
  updateBell();
  refreshList();
  connectSse();
}