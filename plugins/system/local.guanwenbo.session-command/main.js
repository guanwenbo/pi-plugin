/**
 * 会话指挥中心 — PI-Desktop 插件入口。
 *
 * 后台常驻一个 HTTP+SSE 服务，手机 PWA 通过它：
 *   - 拉会话列表 / 会话详情（desktop.control 官方网关）
 *   - 向指定会话下指令（agent/prompt）、叫停（agent/abort）
 *   - 通过 SSE 收到刷新信号，实时看到进度
 *
 * 安全模型（v0.4.0）：
 *   - 监听只绑具体地址，绝不 wildcard（默认 127.0.0.1）。
 *   - 全站校验 Host / Origin（DNS rebinding 防护）。
 *   - 双轨鉴权：一次性配对码换设备 cookie（主）+ 旧 ?token= 过渡兼容（次）。
 *   - cookie 发起的 mutation 必须带 X-CSRF-Token（HMAC），旧 token 过渡期豁免。
 *   - 工具级单次审批：仅 Bash/Write/Edit，仅 allow-once / deny，且需设备级开关。
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile, spawn, spawnSync } = require("node:child_process");

const COMMAND_ID = "session-command.open";
const SERVICE_ID = "session-command-service";
const DEFAULT_PORT = 8790;
const MAX_SESSIONS = 40;
const MAX_PROMPT_CHARS = 65536;
const PLAN_POLL_MS = 8000;
const WEB_DIR = path.join(__dirname, "web");

// 手机上传的附件：宿主只接受「会话 scratch / attachments / 项目目录」内的路径，
// 所以先向宿主问出该会话的 scratch 目录，再落盘；下发时只放行本进程写过的文件。
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const uploadedFiles = new Set();

async function sessionScratchDir(sessionId) {
  for (const args of [[{ sessionId }], [{ id: sessionId }], [sessionId]]) {
    try {
      const result = await invoke("session/getScratchPath", args);
      const dir = result?.path ?? result?.scratchPath ?? (typeof result === "string" ? result : null);
      if (typeof dir === "string" && dir) return dir;
    } catch (error) {
      log("error", "session/getScratchPath failed", String(error?.message ?? error));
    }
  }
  return null;
}

// 配对与设备（对齐上游 LAN WebUI 的取值）
const CODE_TTL_MS = 5 * 60_000;
const CODE_ATTEMPTS = 5;
const MAX_DEVICES = 16;
const LABEL_MAX = 60;
const DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE = "sc_session";
const CSRF_HEADER = "x-csrf-token";
const TOOL_WHITELIST = new Set(["Bash", "Write", "Edit"]);
const IDEMPOTENCY_TTL_MS = 60_000;
const IDEMPOTENCY_MAX = 200;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
};

let settings = {};
let server = null;
let serverInfo = { running: false, port: null, bind: null, error: null };
const sseClients = new Set();
let tickTimer = null;
let planTimer = null;
let lastRows = [];
const planCache = new Map();
const notifiedPlans = new Set();
const notifiedTools = new Set();

// 一次性配对码：只在内存，进程退出即失效
let pairingCode = null;
// 幂等键缓存：key -> { promise, expiresAt }
const idempotency = new Map();

function log(level, message, extra) {
  const line = `[session-command] ${message}`;
  if (level === "error") console.error(line, extra ?? "");
  else console.log(line, extra ?? "");
}

// ---------- 设置 ----------

async function refreshSettings() {
  try {
    settings = (await pi.plugin.getSettings()) ?? {};
  } catch (error) {
    log("error", "getSettings failed", String(error?.message ?? error));
    settings = {};
  }
  if (!settings.token) {
    settings.token = crypto.randomBytes(16).toString("hex");
    await pi.plugin.setSettings({ token: settings.token });
  }
  if (!Array.isArray(settings.devices)) settings.devices = [];
  // bind 迁移：旧 "lan"(0.0.0.0) → 主 LAN 具体 IP，保住原有可达性
  if (settings.bind === "lan" || settings.bind === undefined || settings.bind === null) {
    const migrated = settings.bind === "lan" ? `address:${primaryLanIp() ?? "127.0.0.1"}` : "localhost";
    settings.bind = migrated;
    await pi.plugin.setSettings({ bind: migrated });
    log("info", `bind migrated -> ${migrated}`);
  }
}

function currentPort() {
  const port = Number(settings.port);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

function primaryLanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === "IPv4" && !item.internal && !item.address.startsWith("100.")) return item.address;
    }
  }
  return null;
}

function bindCandidates() {
  const list = [{ value: "localhost", label: "仅本机 (127.0.0.1)", address: "127.0.0.1" }];
  const ts = tailscaleIp();
  if (ts) list.push({ value: "tailscale", label: `仅 Tailscale (${ts})`, address: ts });
  for (const [name, items] of Object.entries(os.networkInterfaces())) {
    for (const item of items ?? []) {
      if (item.family !== "IPv4" || item.internal || item.address.startsWith("100.")) continue;
      list.push({ value: `address:${item.address}`, label: `${name} (${item.address})`, address: item.address });
    }
  }
  return list;
}

/** 永远返回一个具体 IP，绝不 0.0.0.0。 */
function currentBind() {
  const bind = String(settings.bind ?? "localhost");
  if (bind === "tailscale") return tailscaleIp() ?? "127.0.0.1";
  if (bind.startsWith("address:")) {
    const ip = bind.slice("address:".length);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
  }
  return "127.0.0.1";
}

function tailscaleIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === "IPv4" && item.address.startsWith("100.")) return item.address;
    }
  }
  return null;
}

// ---------- Tailscale Funnel：手机零安装的公网入口 ----------
// Funnel 由 tailscaled 自己把 127.0.0.1:<port> 反代到 https://<host>.<tailnet>.ts.net，
// 插件这边只需把这个域名加进 Host 白名单，否则请求会被 DNS-rebinding 防护挡掉。

const TAILSCALE_BIN_CANDIDATES = [
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
  "/usr/bin/tailscale",
];
let tsDnsCache = { at: 0, name: null };
const TS_DNS_TTL_MS = 5 * 60_000;

/** 本机的 <host>.<tailnet>.ts.net；取不到就返回 null（没装/未登录时正常现象） */
function tailscaleDnsName() {
  const now = Date.now();
  if (now - tsDnsCache.at < TS_DNS_TTL_MS) return tsDnsCache.name;
  let name = null;
  for (const bin of TAILSCALE_BIN_CANDIDATES) {
    if (!fs.existsSync(bin)) continue;
    try {
      const out = spawnSync(bin, ["status", "--json"], { timeout: 5000, encoding: "utf8" });
      if (out.status === 0 && out.stdout) {
        const parsed = JSON.parse(out.stdout);
        const dns = parsed?.Self?.DNSName;
        if (typeof dns === "string" && dns) name = dns.replace(/\.$/, "").toLowerCase();
      }
    } catch { /* 未登录或 CLI 版本差异，忽略 */ }
    if (name) break;
  }
  tsDnsCache = { at: now, name };
  return name;
}

