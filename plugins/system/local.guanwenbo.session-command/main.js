/**
 * 会话指挥中心 — PI-Desktop 插件入口。
 *
 * 后台常驻一个 HTTP+SSE 服务，手机 PWA 通过它：
 *   - 拉会话列表 / 会话详情（desktop.control 官方网关）
 *   - 向指定会话下指令（agent/prompt）、叫停（agent/abort）
 *   - 通过 SSE 收到刷新信号，实时看到进度
 *
 * 安全：所有 /api 请求必须带 token（?token= 或 Authorization: Bearer）。
 * 默认监听 0.0.0.0 供局域网使用；接 Tailscale 后可在面板改为只监听 tailscale0。
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile, spawn } = require("node:child_process");

const COMMAND_ID = "session-command.open";
const SERVICE_ID = "session-command-service";
const DEFAULT_PORT = 8790;
const MAX_SESSIONS = 40;
const MAX_PROMPT_CHARS = 65536;
const PLAN_POLL_MS = 8000;
const WEB_DIR = path.join(__dirname, "web");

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

function log(level, message, extra) {
  const line = `[session-command] ${message}`;
  if (level === "error") console.error(line, extra ?? "");
  else console.log(line, extra ?? "");
}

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
}

function currentPort() {
  const port = Number(settings.port);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

function currentBind() {
  // lan = 0.0.0.0（同 Wi-Fi 可用）；localhost = 仅本机；tailscale = 只绑 Tailscale 网卡
  const bind = settings.bind;
  if (bind === "localhost") return "127.0.0.1";
  if (bind === "tailscale") {
    const ip = tailscaleIp();
    if (ip) return ip;
    log("error", "未找到 Tailscale 网卡（100.x），回退 0.0.0.0");
    return "0.0.0.0";
  }
  return "0.0.0.0";
}

function tailscaleIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === "IPv4" && item.address.startsWith("100.")) return item.address;
    }
  }
  return null;
}

function lanUrls(port) {
  const urls = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== "IPv4" || item.internal) continue;
      urls.push({ iface: name, url: `http://${item.address}:${port}/?token=${settings.token}` });
    }
  }
  return urls;
}

// ---------- desktop.control 网关 ----------

async function invoke(operation, args = []) {
  return pi.desktop.invoke({ operation, args });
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

async function stateSnapshot() {
  const sessions = await listSessions();
  const rows = [];
  for (const session of sessions) {
    const id = session.id ?? session.sessionId;
    if (!id) continue;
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
  return { sessions: rows, server: publicServerInfo(), ts: Date.now() };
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

// ---------- HTTP 服务 ----------

function authorized(req, url) {
  const header = req.headers.authorization ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : null;
  const token = url.searchParams.get("token") ?? bearer;
  return typeof token === "string" && token.length > 0 && token === settings.token;
}

function sendJson(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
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

function serveStatic(res, urlPath) {
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const file = path.normalize(path.join(WEB_DIR, rel));
  if (!file.startsWith(WEB_DIR + path.sep) && file !== path.join(WEB_DIR, "index.html")) {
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

async function handleApi(req, res, url) {
  if (!authorized(req, url)) { sendJson(res, 401, { error: "unauthorized" }); return; }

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
      sendJson(res, 200, result ?? {});
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/prompt") {
    let body;
    try { body = await readBody(req); }
    catch (error) { sendJson(res, 400, { error: String(error.message) }); return; }
    const id = typeof body.id === "string" ? body.id : "";
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!id || !content) { sendJson(res, 400, { error: "missing id/content" }); return; }
    if (content.length > MAX_PROMPT_CHARS) { sendJson(res, 400, { error: "content too long" }); return; }
    try {
      const result = await invoke("agent/prompt", [{ sessionId: id, content }]);
      log("info", `prompt -> ${id} (${content.length} chars)`);
      broadcast({ type: "refresh", scope: "session", id, ts: Date.now() });
      sendJson(res, 200, { ok: true, turnId: result?.turnId ?? null });
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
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

  if (req.method === "GET" && url.pathname === "/api/screenshot") {
    try {
      const data = await captureScreen();
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store" });
      res.end(data);
    } catch (error) { sendJson(res, 502, { error: String(error?.message ?? error) }); }
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function startServer() {
  if (server) return;
  const port = currentPort();
  const bind = currentBind();
  const instance = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/api/")) {
      handleApi(req, res, url).catch(error => {
        log("error", "api handler failed", String(error?.message ?? error));
        try { sendJson(res, 500, { error: "internal" }); } catch { /* closed */ }
      });
      return;
    }
    serveStatic(res, url.pathname);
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

