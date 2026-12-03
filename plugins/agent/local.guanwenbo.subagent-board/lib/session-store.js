/**
 * lib/session-store.js — 会话记录文件的只读访问层。
 *
 * 只做三件事：
 *   1. 找到 <数据目录>/sessions/<sessionId>.jsonl（越界 id 一律拒绝）；
 *   2. 每轮只读「上次之后新增的尾部字节」，把新行喂给同一本账本；
 *   3. 缓存 stat + 账本，文件没变就完全不动它。
 *
 * 读的是 PI-Desktop 自己写给自己的会话记录，只读、只在本机、不外发。
 * 不用 pi.fs.readText 的原因：那里只覆盖工作区内的路径，会逐次弹授权；
 * 会话记录在应用数据目录下，不在工作区里。
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLedger } = require("./ledger");

/**
 * 单次读取的块大小，以及「第一次读一个小几 MB 的文件」和「读一个几百 MB 的
 * 巨无霸」两种情况的界线：
 *   · 首次读取最多回溯 FIRST_READ_TAIL_BYTES，只要最近的委派都在尾部就够了；
 *   · 一次 refresh 最多读 MAX_CHUNKS_PER_CALL 块，剩下的下一轮续读，
 *     这样打开面板不会被 360MB 的会话按住几秒。
 */
const CHUNK_BYTES = 8 * 1024 * 1024;
const FIRST_READ_TAIL_BYTES = 48 * 1024 * 1024;
const MAX_CHUNKS_PER_CALL = 4;
/** 缓存多少个会话的账本，超出后按最旧访问淘汰。 */
const MAX_TRACKED = 400;
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** @type {Map<string, {offset:number, size:number, mtimeMs:number, ledger:object|null, truncatedHead:boolean, pending:boolean}>} */
const cache = new Map();

function sessionsDir() {
  return path.join(os.homedir(), ".pi-desktop", "sessions");
}

function sessionFile(sessionId) {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!SESSION_ID_PATTERN.test(id) || id.includes("..")) return null;
  return path.join(sessionsDir(), `${id}.jsonl`);
}