function accessUrls(port) {
  const urls = [];
  const seen = new Set();
  const push = (iface, scheme, host) => {
    const url = `${scheme}://${host}/`;
    if (seen.has(url)) return;
    seen.add(url);
    urls.push({ iface, url: `${url}?token=${settings.token}` });
  };
  for (const item of bindCandidates()) push(item.label, "http", `${item.address}:${port}`);
  // Funnel：公网 HTTPS 固定域名，手机零安装
  const funnelHost = tailscaleDnsName();
  if (funnelHost) push("Tailscale Funnel（公网）", "https", funnelHost);
  if (tunnelInfo.running && tunnelInfo.url) {
    push(TUNNEL_LABELS[tunnelInfo.provider] ?? "HTTPS 隧道", "https", tunnelInfo.url.replace(/^https:\/\//, ""));
  }
  // 面板配置的公网入口（自建反代 / 阿里云中转等）
  for (const entry of extraEntries()) push("公网入口", entry.scheme, entry.host);
  return urls;
}

// ---------- 鉴权：设备 cookie + 旧 token ----------

const sha256 = value => crypto.createHash("sha256").update(value).digest("hex");
const csrfFor = token => crypto.createHmac("sha256", token).update("sc-csrf-v1").digest("base64url");

function sameSecret(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(req) {
  const map = new Map();
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    map.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return map;
}

function sessionCookie(value, maxAgeSeconds) {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

function liveDevices() {
  const now = Date.now();
  return (settings.devices ?? []).filter(d => Number(d.expiresAt) > now);
}

async function saveDevices(devices) {
  settings.devices = devices;
  await pi.plugin.setSettings({ devices });
}

/** 返回 { kind: "device"|"legacy", device, rawToken } 或 null。 */
function authenticate(req, url) {
  const cookie = parseCookies(req).get(SESSION_COOKIE);
  if (cookie) {
    const hash = sha256(cookie);
    const device = liveDevices().find(d => sameSecret(d.tokenHash, hash));
    if (device) return { kind: "device", device, rawToken: cookie };
  }
  const header = req.headers.authorization ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : null;
  const token = url.searchParams.get("token") ?? bearer;
  if (typeof token === "string" && token && sameSecret(token, settings.token)) {
    return { kind: "legacy", device: null, rawToken: token };
  }
  return null;
}

/** 面板里配置的公网入口（如 47.93.179.53:8443 或 https://sc.example.com），
 *  逐条加入 Host 白名单，并在访问地址里列出。没配就是空数组。 */
function extraEntries(rawValue) {
  const raw = rawValue === undefined ? settings.extraHosts : rawValue;
  if (typeof raw !== "string" || !raw.trim()) return [];
  const out = [];
  for (const piece of raw.split(/[\s,]+/)) {
    const text = piece.trim();
    if (!text) continue;
    const match = text.match(/^(https?):\/\/(.+)$/i);
    const scheme = match ? match[1].toLowerCase() : "http";
    const host = (match ? match[2] : text).replace(/\/+$/, "").toLowerCase();
    if (host) out.push({ scheme, host });
  }
  return out;
}

// ---------- Host / Origin（DNS rebinding 防护） ----------

function allowedHosts() {
  const port = serverInfo.port ?? currentPort();
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const bind = currentBind();
  if (bind) hosts.add(`${bind}:${port}`);
  if (tunnelInfo.running && tunnelInfo.url) {
    try { hosts.add(new URL(tunnelInfo.url).host); } catch { /* ignore */ }
  }
  // Tailscale Funnel 的公网域名（走 443，Host 头不带端口）
  const funnelHost = tailscaleDnsName();
  if (funnelHost) {
    hosts.add(funnelHost);
    hosts.add(`${funnelHost}:443`);
  }
  for (const entry of extraEntries()) hosts.add(entry.host);
  return hosts;
}

/** Host 必须命中白名单；Origin（若存在）必须与之同源。 */
function sameOrigin(req) {
  const host = String(req.headers.host ?? "");
  if (!allowedHosts().has(host)) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const parsed = new URL(String(origin));
    return parsed.host === host;
  } catch {
    return false;
  }
}

// ---------- desktop.control 网关 ----------

async function invoke(operation, args = [], options = {}) {
  return pi.desktop.invoke({ operation, args, ...options });
}

async function listSessions() {
  const result = await invoke("session/list", []);
  const sessions = Array.isArray(result) ? result : result?.sessions ?? [];
  return sessions.slice(0, MAX_SESSIONS);
}

async function sessionStatus(id) {
  try {
    const result = await invoke("agent/getStatus", [id]);
    return result?.status ?? result?.state ?? result ?? null;
  } catch {
    return null;
  }
}

/** 手机端「隐藏」：纯粹是本插件侧的视图过滤，不动宿主数据，也不需要任何确认 */
function hiddenSessionList() {
  const list = settings.hiddenSessions;
  return Array.isArray(list) ? list.filter(item => item && typeof item.id === "string") : [];
}

async function stateSnapshot() {
  const sessions = await listSessions();
  const hidden = new Set(hiddenSessionList().map(item => item.id));
  const rows = [];
  for (const session of sessions) {
    const id = session.id ?? session.sessionId;
    if (!id || hidden.has(id)) continue;
    rows.push({
      id,
      title: session.title || "(未命名)",
      projectPath: session.projectPath ?? null,
      updatedAt: session.updatedAt ?? session.lastActivityAt ?? null,
      status: await sessionStatus(id),
      plans: planCache.get(id) ?? [],
    });
  }
  lastRows = rows;
  return { sessions: rows, hiddenCount: hidden.size, server: publicServerInfo(), ts: Date.now() };
}

function publicServerInfo() {
  return { running: serverInfo.running, port: serverInfo.port, bind: serverInfo.bind, error: serverInfo.error };
}

// ---------- 计划批准 ----------

function normalizePlan(plan, sessionId) {
  return {
    proposalId: String(plan.id ?? ""),
    sessionId: plan.sessionId ?? sessionId,
    turnId: String(plan.turnId ?? ""),
    toolCallId: String(plan.toolCallId ?? ""),
    title: String(plan.title ?? "Plan 检查点"),
    summary: String(plan.markdown ?? plan.summary ?? plan.description ?? ""),
    kind: plan.kind ?? "plan",
    version: typeof plan.version === "number" ? plan.version : undefined,
    expiresAt: plan.expiresAt ?? null,
  };
}

async function pendingPlans(sessionId) {
  const result = await invoke("plans/pending", [{ sessionId }]);
  const plans = result?.plans ?? [];
  return plans
    .filter(p => String(p.id ?? "") && (!p.status || p.status === "pending") &&
      (!p.expiresAt || Date.parse(p.expiresAt) > Date.now()))
    .map(p => normalizePlan(p, sessionId));
}

// ---------- 工具级单次审批 ----------

let toolApprovalsSupported = true;

/** 只暴露白名单工具，且不带命令/路径/内容。 */
function normalizeToolRequest(request, sessionId) {
  const toolName = String(request?.toolName ?? "");
  if (!TOOL_WHITELIST.has(toolName)) return null;
  return {
    requestId: String(request.requestId ?? ""),
    sessionId: request.sessionId ?? sessionId,
    turnId: String(request.turnId ?? ""),
    toolName,
  };
}

async function pendingToolRequests(sessionId) {
  if (!toolApprovalsSupported) return [];
  try {
    const result = await invoke("agent/pendingInteractive", [{ sessionId }]);
    const permissions = Array.isArray(result?.permissions) ? result.permissions : [];
    return permissions.map(item => normalizeToolRequest(item, sessionId)).filter(Boolean);
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/unknown operation|not supported|unsupported/i.test(message)) {
      toolApprovalsSupported = false;
      log("error", "tool approvals unavailable on this host", message);
    }
    return [];
  }
}

async function resolveToolRequest({ sessionId, requestId, turnId }, decision) {
  await invoke("tool/resolvePermission", [{ requestId, decision }], { confirm: true });
  log("info", `tool ${decision} -> ${sessionId}/${requestId}/${turnId}`);
}

// ---------- 轮询（计划 + 工具） ----------

async function pollPlans() {
  if (sseClients.size === 0 || lastRows.length === 0) return;
  for (const row of lastRows) {
    try {
      const plans = await pendingPlans(row.id);
      const previous = planCache.get(row.id) ?? [];
      planCache.set(row.id, plans);
      for (const plan of plans) {
        const key = `${plan.proposalId}:${plan.version ?? ""}`;
        if (notifiedPlans.has(key)) continue;
        notifiedPlans.add(key);
        broadcast({ type: "notify", kind: "plan", id: row.id, title: row.title, text: `待批准：${plan.title}`, ts: Date.now() });
        broadcast({ type: "refresh", scope: "session", id: row.id, ts: Date.now() });
      }
      if (previous.length && !plans.length) broadcast({ type: "refresh", scope: "session", id: row.id, ts: Date.now() });

      const tools = await pendingToolRequests(row.id);
      for (const tool of tools) {
        const key = `${tool.requestId}:${tool.turnId}`;
        if (notifiedTools.has(key)) continue;
        notifiedTools.add(key);
        broadcast({ type: "notify", kind: "tool", id: row.id, title: row.title, text: `待审批工具：${tool.toolName}`, ts: Date.now() });
        broadcast({ type: "refresh", scope: "session", id: row.id, ts: Date.now() });
      }
    } catch { /* 单个会话失败不影响其他 */ }
  }
}

// ---------- 截屏兜底（macOS） ----------

function captureScreen() {
  return new Promise((resolve, reject) => {
    if (process.platform !== "darwin") { reject(new Error("截屏兜底目前仅支持 macOS")); return; }
    const file = path.join(os.tmpdir(), `session-command-${crypto.randomBytes(6).toString("hex")}.jpg`);
    execFile("/usr/sbin/screencapture", ["-x", "-t", "jpg", file], { timeout: 10000 }, error => {
      if (error) {
        fs.rm(file, { force: true }, () => {});
        reject(new Error("截屏失败：请在 系统设置 → 隐私与安全性 → 屏幕录制 中授权 PI-Desktop（或终端）后重试"));
        return;
      }
      fs.readFile(file, (readError, data) => {
        fs.rm(file, { force: true }, () => {});
        if (readError) reject(new Error("读取截屏文件失败"));
        else resolve(data);
      });
    });
  });
}

// ---------- HTTP 工具 ----------

function sendJson(res, code, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", chunk => {
      data += chunk;
      if (data.length > 1024 * 1024) { reject(new Error("body too large")); req.destroy(); }
    });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch { reject(new Error("invalid JSON body")); }
    });
    req.on("error", reject);
  });
}