// ---------- Cloudflare Tunnel HTTPS 入口 ----------

const CLOUDFLARED_CANDIDATES = [
  "/opt/homebrew/bin/cloudflared",
  "/usr/local/bin/cloudflared",
  "/usr/bin/cloudflared",
];
let tunnelProc = null;
let tunnelInfo = { enabled: false, running: false, url: null, error: null };

function cloudflaredPath() {
  for (const candidate of CLOUDFLARED_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function tunnelPublic() {
  return { ...tunnelInfo, installed: Boolean(cloudflaredPath()) };
}

function stopTunnel() {
  const proc = tunnelProc;
  tunnelProc = null;
  tunnelInfo = { enabled: tunnelInfo.enabled, running: false, url: null, error: null };
  if (proc) { try { proc.kill("SIGTERM"); } catch { /* already dead */ } }
}

async function startTunnel() {
  if (tunnelProc) return;
  if (!serverInfo.running) throw new Error("本地服务未运行，无法启动隧道");
  const bin = cloudflaredPath();
  if (!bin) throw new Error("未安装 cloudflared：请先在终端执行 brew install cloudflared");
  tunnelInfo = { enabled: true, running: false, url: null, error: null };
  const targetHost = serverInfo.bind === "0.0.0.0" ? "127.0.0.1" : serverInfo.bind;
  const proc = spawn(bin, ["tunnel", "--url", `http://${targetHost}:${serverInfo.port}`, "--no-autoupdate"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  tunnelProc = proc;
  let output = "";
  const onData = chunk => {
    output += chunk.toString();
    if (output.length > 65536) output = output.slice(-32768);
    const match = output.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
    if (match && tunnelProc === proc && !tunnelInfo.url) {
      tunnelInfo = { enabled: true, running: true, url: match[0], error: null };
      log("info", `tunnel up: ${match[0]}`);
    }
  };
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);
  proc.on("error", error => {
    if (tunnelProc !== proc) return;
    tunnelProc = null;
    tunnelInfo = { enabled: true, running: false, url: null, error: String(error?.message ?? error) };
  });
  proc.on("exit", code => {
    if (tunnelProc !== proc) return;
    tunnelProc = null;
    const hadUrl = Boolean(tunnelInfo.url);
    tunnelInfo = { enabled: true, running: false, url: null, error: hadUrl ? "隧道进程已退出，可重新开启" : `cloudflared 退出（code ${code}），请检查网络后重试` };
    log("error", "tunnel exited", { code });
  });
  const deadline = Date.now() + 25000;
  while (!tunnelInfo.url && tunnelProc === proc && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  if (!tunnelInfo.url) {
    const reason = tunnelInfo.error ?? "等待隧道 URL 超时（网络可能无法访问 Cloudflare）";
    stopTunnel();
    throw new Error(reason);
  }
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
    brew: fs.existsSync("/opt/homebrew/bin/brew") || fs.existsSync("/usr/local/bin/brew"),
    installing: depsInstalling,
    lastOutput: depsLastOutput,
  };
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
    return { ...publicServerInfo(), urls: serverInfo.running ? lanUrls(serverInfo.port) : [], token: settings.token, bind: settings.bind ?? "lan", port: currentPort(), tailscaleIp: tailscaleIp(), tunnel: tunnelPublic(), netfix: await netfixStatus(), deps: depsStatus() };
  }
  if (channel === "session-command.save") {
    const patch = {};
    if (payload.port !== undefined) {
      const port = Number(payload.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口必须是 1-65535 的整数");
      patch.port = port;
    }
    if (payload.bind !== undefined) {
      if (!["lan", "localhost", "tailscale"].includes(payload.bind)) throw new Error("bind 取值非法");
      patch.bind = payload.bind;
    }
    await pi.plugin.setSettings(patch);
    await refreshSettings();
    await restartServer();
    return { ...publicServerInfo(), urls: serverInfo.running ? lanUrls(serverInfo.port) : [] };
  }
  if (channel === "session-command.rotateToken") {
    const token = crypto.randomBytes(16).toString("hex");
    await pi.plugin.setSettings({ token });
    await refreshSettings();
    return { token };
  }
  if (channel === "session-command.tunnel") {
    const enabled = payload.enabled === true;
    await pi.plugin.setSettings({ tunnel: enabled });
    await refreshSettings();
    if (enabled) {
      try { await startTunnel(); }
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