function statFile(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

/**
 * 列出会话目录里的记录文件。
 * 只认 `<id>.jsonl`；`.revisions.jsonl`、`.layout`、`.inflight.json` 都不算会话。
 */
function listSessionFiles() {
  let names = [];
  try {
    names = fs.readdirSync(sessionsDir());
  } catch {
    return { available: false, files: [] };
  }
  const files = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const sessionId = name.slice(0, -".jsonl".length);
    if (!SESSION_ID_PATTERN.test(sessionId)) continue;
    const stat = statFile(path.join(sessionsDir(), name));
    if (stat === null) continue;
    files.push({ sessionId, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  return { available: true, files };
}

function forget(sessionId) {
  cache.delete(sessionId);
}

function prune(validIds) {
  if (cache.size <= MAX_TRACKED) return;
  const keep = validIds instanceof Set ? validIds : new Set(validIds ?? []);
  for (const id of [...cache.keys()]) {
    if (cache.size <= MAX_TRACKED) return;
    if (!keep.has(id)) cache.delete(id);
  }
  // 还超限就按插入顺序丢掉最早的。
  for (const id of [...cache.keys()]) {
    if (cache.size <= MAX_TRACKED) return;
    cache.delete(id);
  }
}

/**
 * 读取一段字节。返回 { text, consumed }，consumed 是「到最后一个换行为止」的字节数，
 * 尾部不完整的一行留到下一轮，避免把正在写的行解析成半截 JSON。
 */
function readChunk(file, offset, size) {
  const length = Math.min(size - offset, CHUNK_BYTES);
  if (length <= 0) return { text: "", consumed: 0 };
  const buffer = Buffer.allocUnsafe(length);
  let read;
  try {
    const handle = fs.openSync(file, "r");
    try {
      read = fs.readSync(handle, buffer, 0, length, offset);
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return { text: "", consumed: 0 };
  }
  const slice = buffer.subarray(0, read);
  const lastNewline = slice.lastIndexOf(0x0a);
  if (lastNewline === -1) return { text: "", consumed: 0, partial: read };
  return { text: slice.subarray(0, lastNewline).toString("utf8"), consumed: lastNewline + 1 };
}

function parseLines(text) {
  const entries = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    // 只解析两类行：Task 家族的工具调用（委派本身），以及子 agent 自己的行
    // （带 meta.parentToolCallId，是执行步骤的唯一落盘来源）。
    if (!trimmed.includes('"Task') && !trimmed.includes("parentToolCallId")) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // 半截或坏行：跳过，下一轮会重新读到完整内容
    }
  }
  return entries;
}

/**
 * 把一个会话的账本刷新到最新。
 *
 * @param {string} sessionId
 * @returns {{available:boolean, size:number, mtimeMs:number, changed:boolean, truncatedHead:boolean, pending:boolean, delegations:object[], stats:object}}
 */
function refresh(sessionId) {
  const file = sessionFile(sessionId);
  if (file === null) {
    return emptyResult(false);
  }
  const stat = statFile(file);
  if (stat === null) {
    cache.delete(sessionId);
    return emptyResult(false);
  }

  let entry = cache.get(sessionId);
  const unchanged = entry !== undefined && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs && !entry.pending;
  if (unchanged) {
    const snapshot = entry.ledger === null ? { delegations: [], stats: emptyStats() } : entry.ledger.snapshot();
    return {
      available: true,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      changed: false,
      truncatedHead: entry.truncatedHead === true,
      pending: false,
      delegations: snapshot.delegations,
      stats: snapshot.stats,
    };
  }

  // 首次读到、或文件被重写（体积小于已读偏移）：重建账本。
  const rebuild = entry === undefined || entry.ledger === null || stat.size < entry.offset;
  if (rebuild) {
    const start = Math.max(0, stat.size - FIRST_READ_TAIL_BYTES);
    entry = {
      offset: start,
      size: 0,
      mtimeMs: 0,
      ledger: createLedger(),
      truncatedHead: start > 0,
      pending: false,
    };
  }

  let offset = entry.offset;
  let guard = 0;
  while (offset < stat.size && guard < MAX_CHUNKS_PER_CALL) {
    const chunk = readChunk(file, offset, stat.size);
    // consumed === 0：尾部只有半行（正在写），下一轮再读。
    if (chunk.consumed === 0) break;
    entry.ledger.ingest(parseLines(chunk.text));
    offset += chunk.consumed;
    guard += 1;
  }
  const pending = offset < stat.size;

  cache.set(sessionId, {
    offset,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ledger: entry.ledger,
    truncatedHead: entry.truncatedHead === true,
    pending,
  });

  const snapshot = entry.ledger.snapshot();
  return {
    available: true,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    changed: true,
    truncatedHead: entry.truncatedHead === true,
    pending,
    delegations: snapshot.delegations,
    stats: snapshot.stats,
  };
}

/**
 * 按 delegationId 取详情（实时条目还没落到账本时，key 是 `live:<id>`，走这条兜底）。
 */
function detailByDelegation(sessionId, delegationId) {
  if (typeof delegationId !== "string" || delegationId === "") return null;
  refresh(sessionId);
  const entry = cache.get(sessionId);
  if (entry === undefined || entry.ledger === null) return null;
  return entry.ledger.detail(`d:${delegationId}`);
}

/** 单个 delegation 的完整简报与报告（列表快照里只放摘要）。 */
function detail(sessionId, key) {
  const entry = cache.get(sessionId);
  if (entry === undefined || entry.ledger === null) {
    // 账本还没建（例如视图直接点名一个没扫过的会话）：先刷新一次。
    refresh(sessionId);
  }
  const fresh = cache.get(sessionId);
  if (fresh === undefined || fresh.ledger === null) return null;
  return fresh.ledger.detail(key);
}

function emptyStats() {
  return {
    total: 0,
    running: 0,
    completed: 0,
    failed: 0,
    stopped: 0,
    truncated: false,
    lastStartedAt: null,
    lastCheckpointAt: null,
  };
}

function emptyResult(available) {
  return { available, size: 0, mtimeMs: 0, changed: false, delegations: [], stats: emptyStats() };
}

/**
 * 这个会话的记录自上次解析后是否变了（只 stat，不读内容）。
 * 主进程先拿它判预算，避免为了「知道变没变」把整份文件读进来。
 */
function isChanged(sessionId) {
  const file = sessionFile(sessionId);
  if (file === null) return false;
  const stat = statFile(file);
  if (stat === null) return false;
  const entry = cache.get(sessionId);
  // 上一轮没读完（大文件分块读）：还得继续，即使文件没变。
  if (entry !== undefined && entry.pending === true) return true;
  return entry === undefined || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs;
}

module.exports = { sessionsDir, listSessionFiles, isChanged, refresh, detail, detailByDelegation, forget, prune };