// 公网走 Funnel 时单次往返可达数秒，把 CSS/JS 内联进首页，
// 把「HTML → CSS → JS」三次串行往返压成一次；再配 ETag 让重复加载只回 304。
let pageCache = { stamp: "", etag: "", body: null };

function cachedPage() {
  const indexPath = path.join(WEB_DIR, "index.html");
  const cssPath = path.join(WEB_DIR, "style.css");
  const jsPath = path.join(WEB_DIR, "app.js");
  const stamp = [indexPath, cssPath, jsPath]
    .map(file => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } })
    .join(":");
  if (pageCache.stamp === stamp) return pageCache;
  const html = fs.readFileSync(indexPath, "utf8");
  const css = fs.readFileSync(cssPath, "utf8");
  const js = fs.readFileSync(jsPath, "utf8");
  const inlined = html
    .replace('<link rel="stylesheet" href="/style.css">', `<style>\n${css}\n</style>`)
    .replace('<script src="/app.js"></script>', `<script>\n${js}\n</script>`);
  const etag = `"${crypto.createHash("sha256").update(inlined).digest("hex").slice(0, 20)}"`;
  pageCache = { stamp, etag, body: Buffer.from(inlined) };
  return pageCache;
}

function serveStatic(req, res, urlPath) {
  if (urlPath === "/" || urlPath === "/index.html") {
    let page;
    try { page = cachedPage(); }
    catch (error) {
      log("error", "page build failed", String(error?.message ?? error));
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("page build failed");
      return;
    }
    if (req.headers["if-none-match"] === page.etag) {
      res.writeHead(304, { ETag: page.etag, "Cache-Control": "no-cache" });
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": page.body.length,
      "Cache-Control": "no-cache",
      ETag: page.etag,
    });
    res.end(page.body);
    return;
  }
  const rel = urlPath.replace(/^\/+/, "");
  const file = path.normalize(path.join(WEB_DIR, rel));
  if (!file.startsWith(WEB_DIR + path.sep)) {
    res.writeHead(403); res.end("forbidden"); return;
  }
  fs.readFile(file, (error, data) => {
    if (error) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  });
}

function broadcast(event) {
  const text = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) {
    try { res.write(text); } catch { sseClients.delete(res); }
  }
}

function handleSse(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(`data: ${JSON.stringify({ type: "hello", ts: Date.now() })}\n\n`);
  sseClients.add(res);
  const heartbeat = setInterval(() => {
    try { res.write(": hb\n\n"); } catch { /* closed */ }
  }, 25000);
  req.on("close", () => { clearInterval(heartbeat); sseClients.delete(res); });
}

// ---------- 配对 ----------

function newPairingCode() {
  const value = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  pairingCode = { value, expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 };
  log("info", "pairing code issued (5min)");
  return { code: value, expiresAt: pairingCode.expiresAt };
}

function pairingState() {
  if (!pairingCode) return { open: false };
  if (pairingCode.expiresAt <= Date.now()) { pairingCode = null; return { open: false }; }
  return { open: true, expiresAt: pairingCode.expiresAt, remaining: Math.max(0, pairingCode.expiresAt - Date.now()) };
}

async function revokeDevice(id) {
  const devices = liveDevices().filter(d => d.id !== id);
  await saveDevices(devices);
  log("info", `device revoked: ${id}`);
  return deviceList();
}

function deviceList() {
  return liveDevices().map(d => ({
    id: d.id,
    label: d.label,
    lastActiveAt: d.lastActiveAt,
    expiresAt: d.expiresAt,
    toolApprovals: d.toolApprovals === true,
  }));
}

async function pairDevice(req, res, body) {
  const state = pairingState();
  if (!state.open) { sendJson(res, 403, { error: "PAIRING_CLOSED", message: "配对码不存在或已过期，请在桌面重新生成" }); return; }
  const supplied = typeof body.code === "string" ? body.code.trim() : "";
  if (!sameSecret(pairingCode.value, supplied)) {
    pairingCode.attempts += 1;
    if (pairingCode.attempts >= CODE_ATTEMPTS) {
      pairingCode = null;
      sendJson(res, 403, { error: "PAIRING_FAILED", message: "失败次数过多，配对码已作废" });
      return;
    }
    sendJson(res, 403, { error: "PAIRING_FAILED", message: "配对码不正确" });
    return;
  }
  if (liveDevices().length >= MAX_DEVICES) {
    sendJson(res, 403, { error: "DEVICE_LIMIT", message: `设备数已达上限 ${MAX_DEVICES}` });
    return;
  }
  const token = crypto.randomBytes(32).toString("base64url");
  const now = Date.now();
  const label = (typeof body.label === "string" && body.label.trim() ? body.label.trim() : "手机").slice(0, LABEL_MAX);
  const device = {
    id: crypto.randomUUID(),
    label,
    lastActiveAt: now,
    tokenHash: sha256(token),
    expiresAt: now + DEVICE_TTL_MS,
    toolApprovals: false,
  };
  await saveDevices([...liveDevices(), device]);
  pairingCode = null; // 用掉即废
  log("info", `device paired: ${device.label}`);
  sendJson(res, 200, { ok: true, deviceId: device.id, label }, {
    "Set-Cookie": sessionCookie(token, Math.floor(DEVICE_TTL_MS / 1000)),
  });
}

// ---------- API ----------

async function handleApi(req, res, url) {
  // 配对是唯一不需要既有凭据的入口（码本身即凭据）
  if (req.method === "POST" && url.pathname === "/api/pair") {
    let body;
    try { body = await readBody(req); }
    catch (error) { sendJson(res, 400, { error: String(error.message) }); return; }
    await pairDevice(req, res, body);
    return;
  }

  const auth = authenticate(req, url);
  if (!auth) { sendJson(res, 401, { error: "unauthorized" }); return; }

  const isMutation = req.method !== "GET";
  const deviceAllowed = auth.kind === "device" && auth.device?.toolApprovals === true;

  // CSRF：cookie 会话的 mutation 必须带正确头；旧 token 过渡期豁免
  if (isMutation && auth.kind === "device") {
    const supplied = String(req.headers[CSRF_HEADER] ?? "");
    if (!supplied || !sameSecret(csrfFor(auth.rawToken), supplied)) {
      sendJson(res, 403, { error: "CSRF", message: "缺少或错误的 X-CSRF-Token" });
      return;
    }
  }

  if (req.method === "GET" && url.pathname === "/api/session-info") {
    const expiresAt = auth.device ? Number(auth.device.expiresAt) : null;
    sendJson(res, 200, {
      csrf: csrfFor(auth.rawToken),
      kind: auth.kind,
      deviceId: auth.device?.id ?? null,
      label: auth.device?.label ?? "旧 token 链接",
      toolApprovals: deviceAllowed,
      expiresAt,
      validDays: expiresAt ? Math.max(0, Math.ceil((expiresAt - Date.now()) / 86_400_000)) : null,
    });
    return;
  }

  // 续期：把当前设备的到期时间推后一个完整周期，并重新下发同值 cookie
  if (req.method === "POST" && url.pathname === "/api/device/renew") {
    if (auth.kind !== "device" || !auth.device) {
      sendJson(res, 400, { error: "当前是旧 token 链接，没有可续期的配对记录" });
      return;
    }
    const now = Date.now();
    const devices = (settings.devices ?? []).map(device =>
      device.id === auth.device.id ? { ...device, expiresAt: now + DEVICE_TTL_MS, lastActiveAt: now } : device);
    await saveDevices(devices);
    const renewed = devices.find(device => device.id === auth.device.id);
    log("info", `device renewed: ${auth.device.label}`);
    sendJson(res, 200, {
      ok: true,
      expiresAt: renewed?.expiresAt ?? null,
      validDays: renewed ? Math.ceil((renewed.expiresAt - Date.now()) / 86_400_000) : null,
    }, { "Set-Cookie": sessionCookie(auth.rawToken, Math.floor(DEVICE_TTL_MS / 1000)) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/events") { handleSse(req, res); return; }

  if (req.method === "GET" && url.pathname === "/api/state") {
    try { sendJson(res, 200, await stateSnapshot()); }
    catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/session") {
    const id = url.searchParams.get("id");
    if (!id) { sendJson(res, 400, { error: "missing id" }); return; }
    const before = url.searchParams.get("before");
    const args = { id, messageLimit: 60, contentLimit: 16000 };
    if (before) args.messageBefore = Number(before);
    try {
      const result = await invoke("session/get", [args]);
      const payload = result ?? {};
      // 附带实时回合状态：手机端要据此判断「在跑 / 空闲」，否则看不出是否卡住
      if (payload.session) payload.session.status = await sessionStatus(id);
      sendJson(res, 200, payload);
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  // 手机上传：原始字节流落盘，返回宿主附件结构需要的 path
  if (req.method === "POST" && url.pathname === "/api/upload") {
    let name = "file";
    try { name = decodeURIComponent(String(req.headers["x-file-name"] ?? "file")); } catch { /* 保留原名 */ }
    name = path.basename(name).replace(/[\u0000-\u001f]/g, "").slice(0, 120) || "file";
    const mimeType = String(req.headers["content-type"] ?? "application/octet-stream").toLowerCase().slice(0, 120);
    const ext = (path.extname(name).match(/^\.[a-z0-9]{1,10}$/i) ?? [""])[0].toLowerCase();
    // 宿主只接受会话目录内的附件路径，所以落到该会话的 scratch 目录
    const sessionId = url.searchParams.get("id") ?? String(req.headers["x-session-id"] ?? "");
    if (!sessionId) { req.resume(); sendJson(res, 400, { error: "missing session id" }); return; }
    const scratch = await sessionScratchDir(sessionId);
    if (!scratch) { req.resume(); sendJson(res, 502, { error: "无法获取会话 scratch 目录" }); return; }
    const dir = path.join(scratch, "session-command-uploads");
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 写文件时再报错 */ }
    const target = path.join(dir, `${crypto.randomUUID()}${ext}`);
    const out = fs.createWriteStream(target);
    let size = 0;
    let failed = false;
    req.on("data", chunk => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_UPLOAD_BYTES) {
        failed = true;
        out.destroy();
        fs.unlink(target, () => {});
        sendJson(res, 413, { error: `文件超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB 上限` });
        req.destroy();
        return;
      }
      out.write(chunk);
    });
    req.on("end", () => {
      if (failed) return;
      out.end(() => {
        uploadedFiles.add(target);
        if (uploadedFiles.size > 500) uploadedFiles.delete(uploadedFiles.values().next().value);
        sendJson(res, 200, {
          ok: true,
          attachment: {
            path: target,
            name,
            kind: mimeType.startsWith("image/") ? "image" : "file",
            mimeType,
            size,
          },
        });
      });
    });
    req.on("error", () => {
      if (failed) return;
      failed = true;
      out.destroy();
      try { sendJson(res, 400, { error: "上传中断" }); } catch { /* already closed */ }
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/prompt") {
    let body;
    try { body = await readBody(req); }
    catch (error) { sendJson(res, 400, { error: String(error.message) }); return; }
    const id = typeof body.id === "string" ? body.id : "";
    const content = typeof body.content === "string" ? body.content.trim() : "";
    // 附件：只接受本插件上传目录下的文件，避免变成任意文件读取
    const attachments = [];
    if (Array.isArray(body.attachments)) {
      for (const item of body.attachments.slice(0, 6)) {
        if (!item || typeof item.path !== "string") continue;
        const resolved = path.resolve(item.path);
        // 只放行本进程刚上传过的文件，避免把任意路径递给宿主
        if (!uploadedFiles.has(resolved)) continue;
        attachments.push({
          path: resolved,
          name: typeof item.name === "string" ? item.name.slice(0, 120) : path.basename(resolved),
          kind: item.kind === "image" ? "image" : "file",
          ...(typeof item.mimeType === "string" ? { mimeType: item.mimeType.slice(0, 120) } : {}),
          ...(typeof item.size === "number" ? { size: item.size } : {}),
        });
      }
    }
    if (!id || (!content && !attachments.length)) { sendJson(res, 400, { error: "missing id/content" }); return; }
    if (content.length > MAX_PROMPT_CHARS) { sendJson(res, 400, { error: "content too long" }); return; }

    // 幂等：同一 key 只真正下发一次（手机网络差时连点两次不会发两条）
    const key = String(req.headers["idempotency-key"] ?? "").trim();
    if (key && idempotency.has(key)) {
      const entry = idempotency.get(key);
      if (entry.expiresAt > Date.now()) {
        try { sendJson(res, 200, await entry.promise); }
        catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
        return;
      }
      idempotency.delete(key);
    }

    const task = (async () => {
      const request = { sessionId: id, content };
      if (attachments.length) request.attachments = attachments;
      const result = await invoke("agent/prompt", [request]);
      log("info", `prompt -> ${id} (${content.length} chars)`);
      broadcast({ type: "refresh", scope: "session", id, ts: Date.now() });
      return { ok: true, turnId: result?.turnId ?? null };
    })();

    if (key) {
      idempotency.set(key, { promise: task, expiresAt: Date.now() + IDEMPOTENCY_TTL_MS });
      if (idempotency.size > IDEMPOTENCY_MAX) {
        const oldest = idempotency.keys().next().value;
        idempotency.delete(oldest);
      }
      task.catch(() => idempotency.delete(key));
    }

    try { sendJson(res, 200, await task); }
    catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/abort") {
    let body;
    try { body = await readBody(req); }
    catch (error) { sendJson(res, 400, { error: String(error.message) }); return; }
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) { sendJson(res, 400, { error: "missing id" }); return; }
    try {
      await invoke("agent/abort", [{ sessionId: id }]);
      log("info", `abort -> ${id}`);
      broadcast({ type: "refresh", scope: "session", id, ts: Date.now() });
      sendJson(res, 200, { ok: true });
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/plans") {
    const id = url.searchParams.get("id");
    if (!id) { sendJson(res, 400, { error: "missing id" }); return; }
    try {
      const plans = await pendingPlans(id);
      planCache.set(id, plans);
      sendJson(res, 200, { plans });
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/plan/resolve") {
    let body;
    try { body = await readBody(req); }
    catch (error) { sendJson(res, 400, { error: String(error.message) }); return; }
    const { id, proposalId, action } = body;
    if (!id || !proposalId || !["approve", "reject"].includes(action)) {
      sendJson(res, 400, { error: "missing id/proposalId/action" }); return;
    }
    try {
      await invoke("plans/resolve", [{
        proposalId: String(proposalId),
        sessionId: id,
        turnId: String(body.turnId ?? ""),
        toolCallId: String(body.toolCallId ?? ""),
        action,
        ...(action === "approve" ? { targetPermissionMode: "ask" } : {}),
        ...(typeof body.version === "number" ? { version: body.version } : {}),
      }]);
      log("info", `plan ${action} -> ${id}/${proposalId}`);
      const plans = (planCache.get(id) ?? []).filter(p => p.proposalId !== String(proposalId));
      planCache.set(id, plans);
      broadcast({ type: "refresh", scope: "session", id, ts: Date.now() });
      sendJson(res, 200, { ok: true });
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  // ---------- 工具审批 ----------
  if (req.method === "GET" && url.pathname === "/api/tools/pending") {
    const id = url.searchParams.get("id");
    if (!id) { sendJson(res, 400, { error: "missing id" }); return; }
    if (!deviceAllowed) { sendJson(res, 200, { tools: [], enabled: false }); return; }
    const tools = await pendingToolRequests(id);
    sendJson(res, 200, { tools, enabled: true, supported: toolApprovalsSupported });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tool/resolve") {
    let body;
    try { body = await readBody(req); }
    catch (error) { sendJson(res, 400, { error: String(error.message) }); return; }
    const sessionId = typeof body.id === "string" ? body.id : "";
    const requestId = typeof body.requestId === "string" ? body.requestId : "";
    const turnId = String(body.turnId ?? "");
    const decision = body.decision;
    if (!sessionId || !requestId || !["allow-once", "deny"].includes(decision)) {
      sendJson(res, 400, { error: "missing id/requestId/decision" }); return;
    }
    if (!deviceAllowed) { sendJson(res, 403, { error: "TOOL_APPROVALS_DISABLED", message: "该设备未开启工具审批" }); return; }
    const pending = await pendingToolRequests(sessionId);
    if (!pending.some(item => item.requestId === requestId)) {
      sendJson(res, 409, { error: "STALE", message: "该审批请求已失效" }); return;
    }
    try {
      await resolveToolRequest({ sessionId, requestId, turnId }, decision);
      broadcast({ type: "refresh", scope: "session", id: sessionId, ts: Date.now() });
      sendJson(res, 200, { ok: true });
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/screenshot") {
    try {
      const data = await captureScreen();
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store" });
      res.end(data);
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/models") {
    try { sendJson(res, 200, { models: await listModelChoices() }); }
    catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  // 手机端用这个：session/create 是 write 级，不触发桌面确认，代价是新会话不带历史。
  // 隐藏/恢复：只影响手机端列表，不删除、不改动会话本身
  if (req.method === "POST" && url.pathname === "/api/hidden") {
    let body;
    try { body = await readBody(req); }
    catch (error) { sendJson(res, 400, { error: String(error.message) }); return; }
    const current = hiddenSessionList();
    let next;
    if (body.restoreAll === true) {
      next = [];
    } else if (typeof body.id === "string" && body.id) {
      if (body.hidden === false) {
        next = current.filter(item => item.id !== body.id);
      } else {
        const title = lastRows.find(row => row.id === body.id)?.title ?? "会话";
        next = [...current.filter(item => item.id !== body.id), { id: body.id, title }];
      }
    } else {
      sendJson(res, 400, { error: "missing id 或 restoreAll" });
      return;
    }
    await pi.plugin.setSettings({ hiddenSessions: next });
    await refreshSettings();
    broadcast({ type: "refresh", scope: "list", ts: Date.now() });
    sendJson(res, 200, { ok: true, hiddenCount: next.length });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/projects") {
    try { sendJson(res, 200, { projects: await listProjectChoices() }); }
    catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  // 新建/切换项目：宿主按路径确定活动项目（session/create 的 projectId 会被忽略）
  if (req.method === "POST" && url.pathname === "/api/project") {
    let body;
    try { body = await readBody(req); }
    catch (error) { sendJson(res, 400, { error: String(error.message) }); return; }
    const projectPath = typeof body.path === "string" ? body.path.trim() : "";
    if (!projectPath || !projectPath.startsWith("/")) {
      sendJson(res, 400, { error: "需要 Mac 上的绝对路径，例如 /Users/you/project" });
      return;
    }
    try {
      await invoke("project/set", [projectPath]);
      log("info", `project set -> ${projectPath}`);
      broadcast({ type: "refresh", scope: "list", ts: Date.now() });
      sendJson(res, 200, { ok: true, projects: await listProjectChoices() });
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/new-session") {
    let body;
    try { body = await readBody(req); }
    catch (error) { sendJson(res, 400, { error: String(error.message) }); return; }
    const input = { mode: "agent" };
    if (typeof body.title === "string" && body.title.trim()) input.title = body.title.trim().slice(0, 80);
    if (typeof body.providerId === "string" && body.providerId) input.providerId = body.providerId;
    if (typeof body.modelId === "string" && body.modelId) input.modelId = body.modelId;
    if (typeof body.thinkingLevel === "string" && body.thinkingLevel) input.thinkingLevel = body.thinkingLevel;
    try {
      const result = await invoke("session/create", [input]);
      const created = result?.session ?? null;
      // 宿主不会按 projectId / 活动项目绑定，必须显式把会话移入目标项目
      if (created?.id && typeof body.projectPath === "string" && body.projectPath) {
        try {
          const moved = await invoke("session/moveProject", [{ sessionId: created.id, projectPath: body.projectPath }]);
          created.projectPath = moved?.session?.projectPath ?? body.projectPath;
        } catch (error) {
          log("error", "session/moveProject failed", String(error?.message ?? error));
        }
      }
      log("info", `new session with model ${input.modelId ?? "(默认)"} -> ${created?.projectPath ?? "(无项目)"}`);
      broadcast({ type: "refresh", scope: "list", ts: Date.now() });
      sendJson(res, 200, { ok: true, session: created });
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/model") {
    let body;
    try { body = await readBody(req); }
    catch (error) { sendJson(res, 400, { error: String(error.message) }); return; }
    const id = typeof body.id === "string" ? body.id : "";
    const config = {};
    if (typeof body.providerId === "string" && body.providerId) config.providerId = body.providerId;
    if (typeof body.modelId === "string" && body.modelId) config.modelId = body.modelId;
    if (typeof body.thinkingLevel === "string" && body.thinkingLevel) config.thinkingLevel = body.thinkingLevel;
    if (!id) { sendJson(res, 400, { error: "missing id" }); return; }
    if (!Object.keys(config).length) { sendJson(res, 400, { error: "missing model fields" }); return; }
    try {
      // 宿主会在回合进行中拒绝模型变更，这里把原始报错透回给手机
      // 控制器要求 [sessionId, config]，且 config.mode 必填——用会话当前模式透传。
      // confirm 是调用方确认位，放在 invoke 的 options 上（不是参数里）。
      const current = await invoke("session/get", [{ id, messageLimit: 1, contentLimit: 0 }]);
      const mode = current?.session?.mode ?? "agent";
      const result = await invoke("session/configure", [id, { mode, ...config }], { confirm: true });
      log("info", `model -> ${id} ${JSON.stringify(config)}`);
      broadcast({ type: "refresh", scope: "session", id, ts: Date.now() });
      sendJson(res, 200, { ok: true, session: result?.session ?? null });
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }
  sendJson(res, 404, { error: "not found" });
}
// ---------- 服务生命周期 ----------

async function startServer() {
  if (server) return;
  const port = currentPort();
  const bind = currentBind();
  const instance = http.createServer((req, res) => {
    // DNS rebinding 防护：全站（含静态页）先过 Host/Origin
    if (!sameOrigin(req)) {
      sendJson(res, 403, { error: "FORBIDDEN_ORIGIN", message: `不允许的 Host/Origin：${req.headers.host ?? ""}` });
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      handleApi(req, res, url).catch(error => {
        log("error", "api handler failed", String(error?.message ?? error));
        try { sendJson(res, 500, { error: "internal" }); } catch { /* closed */ }
      });
      return;
    }
    serveStatic(req, res, url.pathname);
  });
  await new Promise((resolve, reject) => {
    instance.once("error", reject);
    instance.listen(port, bind, resolve);
  });
  server = instance;
  serverInfo = { running: true, port, bind, error: null };
  tickTimer = setInterval(() => broadcast({ type: "tick", ts: Date.now() }), 3000);
  planTimer = setInterval(() => { pollPlans().catch(() => {}); }, PLAN_POLL_MS);
  log("info", `listening on ${bind}:${port}`);
}

async function stopServer() {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  if (planTimer) { clearInterval(planTimer); planTimer = null; }
  for (const res of sseClients) { try { res.end(); } catch { /* closed */ } }
  sseClients.clear();
  const instance = server;
  server = null;
  serverInfo = { running: false, port: null, bind: null, error: null };
  if (instance) await new Promise(resolve => instance.close(resolve));
}

async function restartServer() {
  const tunnelWasOn = tunnelInfo.enabled;
  stopTunnel();
  await stopServer();
  try { await startServer(); }
  catch (error) {
    serverInfo = { running: false, port: null, bind: null, error: String(error?.message ?? error) };
    log("error", "start failed", serverInfo.error);
    throw error;
  }
  if (tunnelWasOn) {
    try { await startTunnel(); }
    catch (error) { log("error", "tunnel restart failed", String(error?.message ?? error)); }
  }
}

// ---------- 公网入口：多隧道后端（Cloudflare / localhost.run / pinggy） ----------
// Cloudflare 免账号 quick tunnel 会被限流（实测 429），所以这里把 SSH 隧道做成正式的降级链：
// auto 模式按 cloudflare → localhost.run → pinggy 依次尝试，任一成功即停。

const CLOUDFLARED_CANDIDATES = [
  "/opt/homebrew/bin/cloudflared",
  "/usr/local/bin/cloudflared",
  "/usr/bin/cloudflared",
];
const SSH_CANDIDATES = ["/usr/bin/ssh", "/opt/homebrew/bin/ssh", "/usr/local/bin/ssh"];

const TUNNEL_LABELS = {
  auto: "自动（依次尝试）",
  cloudflare: "Cloudflare Tunnel",
  localhostrun: "localhost.run（SSH）",
  pinggy: "pinggy.io（SSH）",
};
const TUNNEL_AUTO_ORDER = ["cloudflare", "localhostrun", "pinggy"];

let tunnelProc = null;
let tunnelInfo = { enabled: false, running: false, url: null, error: null, provider: null };

function cloudflaredPath() {
  for (const candidate of CLOUDFLARED_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function sshPath() {
  for (const candidate of SSH_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** 历史设置里没有 tunnelProvider 时按 auto 处理 */
function tunnelProviderId() {
  const id = settings.tunnelProvider;
  return typeof id === "string" && TUNNEL_LABELS[id] ? id : "auto";
}

function tunnelReady(id) {
  if (id === "cloudflare") return Boolean(cloudflaredPath());
  if (id === "localhostrun" || id === "pinggy") return Boolean(sshPath());
  return true;
}

function tunnelPublic() {
  return {
    ...tunnelInfo,
    provider: tunnelInfo.provider ?? tunnelProviderId(),
    selected: tunnelProviderId(),
    installed: Boolean(cloudflaredPath()),
    ssh: Boolean(sshPath()),
    providers: Object.keys(TUNNEL_LABELS).map(id => ({
      id,
      label: TUNNEL_LABELS[id],
      ready: tunnelReady(id),
    })),
  };
}

function stopTunnel() {
  const proc = tunnelProc;
  tunnelProc = null;
  tunnelInfo = { ...tunnelInfo, enabled: tunnelInfo.enabled, running: false, url: null, error: null };
  if (proc) { try { proc.kill("SIGTERM"); } catch { /* already dead */ } }
}

// localhost.run / pinggy 的输出带 ANSI 颜色码，URL 可能被转义序列打断，先剥掉
const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;

/** 每种后端的可执行文件、参数与 URL 识别规则 */
function tunnelSpec(provider, targetHost, port) {
  if (provider === "cloudflare") {
    const bin = cloudflaredPath();
    if (!bin) throw new Error("未安装 cloudflared：请先在终端执行 brew install cloudflared");
    return {
      bin,
      args: ["tunnel", "--url", `http://${targetHost}:${port}`, "--no-autoupdate"],
      pattern: /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/,
    };
  }
  const bin = sshPath();
  if (!bin) throw new Error("未找到 ssh 可执行文件");
  const base = [
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "UserKnownHostsFile=/dev/null",
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
  ];
  if (provider === "localhostrun") {
    return {
      bin,
      args: [...base, "-R", `80:${targetHost}:${port}`, "nokey@localhost.run"],
      pattern: /https:\/\/(?!admin\.)[a-z0-9-]+\.(?:app\.)?lhr\.life/,
    };
  }
  return {
    bin,
    args: [...base, "-p", "443", "-R", `0:${targetHost}:${port}`, "a.pinggy.io"],
    pattern: /https:\/\/[a-z0-9-]+\.(?:free\.)?pinggy\.(?:link|online)/,
  };
}

async function launchTunnel(provider) {
  if (tunnelProc) return;
  if (!serverInfo.running) throw new Error("本地服务未运行，无法启动隧道");
  // 隧道 target 跟随实际绑定地址（绝不写死，也绝不 0.0.0.0）
  const targetHost = serverInfo.bind ?? "127.0.0.1";
  const spec = tunnelSpec(provider, targetHost, serverInfo.port);
  tunnelInfo = { enabled: true, running: false, url: null, error: null, provider };
  const proc = spawn(spec.bin, spec.args, { stdio: ["ignore", "pipe", "pipe"] });
  tunnelProc = proc;
  let output = "";
  const onData = chunk => {
    output = (output + chunk.toString()).replace(ANSI_PATTERN, "");
    if (output.length > 65536) output = output.slice(-32768);
    const match = output.match(spec.pattern);
    if (match && tunnelProc === proc && !tunnelInfo.url) {
      tunnelInfo = { enabled: true, running: true, url: match[0], error: null, provider };
      log("info", `tunnel up (${provider}): ${match[0]}`);
    }
  };
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);
  proc.on("error", error => {
    if (tunnelProc !== proc) return;
    tunnelProc = null;
    tunnelInfo = { enabled: true, running: false, url: null, provider, error: String(error?.message ?? error) };
  });
  proc.on("exit", code => {
    if (tunnelProc !== proc) return;
    tunnelProc = null;
    const hadUrl = Boolean(tunnelInfo.url);
    const label = TUNNEL_LABELS[provider] ?? provider;
    tunnelInfo = {
      enabled: true,
      running: false,
      url: null,
      provider,
      error: hadUrl ? `${label} 隧道已退出，可重新开启` : `${label} 退出（code ${code}），请检查网络后重试`,
    };
    log("error", "tunnel exited", { provider, code });
  });
  const deadline = Date.now() + 25000;
  while (!tunnelInfo.url && tunnelProc === proc && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  if (!tunnelInfo.url) {
    const reason = tunnelInfo.error ?? `${TUNNEL_LABELS[provider] ?? provider} 等待 URL 超时`;
    stopTunnel();
    throw new Error(reason);
  }
}

/** forced 为空时用设置里的 provider；auto 会逐级降级，任一成功即返回 */
async function startTunnel(forced) {
  const requested = forced && TUNNEL_LABELS[forced] ? forced : tunnelProviderId();
  const order = requested === "auto" ? TUNNEL_AUTO_ORDER : [requested];
  const failures = [];
  for (const provider of order) {
    try {
      await launchTunnel(provider);
      return tunnelPublic();
    } catch (error) {
      const message = String(error?.message ?? error);
      failures.push(`${TUNNEL_LABELS[provider] ?? provider}：${message}`);
      log("error", `tunnel failed: ${provider}`, message);
    }
  }
  tunnelInfo = { enabled: true, running: false, url: null, provider: requested, error: failures.join("；") };
  throw new Error(tunnelInfo.error);
}

// ---------- 网络解锁：/etc/resolver 按域名分流（安全版） ----------
// 只为被屏蔽域名写 resolver 规则指向公共 DNS，系统 DNS 不动、无常驻进程、删文件即还原。

const NETFIX_DIR = path.join(__dirname, "netfix");
const NETFIX_DOMAINS = ["trycloudflare.com", "argotunnel.com", "cftunnel.com", "tailscale.com", "localhost.run", "pinggy.io"];
const NETFIX_MARKER = "# session-command-netfix";

function nodeBinPath() {
  const candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function netfixInstalled() {
  return NETFIX_DOMAINS.some(domain => {
    try {
      return fs.readFileSync(`/etc/resolver/${domain}`, "utf8").includes(NETFIX_MARKER);
    } catch { return false; }
  });
}

async function netfixResolves() {
  const dns = require("node:dns");
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 4000);
    dns.lookup("api.trycloudflare.com", { family: 4 }, error => {
      clearTimeout(timer);
      resolve(!error);
    });
  });
}

async function netfixStatus() {
  const installed = netfixInstalled();
  const resolves = installed ? await netfixResolves() : false;
  return { installed, active: installed && resolves, mode: "resolver", nodeBin: nodeBinPath() };
}

function runPrivileged(scriptPath, scriptArgs) {
  const quoted = [scriptPath, ...scriptArgs].map(p => `'${String(p).replace(/'/g, "'\\''")}'`).join(" ");
  const appleScript = `do shell script "/bin/bash ${quoted}" with administrator privileges`;
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/osascript", ["-e", appleScript], { timeout: 180000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim() || "授权执行失败"));
      else resolve(String(stdout).trim());
    });
  });
}

async function netfixSetup() {
  const output = await runPrivileged(path.join(NETFIX_DIR, "dns-setup.sh"), []);
  log("info", "netfix setup done", output);
  return { ...(await netfixStatus()), output };
}

async function netfixTeardown() {
  const output = await runPrivileged(path.join(NETFIX_DIR, "dns-teardown.sh"), []);
  log("info", "netfix teardown done", output);
  return { ...(await netfixStatus()), output };
}

// ---------- 底层依赖自动安装 ----------

let depsInstalling = false;
let depsLastOutput = "";

function depsStatus() {
  return {
    node: Boolean(nodeBinPath()),
    cloudflared: Boolean(cloudflaredPath()),
    ssh: Boolean(sshPath()),
    brew: fs.existsSync("/opt/homebrew/bin/brew") || fs.existsSync("/usr/local/bin/brew"),
    installing: depsInstalling,
    lastOutput: depsLastOutput,
  };
}

// ---------- 模型列表 / 切换 ----------

/** providers/listModels 的返回形态随宿主版本不同，这里统一抹平成扁平列表 */
function normalizeModelList(raw) {
  const out = [];
  const seen = new Set();
  const add = (providerId, providerName, model) => {
    if (!model || typeof model !== "object") return;
    const id = model.id ?? model.modelId ?? model.value;
    if (typeof id !== "string" || !id) return;
    const pid = model.providerId ?? providerId ?? null;
    const key = `${pid ?? ""}|${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    const thinking = model.supportedThinkingLevels ?? model.thinkingLevels ?? [];
    out.push({
      providerId: pid,
      providerName: model.providerName ?? providerName ?? null,
      id,
      name: model.name ?? model.displayName ?? model.label ?? id,
      thinkingLevels: Array.isArray(thinking) ? thinking : [],
    });
  };
  const providers = Array.isArray(raw) ? raw : (raw?.providers ?? []);
  for (const provider of providers) {
    const models = provider?.models ?? provider?.items ?? [];
    for (const model of models) add(provider?.id ?? provider?.providerId, provider?.name ?? provider?.label, model);
  }
  for (const model of raw?.models ?? raw?.items ?? []) add(model?.providerId, model?.providerName, model);
  return out;
}

/** 手机端可选的项目列表（宿主 records 形如 { projectId, name, primaryPath, roots:[{path}] }） */
async function listProjectChoices() {
  const result = await invoke("project/list", [{}]);
  const projects = Array.isArray(result) ? result : (result?.projects ?? []);
  return projects
    .filter(Boolean)
    .map(project => {
      const path = project.primaryPath ?? project.path ?? null;
      const name = project.name
        ?? (path ? path.split("/").filter(Boolean).pop() : null)
        ?? "项目";
      return {
        id: project.projectId ?? project.id ?? null,
        name,
        path,
        roots: (project.roots ?? []).map(root => root?.path).filter(Boolean),
      };
    })
    .filter(project => Boolean(project.path));
}

/** 已配置服务商 → 各自的模型绑定；这才是用户真能切过去的集合 */
function normalizeProviderModels(raw) {
  const providers = Array.isArray(raw) ? raw : (raw?.providers ?? []);
  const out = [];
  for (const provider of providers) {
    if (!provider || provider.enabled === false) continue;
    const pid = provider.id ?? provider.providerId ?? null;
    const pname = provider.name ?? provider.label ?? null;
    const bindings = Array.isArray(provider.models) ? provider.models : [];
    if (bindings.length) {
      out.push(...normalizeModelList({ providers: [{ id: pid, name: pname, models: bindings }] }));
    } else if (typeof provider.modelId === "string" && provider.modelId) {
      // 老结构：只存了一个默认模型 id
      out.push(...normalizeModelList({ providers: [{ id: pid, name: pname, models: [{ id: provider.modelId }] }] }));
    }
  }
  return out;
}

async function listModelChoices() {
  // 优先「已配置的服务商」；providers/listModels 返回的是全量目录，只作退路
  for (const args of [[{}], []]) {
    try {
      const list = normalizeProviderModels(await invoke("providers/list", args));
      if (list.length) return list;
    } catch (error) {
      log("error", "providers/list failed", String(error?.message ?? error));
    }
  }
  for (const args of [[{}], []]) {
    try {
      const models = normalizeModelList(await invoke("providers/listModels", args));
      if (models.length) return models;
    } catch (error) {
      log("error", "providers/listModels failed", String(error?.message ?? error));
    }
  }
  return [];
}

function depsInstall() {
  if (depsInstalling) return depsStatus();
  depsInstalling = true;
  depsLastOutput = "";
  const child = spawn("/bin/bash", [path.join(NETFIX_DIR, "install-deps.sh")], { stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", c => { depsLastOutput += c.toString(); });
  child.stderr.on("data", c => { depsLastOutput += c.toString(); });
  child.on("close", code => {
    depsInstalling = false;
    depsLastOutput += `\n[exit ${code}]`;
    log("info", `deps install finished (code ${code})`);
  });
  child.on("error", error => { depsInstalling = false; depsLastOutput += String(error.message); });
  return depsStatus();
}

// ---------- 宿主事件 → SSE ----------

function onTurnEnded(event) {
  const id = event?.sessionId ?? null;
  const row = lastRows.find(r => r.id === id);
  broadcast({ type: "refresh", scope: "session", id, ts: Date.now() });
  broadcast({ type: "notify", kind: "turn-ended", id, title: row?.title ?? "会话", text: "任务回合已结束", ts: Date.now() });
}

// ---------- 面板通信 ----------

async function onPanelInvoke(channel, payload = {}) {
  if (channel === "session-command.status") {
    return {
      ...publicServerInfo(),
      urls: serverInfo.running ? accessUrls(serverInfo.port) : [],
      token: settings.token,
      bind: settings.bind ?? "localhost",
      bindCandidates: bindCandidates(),
      port: currentPort(),
      tailscaleIp: tailscaleIp(),
      funnelHost: tailscaleDnsName(),
      extraHosts: settings.extraHosts ?? "",
      tunnel: tunnelPublic(),
      netfix: await netfixStatus(),
      deps: depsStatus(),
      pairing: pairingState(),
      devices: deviceList(),
      toolApprovalsSupported,
    };
  }
  if (channel === "session-command.save") {
    const patch = {};
    if (payload.port !== undefined) {
      const port = Number(payload.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口必须是 1-65535 的整数");
      patch.port = port;
    }
    if (payload.bind !== undefined) {
      const value = String(payload.bind);
      const valid = value === "localhost" || value === "tailscale" || /^address:\d{1,3}(\.\d{1,3}){3}$/.test(value);
      if (!valid) throw new Error("bind 取值非法（必须 localhost / tailscale / address:<IP>）");
      patch.bind = value;
    }
    if (payload.extraHosts !== undefined) {
      const value = String(payload.extraHosts);
      // 每项形如 host:port 或 https://host[/path]；逐项校验，避免把任意字符串塞进 Host 白名单
      for (const entry of extraEntries(value)) {
        if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(entry.host)) {
          throw new Error(`公网入口格式非法：${entry.host}（应形如 1.2.3.4:8443 或 https://sc.example.com）`);
        }
      }
      patch.extraHosts = value.trim();
    }
    await pi.plugin.setSettings(patch);
    await refreshSettings();
    await restartServer();
    return { ...publicServerInfo(), urls: serverInfo.running ? accessUrls(serverInfo.port) : [] };
  }
  if (channel === "session-command.rotateToken") {
    // 只轮换 legacy token；已配对设备不受影响
    const token = crypto.randomBytes(16).toString("hex");
    await pi.plugin.setSettings({ token });
    await refreshSettings();
    return { token, devices: deviceList() };
  }
  if (channel === "session-command.pairing") {
    if (payload.action === "new") return newPairingCode();
    if (payload.action === "state") return pairingState();
    if (payload.action === "cancel") { pairingCode = null; return pairingState(); }
    throw new Error("action 取值非法");
  }
  if (channel === "session-command.devices") {
    if (payload.action === "revoke") {
      if (typeof payload.id !== "string" || !payload.id) throw new Error("缺少 id");
      return revokeDevice(payload.id);
    }
    if (payload.action === "setToolApprovals") {
      const devices = liveDevices().map(d =>
        d.id === payload.id ? { ...d, toolApprovals: payload.enabled === true } : d);
      await saveDevices(devices);
      return deviceList();
    }
    return deviceList();
  }
  if (channel === "session-command.tunnel") {
    // 只切换后端（不改启停）也走这里：带上 provider 且不带 enabled
    const providerChanged = typeof payload.provider === "string" && TUNNEL_LABELS[payload.provider];
    if (providerChanged) {
      await pi.plugin.setSettings({ tunnelProvider: payload.provider });
      await refreshSettings();
    }
    if (payload.enabled === undefined) return tunnelPublic();
    const enabled = payload.enabled === true;
    await pi.plugin.setSettings({ tunnel: enabled });
    await refreshSettings();
    if (enabled) {
      // 已在跑就先停掉，保证切换后端后真的是新后端
      if (tunnelProc) stopTunnel();
      try { await startTunnel(providerChanged ? payload.provider : undefined); }
      catch (error) {
        tunnelInfo = { ...tunnelInfo, enabled: true, error: String(error?.message ?? error) };
        throw error;
      }
    } else {
      stopTunnel();
    }
    return tunnelPublic();
  }
  if (channel === "session-command.netfix") {
    if (payload.action === "setup") return netfixSetup();
    if (payload.action === "teardown") return netfixTeardown();
    if (payload.action === "status") return netfixStatus();
    throw new Error("action 取值非法");
  }
  if (channel === "session-command.deps") {
    if (payload.action === "install") return depsInstall();
    return depsStatus();
  }
  throw new Error(`未知通道: ${channel}`);
}

// ---------- 生命周期 ----------

async function onLoad() {
  if (typeof pi === "undefined") throw new Error("pi host api unavailable");
  await refreshSettings();

  pi.events.on("session:turnEnded", onTurnEnded);
  pi.events.on("desktop:turnEnded", onTurnEnded);

  await pi.commands.register({
    id: COMMAND_ID,
    title: "会话指挥中心: 打开设置面板",
    keywords: ["session", "command", "远程", "手机", "指挥"],
    run: async () => { await pi.ui.openPanel({ title: "会话指挥中心" }); },
  });

  await pi.services.register({
    id: SERVICE_ID,
    start: async () => { await startServer(); },
    stop: async () => { await stopServer(); },
  });

  // 常驻服务由宿主在 onLoad 返回后启动；这里失败不抛出，避免插件被标记 failed，
  // 面板里能看到错误并手动重试。
  try { await startServer(); }
  catch (error) {
    serverInfo = { running: false, port: null, bind: null, error: String(error?.message ?? error) };
    log("error", "initial start failed", serverInfo.error);
  }
  // 依赖自动补齐：缺 node/cloudflared 时后台静默安装（无需 sudo）
  if (!depsStatus().node || !depsStatus().cloudflared) {
    log("info", "deps missing, auto-installing");
    depsInstall();
  }
  if (settings.tunnel === true && serverInfo.running) {
    try { await startTunnel(); }
    catch (error) {
      tunnelInfo = { ...tunnelInfo, enabled: true, error: String(error?.message ?? error) };
      log("error", "initial tunnel start failed", tunnelInfo.error);
    }
  }
}

async function onUnload() {
  pi.events.off("session:turnEnded", onTurnEnded);
  pi.events.off("desktop:turnEnded", onTurnEnded);
  await pi.commands.unregister(COMMAND_ID);
  await stopServer();
  stopTunnel();
}

module.exports = { onLoad, onUnload, onPanelInvoke };