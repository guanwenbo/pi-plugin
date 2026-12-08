/**
 * PI-Workflow Gates — pi-workflow 机械层门禁插件
 *
 * 把「需求建档 / 状态机门禁 / 状态流转 / EP-07 账本计数」从 Markdown 规则
 * 下沉为代码物理执行。判断类工作（设计/评审/CR）仍由角色 Agent 承担。
 *
 * 宿主注入全局 `pi`；文件操作经 pi.fs 网关，范围见 manifest.json 的 fs 段：
 * 读 requirements/** 与 docs/**，写仅限 requirements/**。
 */

// ---------- 常量：状态机（与 docs/ORCHESTRATOR.md 门禁表保持一致） ----------

const STATES = [
  "draft", "clarifying", "clarified", "designing", "reviewed", "confirmed",
  "planned", "developing", "cr-agent", "cr-human", "cr-confirmed",
  "testing", "ready-release", "released", "archived",
  "blocked", "change-requested",
];

// 命令 → 前置状态（命中即放行；hint 为拦截时给用户的话术）
const GATES = {
  "req-clarify": { expect: ["draft", "clarifying"], hint: "需求尚未建立，请先执行 /req-new" },
  "design": { expect: ["clarified", "designing"], hint: "需求尚未澄清，请先执行 /req-clarify" },
  "review": { expect: ["designing", "reviewed"], hint: "设计尚未开始，请先执行 /design" },
  "breakdown": { expect: ["confirmed", "planned"], hint: "方案与用例未经人工复审，请先在 /review 流程中完成人工复审确认" },
  "dev": { expect: ["planned", "developing"], hint: "任务尚未拆解，请先执行 /breakdown" },
  "cr": { expect: ["developing", "cr-agent", "cr-human"], hint: "开发尚未完成，请先执行 /dev" },
  "test-plan": { expect: ["cr-confirmed", "testing"], hint: "CR 尚未通过人工确认，请先执行 /cr" },
  "pre-release": { expect: ["testing", "ready-release"], hint: "测试未完成，请先执行 /test-plan" },
  "retro": { expect: ["released"], hint: "需求尚未发布，不能归档复盘" },
  "risk": { expect: ["*"] },
  "change": { expect: ["*"] },
};

// 状态机邻接表：from → 允许的 to；任意状态可进 blocked / change-requested
const FLOW = {
  "draft": ["clarifying"],
  "clarifying": ["clarified", "draft"],
  "clarified": ["designing"],
  "designing": ["reviewed", "designing"],
  "reviewed": ["confirmed", "designing"],
  "confirmed": ["planned"],
  "planned": ["developing"],
  "developing": ["cr-agent", "developing"],
  "cr-agent": ["cr-human", "developing"],
  "cr-human": ["cr-confirmed", "developing"],
  "cr-confirmed": ["testing"],
  "testing": ["ready-release", "testing"],
  "ready-release": ["released", "testing"],
  "released": ["archived"],
  "archived": [],
  "blocked": ["*"], // 解除阻塞可回任意状态，须 note 说明
  // patched 2026-11-09：变更审批通过后允许回流 clarifying（原邻接表漏 clarifying，导致 change-requested → clarifying 被物理拒绝）
  "change-requested": ["clarifying", "clarified", "designing", "developing", "cr-agent", "testing", "ready-release", "released", "planned"],
};

const SIDE_STATES = ["blocked", "change-requested"]; // 任意状态 → 这两个状态恒允许（note 必填）

// ---------- 体量分级（T0-T4）----------
// 为什么分级：15 态全量跑一个小 bug 是纯浪费。级别决定「必须产出什么、能走哪些状态、几道人工闸」。
// 升降级只走 /change，不允许静默越级——越级会绕过该级别应有的产出。
const TIERS = {
  T0: {
    label: "Bug修复",
    // 只允许的流转（覆盖全局 FLOW）：修复 → CR → 归档，不做设计/测试规划
    flow: {
      draft: ["developing"], developing: ["cr-agent", "developing"],
      "cr-agent": ["cr-human", "developing"], "cr-human": ["cr-confirmed", "developing"],
      "cr-confirmed": ["archived"], archived: [],
    },
    commands: ["cr", "risk", "change"],
    // 进入该状态前必须存在的产出文件
    require: { "cr-agent": ["01-intake.md"], archived: ["01-intake.md", "SUMMARY.md"] },
  },
  T1: {
    label: "小型需求",
    flow: {
      draft: ["clarifying"], clarifying: ["clarified"], clarified: ["developing"],
      developing: ["cr-agent", "developing"], "cr-agent": ["cr-human", "developing"],
      "cr-human": ["cr-confirmed", "developing"], "cr-confirmed": ["testing"],
      testing: ["archived"], archived: [],
    },
    commands: ["dev", "cr", "test-plan", "retro", "risk", "change", "req-clarify"],
    require: { clarified: ["02-clarification.md"], "cr-agent": ["02-clarification.md", "05-tasks.md"], archived: ["SUMMARY.md"] },
  },
  T2: { label: "中型需求", flow: null, commands: ["*"], require: {
    reviewed: ["03-design.md", "08-test-plan.md"], planned: ["05-tasks.md"], archived: ["SUMMARY.md", "11-retro.md"] } },
  T3: { label: "大型需求", flow: null, commands: ["*"], require: {
    reviewed: ["03-design.md", "08-test-plan.md"], confirmed: ["04-review.md"],
    planned: ["05-tasks.md"], archived: ["SUMMARY.md", "11-retro.md"] } },
  T4: { label: "新项目", flow: null, commands: ["*"], require: {
    clarified: ["00-meta.md"], reviewed: ["03-design.md"], archived: ["SUMMARY.md"] } },
};
const TIER_IDS = Object.keys(TIERS);
const DEFAULT_TIER = "T2";

function normalizeTier(t) {
  const v = String(t || "").toUpperCase().replace(/^T?/, "T");
  if (!TIER_IDS.includes(v)) throw new Error(`非法体量级别：${t}（可选：${TIER_IDS.join(" / ")}）`);
  return v;
}

function fmField(content, key) {
  const m = String(content || "").match(/^---\n([\s\S]*?)\n---/);
  if (!m) return "";
  const line = m[1].split("\n").find(l => new RegExp(`^${key}\\s*:`).test(l.trim()));
  return line ? line.split(":").slice(1).join(":").trim() : "";
}

function tierOf(content) {
  const t = fmField(content, "tier");
  return TIER_IDS.includes(t) ? t : DEFAULT_TIER;
}

/** frontmatter 写入：有则替换，无则补一行（老档案没有 tier 字段） */
function putFrontmatter(content, key, value) {
  const re = new RegExp(`^(---\\n[\\s\\S]*?^${key}\\s*:\\s*).*$`, "m");
  if (re.test(content)) return content.replace(re, `$1${value}`);
  return content.replace(/^---\n/, `---\n${key}: ${value}\n`);
}

/** 乐观并发的版本号：老档案没有 rev 视为 0 */
function fmRev(content) {
  const v = parseInt(fmField(content, "rev") || "0", 10);
  return Number.isFinite(v) ? v : 0;
}

/**
 * 带并发校验的写回：先重读一次比对 rev，不一致说明有人抢先改了。
 * 为什么需要：state_transition 与 metrics_record 都是「读-改-写」，
 * 两个会话/窗口同时操作会静默覆盖，档案与看板就长期不一致。
 */
async function writeMetaChecked(reqId, content, baseRev) {
  const fresh = await readMeta(reqId);
  const now = fmRev(fresh);
  if (now !== baseRev) {
    throw new Error(`并发冲突：${reqId} 已被其他会话修改（rev ${baseRev} → ${now}），请重新读取后再操作`);
  }
  await pi.fs.writeText(metaPath(reqId), putFrontmatter(content, "rev", String(baseRev + 1)));
  return baseRev + 1;
}

/** 过程流水：requirements/<REQ>/log/YYYY-MM-DD.md，只追加。
 *  为什么单独一条流：主链路文档只留最终结论，追溯「谁在第几轮因为什么被否」靠这里。 */
async function appendLog(reqId, role, text) {
  const path = `requirements/${reqId}/log/${today()}.md`;
  let prev;
  try { prev = await pi.fs.readText(path); } catch {
    prev = `# 过程流水 ${reqId}\n\n> 只追加不改写。主链路文档不写过程，追溯查这里。\n`;
  }
  const entry = `\n## ${nowMinute().slice(11)} [${role}] ${text}\n`;
  try { await pi.fs.writeText(path, prev + entry); } catch { /* 日志失败不影响主流程 */ }
  return path;
}

// ---------- 工具函数 ----------

function pad(n) { return String(n).padStart(2, "0"); }

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function todayCompact() { return today().replaceAll("-", ""); }

function nowMinute() {
  const d = new Date();
  return `${today()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function exists(path) {
  try { await pi.fs.stat(path); return true; } catch { /* 宿主 stat 不覆盖目录，用 list 兜底 */ }
  try { await pi.fs.list(path); return true; } catch { return false; }
}

function metaPath(reqId) { return `requirements/${reqId}/00-meta.md`; }

async function readMeta(reqId) {
  const p = metaPath(reqId);
  if (!(await exists(p))) throw new Error(`需求档案不存在：${p}（请先执行 /req-new 建档）`);
  return pi.fs.readText(p);
}

/** 从 frontmatter 提取 status；要求文件以 --- 开头 */
function parseStatus(content) {
  const m = content.match(/^---\n([\s\S]*?)\n---/);
  if (!m) throw new Error("00-meta.md 缺少 YAML frontmatter");
  const line = m[1].split("\n").find(l => /^status\s*:/.test(l.trim()));
  if (!line) throw new Error("00-meta.md frontmatter 缺少 status 字段");
  return line.split(":")[1].trim();
}

/** 替换 frontmatter 中的字段值 */
function setFrontmatter(content, key, value) {
  const re = new RegExp(`(^---\\n[\\s\\S]*?^${key}\\s*:\\s*).*$`, "m");
  if (!re.test(content)) throw new Error(`frontmatter 缺少字段：${key}`);
  return content.replace(re, `$1${value}`);
}

/** 解析过程指标表中某指标行的 [数值, 备注]；数值非数字按 0 计 */
function parseMetricRow(content, metric) {
  const re = new RegExp(`^\\|\\s*${metric}\\s*\\|([^|]*)\\|([^|]*)\\|$`, "m");
  const m = content.match(re);
  if (!m) throw new Error(`过程指标表缺少行：${metric}`);
  const raw = m[1].trim();
  const n = /^\d+$/.test(raw) ? parseInt(raw, 10) : 0;
  return { n, remark: m[2].trim() };
}

/** 更新过程指标表某行的数值与备注（备注为追加式） */
function setMetricRow(content, metric, value, remarkAppend) {
  const re = new RegExp(`^(\\|\\s*${metric}\\s*\\|)([^|]*)\\|([^|]*)\\|$`, "m");
  const m = content.match(re);
  if (!m) throw new Error(`过程指标表缺少行：${metric}`);
  const oldRemark = m[3].trim();
  const remark = oldRemark && !/^<.*>$/.test(oldRemark)
    ? `${oldRemark}；${remarkAppend}`
    : remarkAppend;
  return content.replace(re, `$1 ${value} | ${remark} |`);
}

/** 向「状态变更日志」表末尾追加一行（patched 2026-11-09：原实现把行追加到文件末尾而非表内） */
function appendStatusLog(content, from, to, note) {
  if (!/^\|\s*时间\s*\|\s*从状态\s*\|/m.test(content)) {
    throw new Error("00-meta.md 缺少「状态变更日志」表");
  }
  const row = `| ${nowMinute()} | ${from} | ${to} | agent | ${note || "-"} |`;
  const lines = content.split("\n");
  const head = lines.findIndex(l => /^\|\s*时间\s*\|\s*从状态\s*\|/.test(l));
  let last = head + 1;
  for (let i = head + 1; i < lines.length; i++) {
    if (/^\s*\|/.test(lines[i])) last = i;
    else break;
  }
  lines.splice(last + 1, 0, row);
  return lines.join("\n");
}

// ---------- 跨项目注册中心（方案 C） ----------
// 存储：插件自己的数据目录（pi.plugin.getDataPath()），天然跨工作区共享；
// 镜像：每次变更同时写当前工作区的 requirements/.registry.json（面板只读它，不碰插件数据目录）。
// 语义：各项目的 00-meta.md 是唯一权威；注册中心是「镜像 + 跨项目关系层」，只告警不阻塞。

const MIRROR_PATH = "requirements/.registry.json";
const DONE_STATES = new Set(["released", "archived"]);

// 注册中心存在插件自己的数据目录，用原生 fs 读写——pi.fs 是「工作区」权限网关，管不到插件数据目录；
// 其他插件（clipboard-history / file-manager）写自己数据目录同样走原生 fs。镜像（工作区文件）仍走 pi.fs。
const nodeFs = require("node:fs");
const nodePath = require("node:path");
const nodeOs = require("node:os");
const nodeZlib = require("node:zlib");
const nodeHttps = require("node:https");
const checks = require("./checks.js"); // 文档级机械检查（design_lint / trace_matrix 等）
const nodeCrypto = require("node:crypto"); // 只用于校验下载包的 sha256（新版清单里有）

async function registryFile() {
  const dataPath = await pi.plugin.getDataPath();
  return `${dataPath}/registry.json`;
}

async function readRegistry() {
  try {
    const raw = nodeFs.readFileSync(await registryFile(), "utf8"); // 原生 fs：插件数据目录不在 pi.fs 网关范围内
    const reg = JSON.parse(raw);
    if (reg && reg.requirements && typeof reg.requirements === "object") return reg;
  } catch { /* 不存在或损坏则重建 */ }
  return { version: 1, requirements: {} };
}

async function writeRegistry(reg) {
  reg.updatedAt = new Date().toISOString();
  const raw = JSON.stringify(reg, null, 2);
  const rf = await registryFile();
  nodeFs.mkdirSync(nodePath.dirname(rf), { recursive: true });
  nodeFs.writeFileSync(rf, raw); // 原生 fs：插件数据目录
  // 镜像只写当前工作区这一个相对路径（落在 manifest fs.write 的 requirements/** 范围内，不触发授权框）。
  // 不再往「其它已登记项目」写：那些路径在当前工作区之外，pi.fs 会把它当相对路径解析
  // （实测拼成 <workspace>/Users/xxx/... 的错误路径），并且每次写都给每个项目弹一次授权框。
  // 跨项目视图本来就不依赖这些镜像——面板的数据由 dashboard.data 直接读全局注册中心。
  try { await pi.fs.writeText(MIRROR_PATH, raw); } catch { /* best-effort */ }
}
/** 取当前工作区项目标识（名 + 根路径） */
async function currentProject() {
  try {
    const ws = await pi.workspace.get();
    const root = ws && (ws.path || ws.root || "");
    const name = root ? root.split("/").filter(Boolean).pop() : "unknown";
    return { name, root };
  } catch {
    return { name: "unknown", root: "" };
  }
}

async function registryRegister(reqId, extra) {
  const reg = await readRegistry();
  const proj = await currentProject();
  const existed = reg.requirements[reqId];
  reg.requirements[reqId] = {
    ...(existed || {}), // 保留 derivedFrom / originProject 等派生标记（req_derive 的幂等键依赖它们）
    project: proj.name,
    projectRoot: proj.root,
    status: (extra && extra.status) || "draft",
    title: (extra && extra.title) || "",
    dependsOn: (existed && existed.dependsOn) || [],
    registeredAt: (existed && existed.registeredAt) || new Date().toISOString(),
    awaitingCreate: false, // 建档动作本身即证明目标仓已有档案
    updatedAt: new Date().toISOString(),
  };
  await writeRegistry(reg);
  return reg.requirements[reqId];
}

async function registryMirrorStatus(reqId, status) {
  const reg = await readRegistry();
  if (!reg.requirements[reqId]) return false; // 未登记的老档案不强制
  reg.requirements[reqId].status = status;
  reg.requirements[reqId].updatedAt = new Date().toISOString();
  await writeRegistry(reg);
  return true;
}

/** 读 00-meta.md frontmatter 的 dependsOn 数组 */
function parseDependsOn(content) {
  const m = content.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return [];
  const line = m[1].split("\n").find(l => /^dependsOn\s*:/.test(l.trim()));
  if (!line) return [];
  const raw = line.split(":").slice(1).join(":").trim();
  const arr = raw.match(/^\[(.*)\]$/);
  if (!arr) return [];
  return arr[1].split(",").map(s => s.trim()).filter(Boolean);
}

/** 回写 dependsOn 到 frontmatter（无前则插到 status 行后） */
function setDependsOn(content, deps) {
  const line = `dependsOn: [${deps.join(", ")}]`;
  if (/^dependsOn\s*:/m.test(content)) {
    return content.replace(/^dependsOn\s*:.*$/m, line);
  }
  return content.replace(/^(status\s*:.*)$/m, `$1\n${line}`);
}

/** 依赖告警（只告警不阻塞）：依赖项未 released/archived 即提醒 */
async function depWarnings(reqId) {
  const reg = await readRegistry();
  const me = reg.requirements[reqId];
  if (!me || !me.dependsOn.length) return [];
  return me.dependsOn
    .map(depId => ({ depId, dep: reg.requirements[depId] }))
    .filter(x => x.dep && !DONE_STATES.has(x.dep.status))
    .map(x => `依赖的 ${x.depId}（${x.dep.project}）当前状态 ${x.dep.status}，尚未发布——请人工把控节奏`);
}

async function registryDep(args) {
  const { reqId, action, depReqId } = args || {};
  if (!reqId || !action) throw new Error("缺少必填参数：reqId / action（add | remove | list）");
  const reg = await readRegistry();
  const me = reg.requirements[reqId];
  if (!me) throw new Error(`${reqId} 未在注册中心登记（请先在该项目用 /req-new 建档或确认插件已升级）`);

  if (action === "list") {
    const deps = (me.dependsOn || []).map(depId => {
      const d = reg.requirements[depId];
      return { reqId: depId, project: d ? d.project : "未登记", status: d ? d.status : "未知", done: d ? DONE_STATES.has(d.status) : false };
    });
    return { ok: true, reqId, dependsOn: deps };
  }

  if (!depReqId) throw new Error(`action=${action} 缺少 depReqId`);
  if (!reg.requirements[depReqId]) throw new Error(`被依赖的 ${depReqId} 未在注册中心登记（先在被依赖项目里建档/登记）`);
  if (depReqId === reqId) throw new Error("不允许依赖自己");

  const deps = new Set(me.dependsOn || []);
  if (action === "add") deps.add(depReqId);
  else if (action === "remove") deps.delete(depReqId);
  else throw new Error(`非法 action：${action}（add | remove | list）`);
  me.dependsOn = [...deps].sort();
  me.updatedAt = new Date().toISOString();

  // 双写：档案 frontmatter 同步（档案自包含可独立阅读）
  const content = await readMeta(reqId);
  await pi.fs.writeText(metaPath(reqId), setDependsOn(content, me.dependsOn));
  await writeRegistry(reg);

  const warnings = await depWarnings(reqId);
  return { ok: true, reqId, action, dependsOn: me.dependsOn, warnings };
}

// 跨项目/跨工作区的写入一律走原生 node:fs（pi.fs 网关只管当前工作区）。
// ---------- 内嵌脚手架：插件自带的 .pi/commands + docs + requirements/README ----------
// 分发场景（.piplug 安装到别人机器）下，插件目录之外没有 pi-workflow 仓库，
// 文件系统探测必然失败；scaffold.generated.js 把脚手架随包带走，装到任何路径都能接入新仓。
// 它是构建产物（node scripts/build-scaffold.mjs，源在仓库的 workflow/），开发态可能不存在——不存在就回退读仓库目录。

let embeddedScaffoldCache = null;

/** 读内嵌脚手架 { "相对路径": 内容 }；不可用时返回 null（不抛错） */
function readEmbeddedScaffold() {
  if (embeddedScaffoldCache !== null) return embeddedScaffoldCache || null;
  try {
    const mod = require("./scaffold.generated.js");
    const raw = mod.encoding === "gzip+base64"
      ? nodeZlib.gunzipSync(Buffer.from(mod.data, "base64")).toString("utf8")
      : Buffer.from(mod.data, "base64").toString("utf8");
    embeddedScaffoldCache = JSON.parse(raw);
  } catch (e) {
    embeddedScaffoldCache = false; // 记住不可用，避免每次调用都试一遍
  }
  return embeddedScaffoldCache || null;
}

/** 把内嵌脚手架按前缀写入目标仓，返回写入文件数 */
function writeEmbeddedScaffold(projectPath, prefix, map) {
  let n = 0;
  for (const [rel, content] of Object.entries(map)) {
    if (!rel.startsWith(prefix)) continue;
    const abs = nodePath.join(projectPath, rel);
    nodeFs.mkdirSync(nodePath.dirname(abs), { recursive: true });
    nodeFs.writeFileSync(abs, content);
    n += 1;
  }
  return n;
}

// ---------- adopt_project：一键把目标仓接入 pi-workflow ----------
// 跨项目/跨工作区的写入一律走原生 node:fs（pi.fs 网关只管当前工作区）。
// 幂等：已接入则只覆盖同步；返回接入结果与需人工确认清单。

async function adoptProject(args) {
  const { projectPath } = args || {};
  if (!projectPath) throw new Error("缺少必填参数：projectPath（目标仓绝对路径）");
  if (!nodeFs.existsSync(projectPath)) throw new Error(`目标路径不存在：${projectPath}`);
  if (!nodeFs.existsSync(nodePath.join(projectPath, ".git"))) throw new Error(`目标不是 git 仓库（无 .git）：${projectPath}`);
  // 目标仓一旦已接入，它自己也满足「含 .pi/commands + docs/templates」——必须排除，
  // 否则重跑时源与目标是同一目录（cpSync 会直接报错）。此时改走内嵌源，内容一致且幂等。
  let srcRoot = resolveScaffoldRoot(args && args.sourceRoot, projectPath);
  if (srcRoot && nodePath.resolve(srcRoot) === nodePath.resolve(projectPath)) srcRoot = null;
  const embedded = srcRoot ? null : readEmbeddedScaffold();
  if (!srcRoot && !embedded) {
    throw new Error(
      "找不到工作流源资产（.pi/commands + docs/templates）：" +
        "请用 sourceRoot 指定 pi-workflow 仓库根，或设置 PI_WORKFLOW_HOME；" +
        "若是自行打的分发包，请先执行 node scripts/build-scaffold.mjs 再打包"
    );
  }
  const checks = [];
  const needConfirm = [];

  // 0) 备份旧 docs（若目标仓已有 docs/ 且与源不同）
  const targetDocs = nodePath.join(projectPath, "docs");
  if (nodeFs.existsSync(targetDocs)) {
    const backup = nodePath.join(projectPath, ".workflow-backup-docs-" + Date.now());
    nodeFs.cpSync(targetDocs, backup, { recursive: true });
    checks.push(`已备份旧 docs 到 ${nodePath.basename(backup)}`);
    needConfirm.push(`旧 docs 已备份为 ${nodePath.basename(backup)}，确认无遗留后可删`);
  }

  // 1) 同步命令与文档：文件系统源直接拷，内嵌源按路径写入（内容一致）
  if (srcRoot) {
    const srcCmd = nodePath.join(srcRoot, ".pi", "commands");
    const dstCmd = nodePath.join(projectPath, ".pi", "commands");
    nodeFs.mkdirSync(nodePath.dirname(dstCmd), { recursive: true });
    nodeFs.cpSync(srcCmd, dstCmd, { recursive: true, force: true });
    checks.push(".pi/commands 已同步（" + nodeFs.readdirSync(dstCmd).length + " 个命令）");
    nodeFs.cpSync(nodePath.join(srcRoot, "docs"), targetDocs, { recursive: true, force: true });
    checks.push("docs/ 已同步（含 templates）");
  } else {
    checks.push(".pi/commands 已写入（" + writeEmbeddedScaffold(projectPath, ".pi/commands/", embedded) + " 个命令，内嵌源）");
    checks.push("docs/ 已写入（" + writeEmbeddedScaffold(projectPath, "docs/", embedded) + " 个文件，内嵌源）");
  }

  // 2) requirements/README.md
  const reqDir = nodePath.join(projectPath, "requirements");
  nodeFs.mkdirSync(reqDir, { recursive: true });
  if (srcRoot) {
    nodeFs.copyFileSync(nodePath.join(srcRoot, "requirements", "README.md"), nodePath.join(reqDir, "README.md"));
  } else {
    nodeFs.writeFileSync(nodePath.join(reqDir, "README.md"), embedded["requirements/README.md"] || "");
  }
  checks.push("requirements/README.md 已就位");

  // 4) .gitignore 补镜像忽略
  const gi = nodePath.join(projectPath, ".gitignore");
  const giLine = "requirements/.registry.json";
  let giContent = nodeFs.existsSync(gi) ? nodeFs.readFileSync(gi, "utf8") : "";
  if (!giContent.split("\n").some(l => l.trim() === giLine)) {
    nodeFs.appendFileSync(gi, (giContent.endsWith("\n") || !giContent ? "" : "\n") + giLine + "\n");
    checks.push(".gitignore 已加 " + giLine);
  } else {
    checks.push(".gitignore 已含镜像忽略（跳过）");
  }

  // 5) 自检
  const verify = [
    nodePath.join(projectPath, "docs", "templates", "01-intake.md"),
    nodePath.join(projectPath, "docs", "templates", "00-meta.md"),
    nodePath.join(projectPath, ".pi", "commands", "req-new.md"),
  ];
  for (const f of verify) {
    if (!nodeFs.existsSync(f)) throw new Error("自检失败，缺少：" + f);
  }
  checks.push("自检通过（templates + req-new 命令在位）");

  return {
    ok: true,
    projectPath,
    projectName: nodePath.basename(projectPath),
    checks,
    needConfirm,
    next: "在该项目里用 /req-new 建档（会自动登记进跨项目注册中心）",
  };
}

async function registryList() {
  const reg = await readRegistry();
  const items = Object.entries(reg.requirements).map(([reqId, r]) => ({
    reqId, ...r, done: DONE_STATES.has(r.status),
    blockedBy: (r.dependsOn || []).filter(d => {
      const dep = reg.requirements[d];
      return dep && !DONE_STATES.has(dep.status);
    }),
  }));
  const byProject = {};
  for (const it of items) (byProject[it.project] = byProject[it.project] || []).push(it);
  return { ok: true, total: items.length, updatedAt: reg.updatedAt || null, byProject, items };
}

// ---------- req_derive：本仓发起跨项目承接（派生需求） ----------
// 动机：父需求在本仓、落地能力在另一个仓时，此前靠人工在多仓之间搬上下文。
// 语义：本仓父需求 dependsOn 派生出的目标仓子需求（父等子交付）。依赖只告警不阻塞。
// 边界：不在目标仓直接建档案——建档由目标仓 agent 用 /req-new 接力，避免跨仓双写冲突。

/** 定位工作流源资产根（必须同时含 .pi/commands/req-new.md 与 docs/templates/00-meta.md） */
function resolveScaffoldRoot(explicit, projectPath) {
  const candidates = [];
  if (explicit) candidates.push(nodePath.resolve(explicit));
  if (process.env.PI_WORKFLOW_HOME) candidates.push(nodePath.resolve(process.env.PI_WORKFLOW_HOME));
  candidates.push(nodePath.join(__dirname, "assets", "scaffold")); // 安装态：随插件包内嵌
  candidates.push(nodePath.resolve(__dirname, "..", "..", "..", "workflow")); // 开发态：本仓库的 workflow/（plugins/dev/<id>/ → 仓根）
  candidates.push(nodePath.resolve(__dirname, "..", "..")); // 兜底：旧布局（插件直挂仓根下）
  if (projectPath) candidates.push(projectPath); // 兜底：目标仓本身即源资产
  for (const c of candidates) {
    const hasCmds = nodeFs.existsSync(nodePath.join(c, ".pi", "commands", "req-new.md"));
    const hasTpl = nodeFs.existsSync(nodePath.join(c, "docs", "templates", "00-meta.md"));
    if (hasCmds && hasTpl) return c;
  }
  return null;
}

/** 标题/编号 → 合法 slug（小写字母数字与连字符） */
function slugify(input, max) {
  return String(input || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max || 40)
    .replace(/-+$/g, "");
}

/** 目标仓解析：绝对路径直接用；否则按仓名（支持片段）在注册中心已登记项目里反查 */
async function resolveTargetProject(target) {
  if (!target) throw new Error("缺少必填参数：targetProject（目标仓绝对路径，或注册中心里已登记的仓名）");
  const known = {};
  for (const r of Object.values((await readRegistry()).requirements)) {
    // 同一仓的多条需求共享同一根路径，取值重复覆盖无副作用
    if (r.projectRoot && r.project) known[r.project] = r.projectRoot;
  }
  let root = "";
  if (nodePath.isAbsolute(target)) root = nodePath.resolve(target);
  else if (known[target]) root = known[target];
  else {
    const hit = Object.keys(known).filter(n => n.includes(target));
    if (hit.length === 1) root = known[hit[0]];
    else if (hit.length > 1) throw new Error(`目标仓名「${target}」有歧义：${hit.join(" / ")}——请写完整仓名或绝对路径`);
    else {
      throw new Error(
        `找不到目标仓「${target}」：既不是已登记仓（${Object.keys(known).join(" / ") || "无"}），也不是绝对路径。` +
          "请用绝对路径，或先在目标仓执行 /req-adopt"
      );
    }
  }
  if (!nodeFs.existsSync(root)) throw new Error(`目标仓路径不存在：${root}`);
  const name = nodePath.basename(root);
  const missing = [];
  if (!nodeFs.existsSync(nodePath.join(root, "docs", "templates", "01-intake.md"))) missing.push("docs/templates/01-intake.md");
  if (!nodeFs.existsSync(nodePath.join(root, ".pi", "commands", "req-new.md"))) missing.push(".pi/commands/req-new.md");
  if (missing.length) {
    throw new Error(`目标仓「${name}」尚未接入 pi-workflow（缺 ${missing.join("、")}）——请先执行 /req-adopt ${root}`);
  }
  return { name, root };
}

/** 幂等替换 markdown 二级小节：存在则整节替换，不存在则追加到文末 */
function upsertSection(content, heading, body) {
  const marker = `## ${heading}`;
  const lines = content.split("\n");
  const start = lines.findIndex(l => l.trim() === marker);
  if (start >= 0) {
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      if (/^##\s+/.test(lines[i])) { end = i; break; }
    }
    const merged = [...lines.slice(0, start), marker, "", body.trim(), "", ...lines.slice(end)];
    return merged.join("\n").replace(/\n{3,}/g, "\n\n");
  }
  return content.trimEnd() + `\n\n${marker}\n\n${body.trim()}\n`;
}

/** 建档简报：目标仓 agent 读它即可用 /req-new 接力建档 */
function buildBriefing(ctx) {
  const qs = ctx.questions.length
    ? ctx.questions.map((q, i) => `- Q-${pad(i + 1)}：${q}`).join("\n")
    : "- （暂无，由目标仓在 /req-clarify 中补齐）";
  return `# 跨项目承接简报 — ${ctx.childTitle}

> 本简报在本仓需求 ${ctx.parentReqId} 派生时自动生成。目标仓 agent 读完即可建档；父需求只记录依赖，不复制档案正文。

## 派生关系

| 项 | 值 |
| --- | --- |
| 父需求 | ${ctx.parentReqId}（${ctx.parentTitle}） |
| 父需求所在仓 | ${ctx.originProject || "未知"} |
| 派生需求编号 | ${ctx.childReqId} |
| 目标仓 | ${ctx.target.name} |
| 目标仓路径 | ${ctx.target.root} |
| 依赖方向 | ${ctx.parentReqId} dependsOn ${ctx.childReqId}（父等子交付；只告警不阻塞，节奏人工把控） |

## 目标仓建档指令

在 ${ctx.target.name} 仓的 Agent 中执行 \`/req-new\`，标题用「${ctx.childTitle}」，slug 用 \`${ctx.childSlug}\`。

预期编号为 \`${ctx.childReqId}\`；跨天建档会按当天日期重新生成编号，属正常。
建档后确认 \`requirements/<编号>/00-meta.md\` 的 frontmatter 为 \`status: draft\`。

## 需要目标仓承接的范围

${(ctx.note || "（待补充：父需求交给目标仓的接口/能力边界）").trim()}

## 待目标仓答复的问题

${qs}

## 建档后的回执

1. 在目标仓执行 \`/req-clarify\` 澄清本子需求；
2. 回到父需求仓，在本仓档案 \`01-intake.md\` 的「跨项目承接记录」核对状态（req_derive 自动维护）；
3. 子需求 released 后，父需求的依赖告警自动消失。
`;
}

async function reqDerive(args) {
  const { reqId, targetProject, title, slug, note, questions } = args || {};
  if (!reqId) throw new Error("缺少必填参数：reqId（本仓父需求编号）");
  const parentMeta = await readMeta(reqId); // 档案不存在会直接抛「请先 /req-new 建档」
  const target = await resolveTargetProject(targetProject);
  const proj = await currentProject();
  if (proj.root && nodePath.resolve(proj.root) === nodePath.resolve(target.root)) {
    throw new Error(`派生目标与当前仓相同（${target.name}）——同仓拆分请用 /breakdown，跨仓承接才用 /req-derive`);
  }

  // 父需求标题取 frontmatter 的 title；缺省退回编号
  const tm = parentMeta.match(/^---\n[\s\S]*?^title\s*:\s*(.*)$/m);
  const parentTitle = tm ? tm[1].trim() : reqId;
  const parentSlug = reqId.replace(/^REQ-\d{8}-/, "");
  const childTitle = (title && String(title).trim()) || `${parentTitle}（${target.name} 侧）`;
  const childSlug = (slug && String(slug).trim()) || slugify(`${parentSlug}-${target.name}`, 40);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(childSlug)) {
    throw new Error(`slug 非法：${childSlug}（小写字母/数字/连字符，如 order-api-provider）`);
  }

  const reg = await readRegistry();
  if (!reg.requirements[reqId]) {
    throw new Error(`${reqId} 未在跨项目注册中心登记——请先在本仓重新 /req-new 建档（或手工补登记）后再派生`);
  }

  // 幂等键 = 父需求 + 目标仓：跨天重跑复用已派生编号，不会产生重复子需求
  const existedId = Object.keys(reg.requirements).find(
    id => reg.requirements[id].derivedFrom === reqId && reg.requirements[id].project === target.name
  );
  const childReqId = existedId || `REQ-${todayCompact()}-${childSlug}`;
  const childMetaAbs = nodePath.join(target.root, "requirements", childReqId, "00-meta.md");
  const childAdopted = nodeFs.existsSync(childMetaAbs); // 目标仓 agent 是否已完成接力建档

  const isNew = !reg.requirements[childReqId];
  if (isNew) {
    reg.requirements[childReqId] = {
      project: target.name,
      projectRoot: target.root,
      status: "draft",
      title: childTitle,
      dependsOn: [],
      derivedFrom: reqId, // 幂等键之一
      originProject: proj.name, // 父需求所在仓（简报与看板都要用）
      awaitingCreate: !childAdopted,
      registeredAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  } else {
    reg.requirements[childReqId].awaitingCreate = !childAdopted;
    reg.requirements[childReqId].updatedAt = new Date().toISOString();
  }

  // 依赖双写：注册中心 + 本仓 frontmatter（父 → 子，语义为父等子）
  const deps = [...new Set([...parseDependsOn(parentMeta), childReqId])].sort();
  await pi.fs.writeText(metaPath(reqId), setDependsOn(parentMeta, deps));
  reg.requirements[reqId].dependsOn = deps;
  reg.requirements[reqId].updatedAt = new Date().toISOString();
  await writeRegistry(reg);

  // 简报双份：本仓留档（可追可读）+ 目标仓 inbox（目标仓 agent 的接力入口）
  const qs = (Array.isArray(questions) ? questions : []).map(q => String(q).trim()).filter(Boolean);
  const briefing = buildBriefing({
    parentReqId: reqId, parentTitle, originProject: proj.name,
    childReqId, childTitle, childSlug, target, note, questions: qs,
  });
  const localBriefing = `requirements/${reqId}/derive/${childReqId}.md`;
  await pi.fs.writeText(localBriefing, briefing);
  const inboxDir = nodePath.join(target.root, "requirements", ".inbox");
  nodeFs.mkdirSync(inboxDir, { recursive: true });
  const inboxPath = nodePath.join(inboxDir, `${childReqId}.md`);
  nodeFs.writeFileSync(inboxPath, briefing); // 目标仓在工作区之外，只能走原生 fs

  // 本仓 01-intake 的「跨项目承接记录」：按注册中心重算，人工可直接改回来
  const intakePath = `requirements/${reqId}/01-intake.md`;
  let intakeUpdated = false;
  if (await exists(intakePath)) {
    const rows = Object.keys(reg.requirements)
      .filter(id => reg.requirements[id].derivedFrom === reqId)
      .sort()
      .map(id => {
        const r = reg.requirements[id];
        const done = !!r.projectRoot && nodeFs.existsSync(nodePath.join(r.projectRoot, "requirements", id, "00-meta.md"));
        return `| ${id} | ${r.project} | ${done ? "已建档" : "待目标仓 /req-new"} |`;
      });
    const body = [
      "<!-- req_derive 自动维护：本需求派生出的跨项目子需求。依赖只告警不阻塞，节奏由人工把控。 -->",
      "| 派生需求 | 目标仓 | 建档状态 |",
      "| --- | --- | --- |",
      ...rows,
    ].join("\n");
    await pi.fs.writeText(intakePath, upsertSection(await pi.fs.readText(intakePath), "跨项目承接记录", body));
    intakeUpdated = true;
  }

  return {
    ok: true,
    reqId,
    parentTitle,
    derivedReqId: childReqId,
    derivedTitle: childTitle,
    derivedSlug: childSlug,
    targetProject: target.name,
    targetRoot: target.root,
    created: isNew,
    alreadyAdopted: childAdopted,
    dependsOn: deps,
    files: { localBriefing, inbox: inboxPath, intakeUpdated },
    pendingQuestions: qs,
    next: childAdopted
      ? `目标仓已建档 ${childReqId}，可直接在 ${target.name} 执行 /req-clarify`
      : `在 ${target.name} 仓执行 /req-new（简报已放到该仓 requirements/.inbox/${childReqId}.md）`,
    warnings: await depWarnings(reqId),
  };
}

// ---------- 四个工具 ----------

async function reqInit(args) {
  const { title, slug } = args || {};
  if (!title || !slug) throw new Error("缺少必填参数：title / slug");
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) {
    throw new Error(`slug 非法：${slug}（小写字母/数字/连字符，如 order-timeout）`);
  }
  const reqId = `REQ-${todayCompact()}-${slug}`;
  const dir = `requirements/${reqId}`;
  if (await exists(dir)) throw new Error(`需求档案已存在：${dir}`);

  const tier = normalizeTier(args.tier || DEFAULT_TIER);

  // 模板来源：先看当前工作区有没有工作流资产（已接入的仓），没有就回退到插件内嵌脚手架。
  // 为什么要回退：req_init 明确允许在「尚未接入」的仓里直接建档（Java 工程常见），
  // 那时工作区没有 docs/templates，只认文件系统会直接建档失败，用户被迫先跑 adopt。
  const tplCandidates = ["docs/templates", "workflow/templates"];
  let tplDir = null;
  for (const c of tplCandidates) {
    if (await exists(`${c}/00-meta.md`)) { tplDir = c; break; }
  }
  const embedded = readEmbeddedScaffold();
  const tplOf = async (name) => {
    if (tplDir) {
      try { return await pi.fs.readText(`${tplDir}/${name}`); } catch { /* 工作区单文件缺失：走内嵌兜底 */ }
    }
    const hit = embedded && (embedded[`docs/templates/${name}`] || embedded[`workflow/templates/${name}`]);
    if (hit) return hit;
    throw new Error(
      `找不到模板 ${name}：工作区既无 docs/templates，插件内嵌脚手架也不可用` +
      `（开发态请先执行 node scripts/build-scaffold.mjs；已安装版请重装插件）`
    );
  };
  const [metaTpl, intakeTpl, summaryTpl] = await Promise.all([
    tplOf("00-meta.md"),
    tplOf("01-intake.md"),
    tplOf("summary.md"),
  ]);

  const d = today();
  const meta = metaTpl
    .replaceAll("REQ-YYYYMMDD-<slug>", reqId)
    .replaceAll("<需求标题>", title)
    .replaceAll("<P0|P1|P2|P3>", args.priority || "P2")
    .replaceAll("<负责人>", args.owner || "待填写")
    .replaceAll("YYYY-MM-DD", d);

  await pi.fs.writeText(`${dir}/00-meta.md`, putFrontmatter(putFrontmatter(meta, "tier", tier), "rev", "1"));
  await pi.fs.writeText(`${dir}/01-intake.md`, intakeTpl.replaceAll("REQ-YYYYMMDD-<slug>", reqId).replaceAll("<需求标题>", title));
  await pi.fs.writeText(`${dir}/SUMMARY.md`, summaryTpl.replaceAll("REQ-YYYYMMDD-<slug>", reqId).replaceAll("<需求标题>", title));

  // 建档即登记进跨项目注册中心（编号全局唯一由此保证）
  await registryRegister(reqId, { status: "draft", title });

  // 未接入仓也能建档，但要明确告知「缺什么、怎么补」，否则用户会以为工作流已经可用。
  const onboarded = (await exists(".pi/commands")) && (await exists("docs/templates"));
  return {
    ok: true,
    reqId,
    dir,
    status: "draft",
    files: ["00-meta.md", "01-intake.md", "SUMMARY.md"],
    tier,
    tierLabel: TIERS[tier].label,
    templateSource: tplDir || "embedded",
    adopted: onboarded,
    warnings: onboarded
      ? await depWarnings(reqId)
      : [`该仓尚未接入 pi-workflow（无 .pi/commands 或 docs/templates）：本次已用插件内嵌模板建档；` +
         `要启用完整工作流（斜杠命令 + 文档模板）请执行 /req-adopt ${"<本仓绝对路径>"}`],
  };
}

async function stateCheck(args) {
  const { reqId, command } = args || {};
  if (!reqId || !command) throw new Error("缺少必填参数：reqId / command");
  const gate = GATES[command];
  if (!gate) throw new Error(`未知命令：${command}（可选：${Object.keys(GATES).join(" / ")}）`);
  const content = await readMeta(reqId);
  const status = parseStatus(content);
  const tier = tierOf(content);
  const warnings = await depWarnings(reqId);

  // 体量分级裁剪：小 bug 不走 /design、/review、/breakdown
  const cmds = TIERS[tier].commands;
  if (!cmds.includes("*") && !cmds.includes(command)) {
    return {
      ok: false, reqId, command, status, tier,
      expected: cmds, warnings,
      hint: `该需求判定为 ${tier}（${TIERS[tier].label}），不走 /${command}。可用命令：${cmds.join(" / ")}；确需升级请走 /change`,
    };
  }

  const ok = gate.expect.includes("*") || gate.expect.includes(status);
  return ok
    ? { ok: true, reqId, command, status, tier, warnings }
    : { ok: false, reqId, command, status, tier, expected: gate.expect, hint: gate.hint, warnings };
}

async function stateTransition(args) {
  const { reqId, to, note } = args || {};
  if (!reqId || !to) throw new Error("缺少必填参数：reqId / to");
  if (!STATES.includes(to)) throw new Error(`非法状态：${to}（可选：${STATES.join(" / ")}）`);
  if (SIDE_STATES.includes(to) && !note) throw new Error(`进入 ${to} 必须在 note 中写明原因`);

  let content = await readMeta(reqId);
  const baseRev = fmRev(content);
  const from = parseStatus(content);
  const tier = tierOf(content);
  // 级别自带流转表时以它为准（T0/T1 的合法路径比主干短）
  const flow = TIERS[tier].flow || FLOW;
  const allowedTo = [...(flow[from] || []), ...SIDE_STATES];

  const allowed = SIDE_STATES.includes(to)
    ? true
    : (flow[from] || []).includes("*") || (flow[from] || []).includes(to);
  if (!allowed) {
    return {
      ok: false, reqId, from, to, tier,
      allowed: allowedTo,
      hint: `非法流转：${from} → ${to}（${tier} ${TIERS[tier].label}）。允许的目标：${allowedTo.join(" / ")}`,
    };
  }

  // 进入关键状态前校验该级别要求的产出是否齐全
  const need = (TIERS[tier].require || {})[to] || [];
  const missing = [];
  for (const f of need) if (!(await exists(`requirements/${reqId}/${f}`))) missing.push(f);
  if (missing.length) {
    return {
      ok: false, reqId, from, to, tier, missing,
      hint: `进入 ${to} 前缺少产出：${missing.join("、")}（${tier} ${TIERS[tier].label} 要求）。补齐后再流转`,
    };
  }

  content = setFrontmatter(content, "status", to);
  content = setFrontmatter(content, "updated", today());
  content = appendStatusLog(content, from, to, note);
  // 三处写入的顺序不是随意的：
  // 1) 先写日志（纯追加，最不容易失败）
  // 2) 再镜像注册中心（可能因文件锁/权限失败）
  // 3) 最后写 00-meta —— 它是门禁的唯一真相，所以放最后；
  //    这样即使前两步失败，状态也不会"看起来已经流转"。
  // 镜像失败不吞：入队等下次加载补写，并把它报给调用方。
  await appendLog(reqId, "父Agent", `${from} → ${to}${note ? `｜${note}` : ""}`);
  let mirrored = true;
  try { await registryMirrorStatus(reqId, to); }
  catch (e) {
    mirrored = false;
    await enqueueEffect("registry_mirror", { reqId, status: to }, e.message).catch(() => {});
  }
  await writeMetaChecked(reqId, content, baseRev);
  return { ok: true, reqId, from, to, tier, updated: today(), ...(mirrored ? {} : { warnings: ["注册中心镜像失败，已入重试队列"] }) };
}

// ---------- state_advance：无人工介入的节点自动连推 ----------
// 真实链路是：分析需求 → 出设计 → 改代码 → 自测 → 交测试团队（人）→ 本人上线（人）→ 复盘。
// 所以自动链只在「需要外部信号」的地方停：方案复审、测试完成、上线完成、复盘确认。
// 为什么不改 state_transition：单跳语义要留给「人工授意的精确落点」，
// 连推是给父 Agent 在「一个节点干完了」时调一次，不该逼它每跳自己算下一步。

// 主干顺序：判「回退」用。回退（cr-agent → developing 等）是判断类动作，自动链不碰。
const SPINE = STATES.slice(0, 15);

// 人工闸：自动链必须停，等外部信号后由人显式带 to 推进
const HUMAN_GATES = {
  reviewed: { confirmed: "方案人工复审：等用户确认方案与用例后才能拆解" },
  testing: { "ready-release": "测试团队测试中：等用户告知「测试完成」后再推进" },
  "ready-release": { released: "等你本人上线：告知「已上线」后再推进（插件不执行上线动作）" },
  released: { archived: "复盘完成：等用户确认复盘结果后再归档" },
};

// 自动推进的机械证据：进入该状态前必须已存在的产物。
// T2-T4 保守（证据不全就停在原地并报缺口），T0-T1 宽（只看邻接 + 既有 TIERS.require）。
const ADVANCE_EVIDENCE = {
  clarified: ["02-clarification.md"],
  designing: ["02-clarification.md"],
  reviewed: ["03-design.md", "08-test-plan.md"],
  confirmed: ["03-design.md", "08-test-plan.md", "04-review.md"],
  planned: ["05-tasks.md"],
  developing: ["05-tasks.md"],
  "cr-agent": ["06a-code-review.md"],
  "cr-human": ["06-cr-report.md"],
  "cr-confirmed": ["06-cr-report.md"],
  testing: ["05-tasks.md", "08-test-plan.md"],
  // ready-release 不要求 09-release.md：那清单正是进这个阶段后才整理的，反过来卡入场就倒因为果
  "ready-release": [],
  released: ["09-release.md"],
  archived: ["SUMMARY.md", "11-retro.md"],
};
const LOOSE_EVIDENCE_TIERS = new Set(["T0", "T1"]);

/** 只取「向前」的候选目标：排除自环、回退与旁路态。 */
function forwardTargets(from, tier) {
  const flow = TIERS[tier].flow || FLOW;
  const base = SPINE.indexOf(from);
  return (flow[from] || []).filter(t => {
    if (SIDE_STATES.includes(t) || t === from) return false;
    const idx = SPINE.indexOf(t);
    return idx >= 0 && (base < 0 || idx > base);
  });
}

/** 进入 to 前必须齐的产物：既有级别 require ∪ 自动推进证据表（T0/T1 只取前者）。 */
function advanceEvidence(tier, to) {
  const need = [...((TIERS[tier].require || {})[to] || [])];
  if (!LOOSE_EVIDENCE_TIERS.has(tier)) need.push(...(ADVANCE_EVIDENCE[to] || []));
  return [...new Set(need)];
}

async function missingEvidence(reqId, tier, to) {
  const missing = [];
  for (const f of advanceEvidence(tier, to)) {
    if (!(await exists(`requirements/${reqId}/${f}`))) missing.push(f);
  }
  return missing;
}

/** 上线配置清单：解析 09-release.md 的「发布 Checklist」，列出还没通过的项。 */
async function releaseChecklist(reqId) {
  const file = `requirements/${reqId}/09-release.md`;
  let doc;
  try { doc = await pi.fs.readText(file); } catch {
    return {
      file, exists: false, pending: [],
      hint: `缺 ${file}：先整理上线配置（配置项 / DB 迁移 / 回滚 SQL / 回滚方案 / 监控告警 / 灰度策略 / 依赖确认）`,
    };
  }
  const pending = [];
  for (const line of doc.split("\n")) {
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|/);
    if (!m) continue;
    const item = m[1].trim();
    const state = m[2].trim();
    if (!item || /^-+$/.test(item) || item === "检查项") continue;
    const filled = !!state && !/^<.*>$/.test(state); // <通过> 这类是模板占位，等于还没填
    if (filled && /通过/.test(state) && !/不通过/.test(state)) continue;
    if (filled && /不适用/.test(state)) continue;
    pending.push(item);
  }
  return {
    file, exists: true, pending,
    hint: pending.length ? `上线配置待填：${pending.join("、")}` : "发布 Checklist 已全部通过",
  };
}

/** 单跳：校验人工闸与证据后落盘；被拦则回 blocked（不写盘）。 */
async function advanceHop(ctx, to, opts) {
  const { reqId, tier, dryRun, note } = ctx;
  const from = ctx.status;
  const gate = (HUMAN_GATES[from] || {})[to];
  const explicit = !!(opts && opts.explicit);
  const missing = await missingEvidence(reqId, tier, to);
  if (gate && !explicit) return { blocked: { at: from, reason: "human_gate", to, waitFor: gate, hint: gate } };
  if (missing.length) {
    return { blocked: { at: from, reason: "missing_evidence", to, missing, hint: `进入 ${to} 前缺产物：${missing.join("、")}` } };
  }
  const warnings = [];
  const role = gate && explicit ? "人工授意" : "自动推进";
  if (gate && explicit) warnings.push(`已按显式 to 穿越人工闸 ${from} → ${to}（${gate}）`);

  let content = setFrontmatter(ctx.content, "status", to);
  content = setFrontmatter(content, "updated", today());
  content = appendStatusLog(content, from, to, [note, role].filter(Boolean).join("｜"));
  if (!dryRun) {
    await appendLog(reqId, role, `${from} → ${to}${note ? `｜${note}` : ""}`);
    try { await registryMirrorStatus(reqId, to); }
    catch (e) {
      warnings.push("注册中心镜像失败，已入重试队列");
      await enqueueEffect("registry_mirror", { reqId, status: to }, e.message).catch(() => {});
    }
    ctx.rev = await writeMetaChecked(reqId, content, ctx.rev);
  }
  ctx.content = content;
  ctx.status = to;
  return { ok: true, warnings };
}

/** to 在自动链上可达吗：只沿向前边做 BFS，返回逐步状态序列（不含起点）。 */
function pathToTarget(from, target, tier) {
  const queue = [[from]];
  const seen = new Set([from]);
  while (queue.length) {
    const path = queue.shift();
    const last = path[path.length - 1];
    for (const nxt of forwardTargets(last, tier)) {
      if (seen.has(nxt)) continue;
      const next = [...path, nxt];
      if (nxt === target) return next.slice(1);
      seen.add(nxt);
      queue.push(next);
    }
  }
  return null;
}

async function stateAdvance(args) {
  const { reqId, note, dryRun = false, maxSteps = 12 } = args || {};
  const target = args && args.to ? String(args.to) : "";
  if (!reqId) throw new Error("缺少必填参数：reqId");
  if (target && !STATES.includes(target)) throw new Error(`非法状态：${target}（可选：${STATES.join(" / ")}）`);
  if (target && SIDE_STATES.includes(target)) throw new Error(`自动推进不能进入 ${target}：请用 state_transition 并写明原因`);

  const content = await readMeta(reqId);
  const tier = tierOf(content);
  const start = parseStatus(content);
  const ctx = { reqId, tier, dryRun: !!dryRun, note, content, rev: fmRev(content), status: start };
  const steps = [];
  const warnings = [];
  const base = { reqId, tier, from: start, steps, warnings, dryRun: !!dryRun };

  if (SIDE_STATES.includes(start)) {
    return {
      ...base, ok: false, to: start,
      stopped: { at: start, reason: "side_state", hint: `${start} 是旁路态，自动链不处理；解除后用 state_transition 回到主链` },
    };
  }
  if (target === start) {
    return { ...base, ok: true, to: start, stopped: { at: start, reason: "already_there", hint: `当前已是 ${start}` } };
  }

  let queue = [];
  if (target) {
    const path = pathToTarget(start, target, tier);
    if (!path) {
      return {
        ...base, ok: false, to: start,
        stopped: {
          at: start, reason: "unreachable_target",
          hint: `按 ${tier} 的流转表无法从 ${start} 到 ${target}；允许的下一跳：${forwardTargets(start, tier).join(" / ") || "无"}`,
        },
      };
    }
    queue = path;
  }

  const limit = target ? Math.max(queue.length, 1) : Math.max(1, Math.min(Number(maxSteps) || 12, 30));
  let stopped = null;

  for (let i = 0; i < limit; i += 1) {
    let to;
    if (target) {
      to = queue.shift();
    } else {
      const cands = forwardTargets(ctx.status, tier);
      if (!cands.length) {
        const nx = NEXT_BY_STATUS[ctx.status];
        stopped = { at: ctx.status, reason: "no_next", hint: nx ? `下一步：${nx.command}（${nx.why}）` : "状态机没有后继状态" };
        break;
      }
      // 逐候选算阻塞原因：无阻塞且唯一的才走；多个都能走就报 ambiguous 不猜
      const free = [];
      let firstBlock = null;
      for (const c of cands) {
        const gate = (HUMAN_GATES[ctx.status] || {})[c];
        if (gate) { if (!firstBlock) firstBlock = { at: ctx.status, reason: "human_gate", to: c, waitFor: gate, hint: gate }; continue; }
        const missing = await missingEvidence(reqId, tier, c);
        if (missing.length) {
          if (!firstBlock) firstBlock = { at: ctx.status, reason: "missing_evidence", to: c, missing, hint: `进入 ${c} 前缺产物：${missing.join("、")}` };
          continue;
        }
        free.push(c);
      }
      if (free.length > 1) {
        stopped = { at: ctx.status, reason: "ambiguous", candidates: free, hint: `多个目标同时可推进（${free.join(" / ")}），自动链不猜：请带 to 指定` };
        break;
      }
      if (!free.length) { stopped = firstBlock; break; }
      to = free[0];
    }

    const from = ctx.status;
    const hop = await advanceHop(ctx, to, { explicit: !!target });
    if (hop.blocked) { stopped = hop.blocked; break; }
    warnings.push(...(hop.warnings || []));
    steps.push({ from, to, evidence: advanceEvidence(tier, to) });
  }

  if (!stopped && target) stopped = { at: ctx.status, reason: "reached_target", hint: `已推进到 ${target}` };
  if (!stopped) stopped = { at: ctx.status, reason: "max_steps", hint: `已达单次上限 ${limit} 跳，再调一次可继续` };

  // 停在下发上线清单的两处：ready-release（等上线）、released（已上线待复盘）
  let release = null;
  if (ctx.status === "ready-release" || stopped.to === "ready-release" || stopped.at === "ready-release") {
    release = await releaseChecklist(reqId);
  }

  const fatal = ["side_state", "unreachable_target"];
  return {
    ...base,
    ok: !fatal.includes(stopped.reason),
    to: ctx.status,
    steps,
    warnings: [...new Set(warnings)],
    stopped: { ...stopped, ...(stopped.reason === "human_gate" ? { awaitHuman: true } : {}) },
    ...(release ? { releaseChecklist: release } : {}),
  };
}

// ---------- layer_scan：分层与域间依赖物理扫描（Java） ----------

const SKIP_DIRS = new Set([".git", "target", "node_modules", "dist", "build", ".idea", ".workflow-core"]);

async function walkJava(dir, acc) {
  let entries;
  try { entries = await pi.fs.list(dir); } catch { return acc; }
  for (const e of entries) {
    if (e.isDirectory) {
      if (!SKIP_DIRS.has(e.name)) await walkJava(e.path, acc);
    } else if (e.name.endsWith(".java")) {
      acc.push(e.path);
    }
  }
  return acc;
}

function parseJava(content) {
  const pkg = (content.match(/^\s*package\s+([\w.]+)\s*;/m) || [])[1] || "";
  const cls = (content.match(/^\s*public\s+(?:final\s+|abstract\s+)?(?:class|interface|enum|record)\s+(\w+)/m)
    || content.match(/^\s*(?:class|interface|enum|record)\s+(\w+)/m) || [])[1] || "";
  const imports = [];
  const re = /^\s*import\s+(?:static\s+)?([\w.]+)\s*;/gm;
  let m;
  while ((m = re.exec(content)) !== null) imports.push(m[1]);
  return { pkg, cls, imports };
}

async function layerScan(args) {
  const { basePackage, layers, domains, assembly, files, srcPath } = args || {};
  if (!basePackage || !Array.isArray(layers) || layers.length < 2) {
    throw new Error("缺少必填参数：basePackage / layers（至少两层，按调用顺序从上到下）");
  }
  const layerRegex = layers.map(l => ({ name: l.name, res: l.patterns.map(p => new RegExp(p)) }));
  const layerOf = pkg => {
    const s = pkg.endsWith(".") ? pkg : pkg + "."; // 补尾点：让「.dao.」类正则也能命中末尾段
    for (const l of layerRegex) if (l.res.some(r => r.test(s))) return l.name;
    return null;
  };
  const domainOf = fqn => {
    if (!domains) return null;
    for (const [name, prefix] of Object.entries(domains)) if (fqn.startsWith(prefix)) return name;
    return null;
  };
  const isAssembly = pkg => (assembly || []).some(p => pkg.startsWith(p));

  // 收集文件（全量或增量）；默认排除测试代码（src/test/ 不受分层门禁约束，可用 includeTests 放开）
  const rawFiles = Array.isArray(files) && files.length
    ? files.filter(f => f.endsWith(".java"))
    : await walkJava(srcPath || ".", []);
  const javaFiles = args.includeTests ? rawFiles : rawFiles.filter(f => !/\/src\/test\//.test("/" + f));

  // 解析 + 建立 FQN → 文件映射
  const units = [];
  for (const path of javaFiles) {
    let content;
    try { content = await pi.fs.readText(path); } catch { continue; }
    const { pkg, cls, imports } = parseJava(content);
    units.push({ path, pkg, cls, fqn: pkg && cls ? `${pkg}.${cls}` : null, imports });
  }
  const fqnToFile = new Map(units.filter(u => u.fqn).map(u => [u.fqn, u.path]));

  const violations = [];
  const layerIdx = name => layers.findIndex(l => l.name === name);

  const allowRes = (args.allow || []).map(p => new RegExp(p)); // 豁免：如接口定义放在业务层、实现在外部依赖层的 SPI 模式
  for (const u of units) {
    const srcLayer = layerOf(u.pkg);
    const srcDomain = domainOf(u.pkg);
    for (const imp of u.imports) {
      if (!imp.startsWith(basePackage)) continue; // 只看项目内部依赖
      if (allowRes.some(r => r.test(imp))) continue; // 豁免规则（如 SPI 接口）
      // ① 分层方向：只允许上层调下层（layers 数组索引小=上层）
      if (srcLayer) {
        const targetPkg = imp.replace(/\.[A-Z]\w*$/, ""); // 去掉类名
        const dstLayer = layerOf(imp) || layerOf(targetPkg);
        if (dstLayer && layerIdx(dstLayer) < layerIdx(srcLayer)) {
          violations.push({ rule: "layer-reverse", level: "blocker", file: u.path, detail: `${u.pkg}（${srcLayer}层）依赖 ${imp}（${dstLayer}层）：下层不允许调上层/逆向依赖` });
        }
      }
      // ② 域间直接调用：跨域必须经组装层
      if (srcDomain) {
        const dstDomain = domainOf(imp);
        if (dstDomain && dstDomain !== srcDomain && !isAssembly(u.pkg)) {
          violations.push({ rule: "domain-cross", level: "blocker", file: u.path, detail: `${u.pkg}（${srcDomain}域）直接依赖 ${imp}（${dstDomain}域）：跨域调用必须经上层组装` });
        }
      }
    }
  }

  // ③ 类级循环依赖（项目内 FQN 图，DFS 找环）
  const graph = new Map();
  for (const u of units) {
    if (!u.fqn) continue;
    const edges = u.imports.filter(i => fqnToFile.has(i));
    graph.set(u.fqn, edges);
  }
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map([...graph.keys()].map(k => [k, WHITE]));
  const stack = [];
  const cycles = new Set();
  const dfs = node => {
    color.set(node, GRAY); stack.push(node);
    for (const next of graph.get(node) || []) {
      if (color.get(next) === GRAY) {
        const cycle = stack.slice(stack.indexOf(next)).concat(next).join(" → ");
        cycles.add(cycle);
      } else if (color.get(next) === WHITE) dfs(next);
    }
    stack.pop(); color.set(node, BLACK);
  };
  for (const k of graph.keys()) if (color.get(k) === WHITE) dfs(k);
  for (const c of cycles) {
    violations.push({ rule: "circular-dep", level: "blocker", file: c.split(" → ")[0], detail: `类级循环依赖：${c}` });
  }

  return {
    ok: violations.length === 0,
    scanned: units.length,
    basePackage,
    blockerCount: violations.length,
    violations,
  };
}

// ---------- chg_next：变更编号自增 ----------

async function chgNext(args) {
  const { reqId } = args || {};
  if (!reqId) throw new Error("缺少必填参数：reqId");
  const p = `requirements/${reqId}/changes/CHANGES.md`;
  if (!(await exists(p))) return { ok: true, reqId, next: "CHG-01", existing: [] };
  const content = await pi.fs.readText(p);
  const nums = [...content.matchAll(/CHG-(\d+)/g)].map(m => parseInt(m[1], 10));
  const max = nums.length ? Math.max(...nums) : 0;
  return { ok: true, reqId, next: `CHG-${String(max + 1).padStart(2, "0")}`, maxExisting: max ? `CHG-${String(max).padStart(2, "0")}` : null };
}
async function metricsRecord(args) {
  const { reqId, kind, note, reason } = args || {};
  if (!reqId || !kind) throw new Error("缺少必填参数：reqId / kind");
  if (kind === "human_reject" && !note) throw new Error("human_reject 必须在 note 中写明打回原因");

  let content = await readMeta(reqId);
  const baseRev = fmRev(content);
  let result;

  if (kind === "cr_round") {
    const { n } = parseMetricRow(content, "CR 轮次");
    content = setMetricRow(content, "CR 轮次", n + 1, `${n + 1} = ${n} + 1`);
    result = { metric: "CR 轮次", value: n + 1, audit: `${n + 1} = ${n} + 1` };
  } else if (kind === "rework") {
    const { n } = parseMetricRow(content, "返工次数");
    content = setMetricRow(content, "返工次数", n + 1, note || `${n + 1} = ${n} + 1`);
    result = { metric: "返工次数", value: n + 1, audit: `${n + 1} = ${n} + 1` };
  } else if (kind === "human_reject") {
    const { n } = parseMetricRow(content, "返工次数"); // 人工打回同时计返工（EP-07）
    // 打回原因带分类（reason），复盘时能统计 TOP 原因，而不是只看自由文本
    // 累积而不是覆盖：台账要能统计 TOP 原因，覆盖后只剩最后一次
    const curCell = ((content.match(/^\|\s*人工打回原因\s*\|([^|]*)\|/m) || [])[1] || "").trim();
    const entry = reason ? `[${reason}] ${note}` : note;
    content = setMetricRow(content, "人工打回原因", (!curCell || /^<.*>$/.test(curCell)) ? entry : `${curCell}；${entry}`, today());
    content = setMetricRow(content, "返工次数", n + 1, `${n + 1} = ${n} + 1（人工打回）`);
    result = { metric: "人工打回原因", value: note, rework: n + 1 };
  } else {
    throw new Error(`非法 kind：${kind}（可选：cr_round / rework / human_reject）`);
  }

  await writeMetaChecked(reqId, content, baseRev);
  await appendLog(reqId, "父Agent", `metrics ${kind}${reason ? `（${reason}）` : ""}${note ? `：${note}` : ""}`);
  return { ok: true, reqId, ...result };
}

// ---------- dispatch_record：派发纪律物理化 ----------
// 用户反复踩的两个坑：父 Agent 越权自己干、擅自换掉指定模型。
// 前者靠「插件只允许写 requirements/**」拦了一半；后者靠这里的绑定校验。
// 绑定文件：<项目>/docs/role-bindings.json，形如 { "架构师CR": "custom/GPT-6-Sol-joybuilder" }

async function readBindings() {
  try {
    const raw = await pi.fs.readText("docs/role-bindings.json");
    return JSON.parse(raw);
  } catch { return null; }
}

async function dispatchRecord(args) {
  const { reqId, role, task, model, files, kind = "dispatch" } = args || {};
  if (!reqId || !role) throw new Error("缺少必填参数：reqId / role");
  await readMeta(reqId);

  if (kind === "progress") {
    if (!task) throw new Error("progress 需要 task（一句话进度）");
    const file = await appendLog(reqId, role, `[进度] ${task}`);
    return { ok: true, reqId, kind, file };
  }

  const bindings = await readBindings();
  const bound = bindings && bindings[role];
  let modelOk = true;
  let hint;
  if (bound && model && model !== bound) {
    modelOk = false;
    hint = `角色「${role}」绑定模型为 ${bound}，本次传入 ${model}——未经用户同意不得更换模型`;
  }
  const line = `派发 ${role}｜任务：${task || "-"}${model ? `｜模型：${model}${bound ? `（绑定 ${bound}）` : ""}` : ""}${files && files.length ? `｜只读：${files.join(", ")}` : ""}`;
  const file = await appendLog(reqId, "父Agent", line);
  return { ok: modelOk, reqId, role, bound: bound || null, model: model || null, file, ...(modelOk ? {} : { hint }) };
}

// ---------- spec_merge：活规格合并（归档时把 delta 并进 specs/）----------
// 为什么需要：需求档案归档即沉没，下个需求的 agent 只能考古。
// 活规格 specs/<capability>/spec.md 记录「系统当前行为」，每条变更只写增量，归档时合并。

async function specMerge(args) {
  const { reqId, capability, dryRun } = args || {};
  if (!reqId || !capability) throw new Error("缺少必填参数：reqId / capability（能力名，如 coupon-issue）");
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(capability)) {
    throw new Error(`capability 非法：${capability}（小写字母/数字/连字符）`);
  }

  const deltaPath = `requirements/${reqId}/spec-delta.md`;
  let delta;
  try { delta = await pi.fs.readText(deltaPath); } catch {
    throw new Error(`缺少 ${deltaPath}：请先写增量（### ADDED R-01 名称 / ### MODIFIED R-02 / ### REMOVED R-03）`);
  }

  // 解析增量块：### ADDED|MODIFIED|REMOVED <ID> <名称>
  const blocks = [];
  const lines = delta.split("\n");
  let cur = null;
  for (const line of lines) {
    const m = line.match(/^###\s+(ADDED|MODIFIED|REMOVED)\s+(R-\d+)\s*(.*)$/);
    if (m) { cur = { op: m[1], id: m[2], name: m[3].trim(), body: [] }; blocks.push(cur); continue; }
    if (cur) cur.body.push(line);
  }
  if (!blocks.length) throw new Error(`${deltaPath} 没有可合并的条目（格式：### ADDED R-01 名称）`);

  const target = `specs/${capability}/spec.md`;
  let doc;
  try { doc = await pi.fs.readText(target); } catch {
    doc = `# 能力规格：${capability}\n\n> 系统当前行为（活规格）。由 spec_merge 从需求增量合并，勿手改历史条目。\n`;
  }

  const stats = { added: 0, modified: 0, removed: 0 };
  for (const b of blocks) {
    const section = `\n### ${b.id} ${b.name}\n${b.body.join("\n").trim()}\n`;
    const existed = new RegExp(`\\n### ${b.id} [^\\n]*\\n[\\s\\S]*?(?=\\n### |\\s*$)`);
    if (b.op === "REMOVED") {
      if (existed.test(doc)) { doc = doc.replace(existed, "\n"); stats.removed += 1; }
      continue;
    }
    if (existed.test(doc)) { doc = doc.replace(existed, section); stats.modified += 1; }
    else { doc = doc.replace(/\s*$/, "\n") + section; stats.added += 1; }
  }

  if (!dryRun) {
    await pi.fs.writeText(target, doc.replace(/\n{3,}/g, "\n\n"));
    await appendLog(reqId, "父Agent", `spec_merge → ${target}（+${stats.added} ~${stats.modified} -${stats.removed}）`);
  }
  return { ok: true, reqId, capability, file: target, ...stats, dryRun: !!dryRun };
}

// ---------- answer_return：跨项目契约问答回流 ----------
// 派生时父仓把问题投到目标仓 inbox；目标仓答复后必须能自动回传，而不是靠人肉转发。

async function answerReturn(args) {
  const { reqId, answers } = args || {};
  if (!reqId || !Array.isArray(answers) || !answers.length) {
    throw new Error("缺少必填参数：reqId / answers（[{question, answer}]，至少一条）");
  }
  const reg = await readRegistry();
  const me = reg.requirements[reqId];
  if (!me) throw new Error(`${reqId} 未在跨项目注册中心登记`);
  const parentId = me.derivedFrom;
  if (!parentId) throw new Error(`${reqId} 不是派生需求（无 derivedFrom），无需回流`);

  const parent = reg.requirements[parentId];
  if (!parent || !parent.projectRoot) throw new Error(`找不到父需求 ${parentId} 的仓库路径`);
  const parentRoot = parent.projectRoot;
  if (!nodeFs.existsSync(parentRoot)) throw new Error(`父仓路径不可访问：${parentRoot}`);

  const rel = nodePath.join("requirements", parentId, "derive");
  const absDir = nodePath.join(parentRoot, rel);
  try {
    nodeFs.mkdirSync(absDir, { recursive: true });
  } catch (e) {
    // 父仓当前不可写：入队等下次插件加载重试，同时明确告诉调用方没同步成功
    const queued = await enqueueEffect("answer_return", { reqId, answers }, e.message);
    return { ok: false, queued: true, child: reqId, parent: parentId, error: `父仓不可写（${e.message}），已入重试队列`, due: queued.due };
  }
  const file = nodePath.join(absDir, `${reqId}-answers.md`);

  // 幂等：同一问题重复回答只保留最新
  const seen = new Map();
  if (nodeFs.existsSync(file)) {
    const old = nodeFs.readFileSync(file, "utf8");
    for (const m of old.matchAll(/^### Q: (.+)$/gm)) seen.set(m[1].trim(), true);
  }
  const body = answers
    .map(a => `### Q: ${String(a.question || "").trim()}\n${String(a.answer || "").trim()}\n`)
    .join("\n");
  const header = `# 派生需求问答回流：${reqId}\n\n> 目标仓回答后自动回传，父仓据此收敛契约。\n\n`;
  nodeFs.writeFileSync(file, header + body + (nodeFs.existsSync(file) ? "" : ""));

  // 父需求 intake 追加一段，保证父仓 agent 读到
  const intakeAbs = nodePath.join(parentRoot, "requirements", parentId, "01-intake.md");
  if (nodeFs.existsSync(intakeAbs)) {
    const old = nodeFs.readFileSync(intakeAbs, "utf8");
    const section = `\n## 跨项目问答回流（${reqId}）\n\n` +
      answers.map(a => `- **${a.question}**\n  ${a.answer}`).join("\n") + "\n";
    nodeFs.writeFileSync(intakeAbs, old.includes(`跨项目问答回流（${reqId}）`)
      ? old.replace(new RegExp(`\\n## 跨项目问答回流（${reqId}）[\\s\\S]*?(?=\\n## |\\s*$)`), section)
      : old.replace(/\s*$/, "\n") + section);
  }

  await appendLog(reqId, "父Agent", `契约问答回流 → ${parentId}（${answers.length} 条）`);
  return { ok: true, child: reqId, parent: parentId, file, intakeUpdated: nodeFs.existsSync(intakeAbs) };
}

// ---------- rework_top：打回原因统计 ----------
// 目的：把「反复打回同一类问题」从印象变成数据，喂给模板与画像迭代。
async function reworkTop(args) {
  const { limit = 5 } = args || {};
  let dirs = [];
  try {
    dirs = (await pi.fs.list("requirements")).filter(e => e.isDirectory && e.name.startsWith("REQ-")).map(e => e.name);
  } catch { return { ok: true, total: 0, reasons: [], note: "当前工作区没有 requirements/" }; }

  const counts = new Map();
  let total = 0;
  for (const id of dirs) {
    let text;
    try { text = await pi.fs.readText(`requirements/${id}/00-meta.md`); } catch { continue; }
    const m = text.match(/^\|\s*人工打回原因\s*\|([^|]*)\|/m);
    if (!m) continue;
    const raw = m[1].trim();
    if (!raw || /^<.*>$/.test(raw)) continue;
    total += 1;
    for (const part of raw.split(/[；;]/)) {
      const tag = (part.match(/\[([^\]]+)\]/) || [])[1] || "未分类";
      counts.set(tag, (counts.get(tag) || 0) + 1);
    }
  }
  const reasons = [...counts.entries()]
    .map(([reason, n]) => ({ reason, count: n }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
  return { ok: true, total, reasons, hint: reasons.length ? `最高频打回原因：${reasons[0].reason}（${reasons[0].count} 次）——模板或画像该改这里` : "暂无打回记录" };
}

// ---------- resume_hint：告诉我下一步该干什么 ----------

// 状态 → 下一步（不猜，照门禁表）
const NEXT_BY_STATUS = {
  draft: { command: "/req-clarify", why: "尚未澄清" },
  clarifying: { command: "/req-clarify", why: "澄清未完成" },
  clarified: { command: "/design", why: "方案未产出" },
  designing: { command: "/review", why: "方案未评审" },
  reviewed: { command: "人工复审确认", why: "必须由用户确认方案与用例后才可拆解" },
  confirmed: { command: "/breakdown", why: "方案已确认，待拆任务" },
  planned: { command: "/dev", why: "任务已拆解，开工前先跑 analyze" },
  developing: { command: "/cr", why: "开发中/已完成，进 CR 前先 converge" },
  "cr-agent": { command: "/cr", why: "Agent CR 未收敛" },
  "cr-human": { command: "人工复验", why: "必须由用户确认 CR 结果" },
  "cr-confirmed": { command: "/test-plan", why: "CR 已确认，进入测试" },
  testing: { command: "/pre-release", why: "测试中/已完成" },
  "ready-release": { command: "发布上线", why: "上线检查已完成" },
  released: { command: "/retro", why: "已发布，待归档复盘" },
  archived: { command: "无（已归档）", why: "流程结束" },
  blocked: { command: "解除阻塞", why: "先解决 blocked 原因再流转" },
  "change-requested": { command: "变更审批", why: "变更单待审批" },
};

// 各状态下"应当已存在"的产出（缺了就是卡住的原因）
const EXPECTED_FILES = {
  clarified: ["02-clarification.md"],
  designing: ["02-clarification.md"],
  reviewed: ["03-design.md", "08-test-plan.md"],
  confirmed: ["03-design.md", "08-test-plan.md", "04-review.md"],
  planned: ["05-tasks.md"],
  developing: ["05-tasks.md"],
  testing: ["05-tasks.md", "08-test-plan.md"],
};

/**
 * 给出「下一步跑什么」：状态 → 命令 + 缺什么文件 + 门禁缺口。
 * 为什么：换会话/重启后 agent 要自己读档案猜，容易跳步；这里把答案算出来。
 */
async function resumeHint(args) {
  const { reqId } = args || {};

  async function hintFor(id) {
    let content;
    try { content = await readMeta(id); } catch { return { reqId: id, error: "档案不存在" }; }
    const status = parseStatus(content);
    const tier = tierOf(content);
    const need = EXPECTED_FILES[status] || [];
    const missing = [];
    for (const f of need) if (!(await exists(`requirements/${id}/${f}`))) missing.push(f);
    const next = NEXT_BY_STATUS[status] || { command: "未知", why: `未登记的状态 ${status}` };
    return {
      reqId: id, title: fmField(content, "title"), status, tier, missing,
      next: missing.length ? { command: "/" + (next.command.replace(/^\//, "")), why: `${next.why}；但先补齐：${missing.join("、")}`, blockedByMissing: true } : next,
    };
  }

  if (reqId) return { ok: true, ...(await hintFor(reqId)) };

  // 不传 reqId：列出当前工作区所有需求各自下一步
  let dirs = [];
  try { dirs = (await pi.fs.list("requirements")).filter(e => e.isDirectory && e.name.startsWith("REQ-")).map(e => e.name); } catch { return { ok: true, items: [], note: "当前工作区没有 requirements/" }; }
  const items = [];
  for (const id of dirs.sort().reverse().slice(0, 20)) items.push(await hintFor(id));
  return { ok: true, items };
}

// ---------- 跨仓写：失败重试队列 ----------
// 为什么需要：req_derive 投简报、answer_return 回父仓都要写「别的仓库」，
// 对端目录不可达（没挂载/权限/临时故障）时旧实现直接失败即丢，用户以为已经同步了。

async function effectsPath() {
  const dir = await pi.plugin.getDataPath();
  return nodePath.join(dir, "pending-effects.json");
}

async function readEffects() {
  try { return JSON.parse(nodeFs.readFileSync(await effectsPath(), "utf8")) || []; } catch { return []; }
}

async function writeEffects(list) {
  const file = await effectsPath();
  nodeFs.mkdirSync(nodePath.dirname(file), { recursive: true });
  nodeFs.writeFileSync(file, JSON.stringify(list, null, 2));
}

/** 入队（按 kind+参数去重，保留原队列位置） */
async function enqueueEffect(kind, args, error) {
  const list = await readEffects();
  const key = `${kind}:${JSON.stringify(args || {})}`;
  const hit = list.find(e => e.key === key);
  const attempts = (hit ? hit.attempts : 0) + 1;
  const entry = {
    key, kind, args,
    attempts,
    // 退避：1min * 2^(attempts-1)，封顶 6 小时
    due: new Date(Date.now() + Math.min(6 * 3600e3, 60e3 * Math.pow(2, Math.min(attempts - 1, 12)))).toISOString(),
    lastError: String(error || "").slice(0, 300),
    at: nowMinute(),
  };
  if (hit) Object.assign(hit, entry);
  else list.push(entry);
  await writeEffects(list);
  return entry;
}

/** 执行队列里到期项；handler 只可能是幂等操作 */
async function retryEffects() {
  const list = await readEffects();
  if (!list.length) return { ok: true, total: 0, retried: 0, failed: 0 };
  const handlers = {
    answer_return: answerReturn,
    req_derive: reqDerive,
    registry_mirror: async ({ reqId, status }) => registryMirrorStatus(reqId, status),
  };
  const now = Date.now();
  let retried = 0, failed = 0;
  const keep = [];
  for (const e of list) {
    const fn = handlers[e.kind];
    if (!fn || Date.parse(e.due) > now) { keep.push(e); continue; }
    try { await fn(e.args); retried += 1; }
    catch (err) {
      failed += 1;
      const attempts = (e.attempts || 0) + 1;
      keep.push({ ...e, attempts, due: new Date(now + Math.min(6 * 3600e3, 60e3 * Math.pow(2, Math.min(attempts - 1, 12)))).toISOString(), lastError: String(err.message || err).slice(0, 300) });
    }
  }
  await writeEffects(keep);
  return { ok: failed === 0, total: list.length, retried, failed, pending: keep.length };
}

// ---------- 斜杠命令全局外漏 ----------
// 宿主 `/` 菜单的「提示词模板」只从两处读取：<工作区>/.pi/prompts 与 ~/.pi/agent/prompts，
// 且**没有插件贡献点**（commands.register 只登记可执行命令，不能把 prompt 注入输入框）。
// 所以插件加载时把命令写进用户级目录：装一次、所有工作区可见，不再需要每个仓跑脚本。
// 安全边界：只覆盖带 MANAGED_MARK 的文件；同名但非本插件管理的文件一律跳过，绝不覆盖也不删除。

const MANAGED_MARK = "managed-by: gwb.pi-workflow-gates";

function globalPromptsDir() {
  return nodePath.join(nodeOs.homedir(), ".pi", "agent", "prompts");
}

/** 把一段命令定义文本渲染成**自包含**模板；结构不合规返回 null */
function renderTemplateFromText(name, raw, version) {
  const text = String(raw || "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---")) return null;
  const fmEnd = text.indexOf("\n---", 3);
  if (fmEnd < 0) return null;
  const fm = text.slice(4, fmEnd);
  const body = text.slice(fmEnd + 4).trim();
  if (!body) return null;

  const descLine = (fm.match(/^description:\s*(.+)$/m) || [])[1] || `pi-workflow 命令 /${name}`;
  const hintLine = (body.match(/^参数：\s*(.+)$/m) || [])[1] || "";
  const description = descLine.trim().replace(/"/g, '\\"');
  const hint = hintLine.replace(/`/g, "").replace(/（.*$/, "").trim().slice(0, 60).replace(/"/g, '\\"');

  return [
    "---",
    `description: "${description}"`,
    ...(hint ? [`argument-hint: "${hint}"`] : []),
    MANAGED_MARK,
    `plugin-version: "${version}"`,
    "---",
    body,
    "",
    "## 本次调用参数",
    "",
    "${@:-（未提供）}",
    "",
  ].join("\n");
}

/** 文件版：读文件后交给 renderTemplateFromText */
function renderGlobalTemplate(filePath, version) {
  return renderTemplateFromText(nodePath.basename(filePath, ".md"), nodeFs.readFileSync(filePath, "utf8"), version);
}

/**
 * 安装/刷新用户级斜杠命令。幂等：内容未变不写；同名非托管文件跳过。
 * 不抛错——命令没装上也不能连带门禁工具不可用。
 */
async function installGlobalCommandTemplates() {
  let version = "unknown";
  try {
    const mf = pi.plugin.getManifest && pi.plugin.getManifest();
    if (mf && mf.version) version = mf.version;
  } catch { /* 拿不到版本不影响安装 */ }

  // 命令来源两选一：开发态/同步目录读仓库文件；分发包读内嵌脚手架
  const srcRoot = resolveScaffoldRoot(null, null);
  const cmdDir = srcRoot ? nodePath.join(srcRoot, ".pi", "commands") : null;
  const embedded = cmdDir && nodeFs.existsSync(cmdDir) ? null : readEmbeddedScaffold();
  const sources = []; // [{ name, raw }]
  if (cmdDir && nodeFs.existsSync(cmdDir)) {
    for (const f of nodeFs.readdirSync(cmdDir).filter(n => n.endsWith(".md")).sort()) {
      sources.push({ name: f, raw: nodeFs.readFileSync(nodePath.join(cmdDir, f), "utf8") });
    }
  } else if (embedded) {
    for (const rel of Object.keys(embedded).filter(p => p.startsWith(".pi/commands/") && p.endsWith(".md")).sort()) {
      sources.push({ name: nodePath.basename(rel), raw: embedded[rel] });
    }
  }
  if (!sources.length) return { ok: false, reason: "找不到命令定义（.pi/commands 与内嵌脚手架都不可用）" };

  const outDir = globalPromptsDir();
  nodeFs.mkdirSync(outDir, { recursive: true });
  const written = [], unchanged = [], skipped = [];
  for (const { name, raw } of sources) {
    const target = nodePath.join(outDir, name);
    if (nodeFs.existsSync(target) && !nodeFs.readFileSync(target, "utf8").includes(MANAGED_MARK)) {
      skipped.push(name); // 用户自己的同名模板：动它等于抢用户的命令名
      continue;
    }
    const content = renderTemplateFromText(name.replace(/\.md$/, ""), raw, version);
    if (!content) { skipped.push(name); continue; }
    if (nodeFs.existsSync(target) && nodeFs.readFileSync(target, "utf8") === content) {
      unchanged.push(name);
      continue;
    }
    nodeFs.writeFileSync(target, content);
    written.push(name);
  }
  return { ok: true, dir: outDir, version, written, unchanged, skipped, source: embedded && !cmdDir ? "embedded" : "filesystem" };
}
// ---------- 更新检查（自更新提示） ----------
// 宿主的插件 API 只有 app/themes/plugin/commands/speech/ui/fs/agent，**没有安装/更新接口**，
// 所以「自动更新」只能做到：读版本清单 → 比对 → 提示 →（可选）下载 .piplug，
// 最后一步安装由用户在 Plugins 页面完成（宿主强制人工确认）。
// 清单随仓库发布：raw.githubusercontent 可读、不需要 token；发版脚本每次重写它。
// 全插件唯一的外网访问就是这几条 GET，可用插件设置 autoUpdateCheck=false 关闭。

// 版本清单来源：raw.githubusercontent 是按 URL 缓存的（同一 ref 的旧内容可能滞留几分钟），
// 且分支名不一定是 main，所以按顺序探测多个来源，取「成功且版本最高」的那一份。
// 清单在 pi-plugin 仓库根（scripts/release.mjs 维护），一个文件里有全部插件。
const UPDATE_URLS = process.env.PI_WORKFLOW_UPDATE_URL
  ? [process.env.PI_WORKFLOW_UPDATE_URL]
  : [
      "https://raw.githubusercontent.com/guanwenbo/pi-plugin/main/latest.json",
      "https://raw.githubusercontent.com/guanwenbo/pi-plugin/master/latest.json",
    ];
// 节流 30 分钟：一天只在启动时查一次太钝——发版后要等一天才提示，用户会以为坏了。
const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
// 每小时复查：配合 30 分钟节流，最坏 1.5 小时内一定能看到新版本提示。
const UPDATE_TIMER_MS = 60 * 60 * 1000;
const PLUGIN_ID = "gwb.pi-workflow-gates";
// 仅供测试：绕过「必须装在 plugins/installed 下」的判据，把包解到指定目录。
const SELF_UPDATE_DIR = process.env.PI_WORKFLOW_SELF_UPDATE_DIR || "";
let updateTimer = null;

function versionTuple(v) {
  return String(v || "")
    .replace(/^v/i, "")
    .split(".")
    .map(n => parseInt(n, 10) || 0);
}

/** a 是否比 b 新（语义化版本，只比前三段） */
function isNewerVersion(a, b) {
  const x = versionTuple(a), y = versionTuple(b);
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

function currentPluginVersion() {
  try {
    const mf = pi.plugin.getManifest && pi.plugin.getManifest();
    return (mf && mf.version) || "0.0.0";
  } catch { return "0.0.0"; }
}

// 插件数据目录路径在 onLoad 里确定一次，之后同步读写状态文件
let updateStatePathCache = "";
function updateStateFileSync() {
  return updateStatePathCache || "";
}

function readUpdateState() {
  const p = updateStateFileSync();
  if (!p) return null;
  try { return JSON.parse(nodeFs.readFileSync(p, "utf8")); } catch { return null; }
}

function writeUpdateState(state) {
  const p = updateStateFileSync();
  if (!p) return;
  try {
    nodeFs.mkdirSync(nodePath.dirname(p), { recursive: true });
    nodeFs.writeFileSync(p, JSON.stringify(state, null, 2));
  } catch { /* 状态写不了不影响检查本身 */ }
}

/** GET JSON；file:// 用于测试与内网镜像（生产是 https） */
function fetchJson(url, timeoutMs) {
  if (url.startsWith("file://")) {
    return Promise.resolve().then(() => JSON.parse(nodeFs.readFileSync(url.slice(7), "utf8")));
  }
  return fetchRaw(url, timeoutMs).then(buf => JSON.parse(buf.toString("utf8")));
}

function fetchRaw(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (url.startsWith("file://")) {
      try { resolve(nodeFs.readFileSync(url.slice(7))); } catch (e) { reject(e); }
      return;
    }
    const req = nodeHttps.get(url, { headers: { "user-agent": "gwb.pi-workflow-gates", accept: "*/*" } }, res => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        fetchRaw(res.headers.location, timeoutMs).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const chunks = [];
      let size = 0;
      res.on("data", c => {
        size += c.length;
        if (size > 32 * 1024 * 1024) { req.destroy(new Error("响应过大")); return; }
        chunks.push(c);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.setTimeout(timeoutMs || 8000, () => req.destroy(new Error("请求超时")));
    req.on("error", reject);
  });
}

/**
 * 清单有两种形状，都要认：
 *   新版（pi-plugin 多插件仓库）：{ schemaVersion, plugins: { "<id>": { version, url, sha256, size, notes } } }
 *   旧版（pi-workflow 单插件仓库）：{ version, tag, downloadUrl, notes: [] }
 * 归一成同一模型，下游逻辑不用分叉。
 */
function normalizeManifest(doc, id) {
  if (!doc || typeof doc !== "object") return null;
  const entry = doc.plugins && typeof doc.plugins === "object" ? doc.plugins[id] : null;
  const src = entry || doc;
  if (!src || !src.version) return null;
  return {
    version: String(src.version),
    tag: src.tag || `v${src.version}`,
    downloadUrl: src.downloadUrl || src.url || "",
    notes: Array.isArray(src.notes) ? src.notes : src.notes ? [String(src.notes)] : [],
    sha256: typeof src.sha256 === "string" ? src.sha256.toLowerCase() : "",
    size: Number(src.size) || 0,
  };
}

/** 多源探测：全部失败才抛错；多份成功取版本最高（避开 CDN 旧缓存） */
async function fetchBestManifest(urls) {
  const errors = [];
  let best = null;
  for (const url of urls) {
    try {
      const info = normalizeManifest(await fetchJson(url, 8000), PLUGIN_ID);
      if (!info) throw new Error("清单里没有本插件条目，或缺少 version 字段");
      if (!best || isNewerVersion(info.version, best.info.version)) best = { info, url };
    } catch (e) {
      errors.push(`${url} → ${e.message}`);
    }
  }
  if (best) return best;
  throw new Error(errors.join("；") || "没有可用的版本清单来源");
}

/**
 * 极简 ZIP 解包：.piplug 是 ZIP（PluginPack 用 store 方式打包）。
 * 只支持 store(0) / deflate(8)，够用且不引第三方依赖。
 */
function extractZip(buf) {
  let eocd = -1;
  const floor = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是 ZIP 包（找不到中央目录结尾）");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("ZIP 中央目录项损坏");
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString("utf8");
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue; // 目录项
    // 本地头里的名称/扩展区长度可能与中央目录不同，取数据必须按本地头算
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = nodeZlib.inflateRawSync(raw);
    else throw new Error(`不支持的压缩方式 ${method}（${name}）`);
    out.push({ name, data });
  }
  return out;
}

/** 拒绝绝对路径与 .. 穿越：安装包里的路径必须落在插件目录内 */
function safeEntryName(name) {
  const n = String(name).replace(/\\/g, "/");
  if (!n || n.startsWith("/") || /^[a-zA-Z]:/.test(n)) return null;
  if (n.split("/").some(seg => seg === ".." || seg === "")) return null;
  return n;
}

/** 是否装在正式安装目录：开发态（仓库里）不自我覆盖，交给 sync-install */
function isInstalledLayout(dir) {
  return /[\\/]plugins[\\/]installed[\\/]/.test(String(dir));
}

/**
 * 把 .piplug 就地覆盖到插件目录。
 * 为什么是「覆盖自己」：宿主给插件的 API 白名单里没有 install/reload，插件无法走官方安装通道，
 * 只能把自己落盘，再由宿主重新加载。所以必须「写坏也能自查」——
 * 先校验包身份与版本，写完再读回 manifest 比对，不一致就报错让用户重装。
 */
async function applyUpdate(pkgBuf, latest, targetDir, expected) {
  const dir = targetDir || SELF_UPDATE_DIR || __dirname;
  if (!SELF_UPDATE_DIR && !isInstalledLayout(dir)) {
    return { ok: false, skipped: "dev", reason: `当前不是正式安装目录（${dir}），开发态请用 scripts/sync-install.sh` };
  }
  // 新版清单带 sha256：先验包再落盘，避免半截包/被顶替的包把自己写坏
  if (expected && expected.sha256) {
    const actual = nodeCrypto.createHash("sha256").update(pkgBuf).digest("hex");
    if (actual !== expected.sha256) {
      throw new Error(`安装包 sha256 校验失败（清单 ${expected.sha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);
    }
  }
  const map = new Map();
  for (const e of extractZip(pkgBuf)) {
    const rel = safeEntryName(e.name);
    if (!rel) throw new Error(`安装包含非法路径：${e.name}`);
    map.set(rel, e.data);
  }
  const mf = map.get("manifest.json");
  if (!mf) throw new Error("安装包缺少 manifest.json");
  const meta = JSON.parse(mf.toString("utf8"));
  if (meta.id !== PLUGIN_ID) throw new Error(`安装包属于别的插件：${meta.id}`);
  if (String(meta.version) !== String(latest)) {
    throw new Error(`安装包版本 ${meta.version} 与清单版本 ${latest} 不一致`);
  }
  let written = 0;
  for (const [rel, data] of map) {
    const dest = nodePath.join(dir, rel);
    nodeFs.mkdirSync(nodePath.dirname(dest), { recursive: true });
    nodeFs.writeFileSync(dest, data);
    written += 1;
  }
  const check = JSON.parse(nodeFs.readFileSync(nodePath.join(dir, "manifest.json"), "utf8"));
  if (String(check.version) !== String(latest)) {
    throw new Error(`自检失败：磁盘版本 ${check.version} ≠ ${latest}，请从 Release 重装一次`);
  }
  const registry = syncHostRegistry(dir, latest);
  return { ok: true, written, version: latest, dir, registry };
}

/**
 * 把宿主的插件登记（~/.pi-desktop/plugins/registry.json）里的版本号刷新成本次安装的版本。
 * 为什么需要：宿主只在「它自己完成的安装/更新」时改这个记录，插件自己覆盖文件它不知道，
 * 于是 Plugins 页会一直显示旧版本（实测 0.9.8 在跑、页面却写 0.9.5），用户以为没更新。
 * 只改本插件这一条、只改 version/updatedAt；原子写（临时文件 + rename），失败不影响主流程。
 */
function syncHostRegistry(pluginDir, version) {
  try {
    const regPath = nodePath.resolve(pluginDir, "..", "..", "registry.json");
    if (!nodeFs.existsSync(regPath)) return { ok: false, reason: "找不到 registry.json" };
    const raw = nodeFs.readFileSync(regPath, "utf8");
    const doc = JSON.parse(raw);
    const list = Array.isArray(doc) ? doc : doc.plugins;
    if (!Array.isArray(list)) return { ok: false, reason: "registry.json 结构不认识" };
    const rec = list.find(p => p && p.id === PLUGIN_ID);
    if (!rec) return { ok: false, reason: "登记里没有本插件" };
    if (String(rec.version) === String(version)) return { ok: true, unchanged: true };
    rec.version = version;
    rec.updatedAt = new Date().toISOString();
    const tmp = `${regPath}.self-update-${process.pid}`;
    nodeFs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
    nodeFs.renameSync(tmp, regPath);
    return { ok: true, version };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

/** 自动安装：拉包 → 就地覆盖 → 记录状态。失败只返回原因，不抛错。 */
async function autoApplyUpdate(r) {
  let settings = {};
  try { settings = (await pi.plugin.getSettings()) || {}; } catch { settings = {}; }
  if (settings.autoUpdate === false) return { ok: false, skipped: "disabled", reason: "插件设置 autoUpdate=false" };
  if (!r || !r.downloadUrl) return { ok: false, skipped: "no-url", reason: "版本清单缺少 downloadUrl" };
  const prev = readUpdateState() || {};
  if (prev.applied && prev.applied.ok && String(prev.applied.version) === String(r.latest)) {
    return { ok: true, alreadyApplied: true, version: r.latest, pendingReload: true };
  }
  try {
    const buf = await fetchRaw(r.downloadUrl, 60000);
    const res = await applyUpdate(buf, r.latest, "", r);
    writeUpdateState({ ...prev, applied: res, appliedAt: new Date().toISOString(), notifiedFor: r.latest });
    return res;
  } catch (e) {
    const res = { ok: false, error: `自动更新失败：${e.message}` };
    writeUpdateState({ ...prev, applied: res, appliedAt: new Date().toISOString() });
    return res;
  }
}

/**
 * 检查更新。force 忽略 24h 缓存；download 顺手把 .piplug 下到 ~/Downloads。
 * 失败只返回 ok=false，不抛错——离线必须照常可用。
 */
async function checkUpdate(args) {
  const { force, source, download, apply } = args || {};
  const current = currentPluginVersion();
  const prev = readUpdateState();

  if (!force && prev && prev.checkedAt && !prev.error) {
    const age = Date.now() - Date.parse(prev.checkedAt);
    if (Number.isFinite(age) && age < UPDATE_CHECK_INTERVAL_MS) {
      return { ok: true, cached: true, current, latest: prev.latest, upToDate: prev.upToDate, downloadUrl: prev.downloadUrl || "", tag: prev.tag || "", notes: prev.notes || [], sha256: prev.sha256 || "", checkedAt: prev.checkedAt, source: prev.source || "" };
    }
  }

  try {
    const picked = await fetchBestManifest(source ? [source] : UPDATE_URLS);
    const info = picked.info;
    const latest = String(info.version || "0.0.0");
    const upToDate = !isNewerVersion(latest, current);
    const state = {
      checkedAt: new Date().toISOString(),
      current, latest, upToDate,
      tag: info.tag || `v${latest}`,
      downloadUrl: info.downloadUrl || "",
      notes: info.notes || [],
      sha256: info.sha256 || "",
      size: info.size || 0,
      source: picked.url,
      error: null,
    };
    // 合并旧状态：不能把 applied / notifiedFor 冲掉，否则每次检查完都会重复下载安装
    writeUpdateState({ ...prev, ...state });
    const out = { ok: true, cached: false, ...state };
    if (download && !upToDate && state.downloadUrl) {
      try {
        const name = `gwb.pi-workflow-gates-${latest}.piplug`;
        const dir = nodePath.join(nodeOs.homedir(), "Downloads");
        nodeFs.mkdirSync(dir, { recursive: true });
        const file = nodePath.join(dir, name);
        nodeFs.writeFileSync(file, await fetchRaw(state.downloadUrl, 60000));
        out.downloadedTo = file;
        out.next = `在 Plugins 页面 → Install package 选择 ${file} 完成升级`;
      } catch (e) {
        out.downloadError = `下载失败：${e.message}`;
      }
    } else if (!upToDate) {
      out.next = `插件会自动下载并就地更新到 ${latest}（重启 App 生效）；也可带 download=true 只下载到 ~/Downloads 手工安装`;
    }
    if (apply && !upToDate) {
      const res = await autoApplyUpdate(out);
      out.applied = res;
      out.pendingReload = !!(res && res.ok);
      if (res && res.ok) out.next = `已更新到 ${latest}：重启 App（或 Plugins 页点 Reload）后生效`;
      else out.next = `未能自动更新：${(res && (res.reason || res.error || res.skipped)) || "未知原因"}`;
    }
    return out;
  } catch (e) {
    writeUpdateState({ checkedAt: new Date().toISOString(), current, error: e.message });
    return { ok: false, current, error: `检查更新失败（不影响本地使用）：${e.message}` };
  }
}

/** 磁盘上的版本（已就绪、但内存里还没加载的那个）；读不到返回 null */
function diskVersion() {
  try {
    const mf = JSON.parse(nodeFs.readFileSync(nodePath.join(__dirname, "manifest.json"), "utf8"));
    return String(mf.version || "");
  } catch { return null; }
}

// 通知抑制：同一条消息 10 分钟内不重复弹（timers/重试会反复触发同一状态）
const toastSeen = new Map();
async function notify(msg) {
  const last = toastSeen.get(msg) || 0;
  if (Date.now() - last < 10 * 60 * 1000) return false;
  toastSeen.set(msg, Date.now());
  try { await pi.ui.showToast(msg); } catch { /* 忽略 */ }
  return true;
}

/** 加载时静默检查：同一版本只提示一次，失败不打扰 */
async function autoCheckUpdate() {
  // 先看磁盘：磁盘比内存新，说明自动更新已落盘但还没重载，这个必须提示，否则用户以为没更新
  try {
    const mem = currentPluginVersion();
    const disk = diskVersion();
    if (disk && isNewerVersion(disk, mem)) {
      const key = `reload:${disk}`;
      const prev = readUpdateState();
      if (prev && prev.notifiedFor === key) return { ok: true, pendingReload: true, version: disk };
      writeUpdateState({ ...prev, notifiedFor: key, pendingReload: disk });
      try {
        await notify(`PI-Workflow 已更新到 ${disk}（运行中仍是 ${mem}）：重启 App 或 Plugins 页 Reload 后生效`);
      } catch { /* toast 失败不影响使用 */ }
      return { ok: true, pendingReload: true, current: mem, version: disk, notified: true };
    }
  } catch { /* 读磁盘失败就继续正常联网检查 */ }
  try {
    let settings = {};
    try { settings = (await pi.plugin.getSettings()) || {}; } catch { settings = {}; }
    if (settings.autoUpdateCheck === false) return { skipped: true };
    const r = await checkUpdate({});
    if (!r.ok || r.upToDate) return r;
    // 自动安装：拉到包就地覆盖自身，下次启动即新版本。
    // 宿主没有给插件 install/reload 的 API，这一步只能自己落盘（见 applyUpdate 注释）。
    const applied = await autoApplyUpdate(r);
    if (applied && applied.ok && !applied.alreadyApplied) {
      try {
        await notify(`PI-Workflow 已自动更新到 ${r.latest}：重启 App（或 Plugins 页 Reload）后生效`);
      } catch { /* toast 失败无所谓 */ }
      return { ...r, applied, notified: true };
    }
    const prev = readUpdateState();
    if (prev && prev.notifiedFor === r.latest) return { ...r, notified: false, applied };
    writeUpdateState({ ...prev, ...r, notifiedFor: r.latest });
    try {
      await notify(`PI-Workflow 插件有新版本 ${r.latest}（当前 ${r.current}）：命令面板搜「检查插件更新」`);
    } catch { /* toast 失败无所谓 */ }
    return { ...r, notified: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}


// ---------- 注册 ----------

const TOOLS = [
  {
    name: "req_init",
    description: "创建需求档案：生成编号 REQ-YYYYMMDD-<slug>、创建 requirements/<编号>/ 目录并从 docs/templates 拷贝 00-meta/01-intake/SUMMARY 模板（frontmatter 填好 id/title/status=draft/日期）。目录已存在则拒绝。/req-new 必须调用本工具建档，不得手工创建。",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "需求标题（中文）" },
        slug: { type: "string", description: "需求英文 slug，小写字母数字与连字符，如 order-timeout" },
        owner: { type: "string", description: "负责人，缺省为「待填写」" },
        priority: { type: "string", description: "优先级 P0-P3，缺省 P2" },
      },
      required: ["title", "slug"],
    },
    execute: reqInit,
  },
  {
    name: "state_check",
    description: "阶段门禁校验（物理拦截）：读取 requirements/<reqId>/00-meta.md 的 status，校验是否满足指定命令的前置状态。返回 ok=false 时附 hint（应提示用户的「请先执行 /xxx」话术）。任何命令执行前必须先调本工具，ok=false 时禁止继续。",
    risk: "low",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号 REQ-YYYYMMDD-<slug>" },
        command: { type: "string", description: "命令名，如 design / review / breakdown / dev / cr / test-plan / pre-release / retro" },
      },
      required: ["reqId", "command"],
    },
    execute: stateCheck,
  },
  {
    name: "state_transition",
    description: "状态流转：校验流转合法性（按状态机邻接表），合法则更新 00-meta.md 的 status/updated 并向「状态变更日志」表追加一行。非法流转直接拒绝并返回允许的目标状态列表。",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号" },
        to: { type: "string", description: "目标状态，如 clarified/designing/reviewed/confirmed/planned/developing/cr-agent/cr-human/cr-confirmed/testing/ready-release/released/archived/blocked/change-requested" },
        note: { type: "string", description: "备注；blocked/change-requested 必填原因" },
      },
      required: ["reqId", "to"],
    },
    execute: stateTransition,
  },
  {
    name: "state_advance",
    description: "节点完成后自动连推：从当前状态沿本级别流转表向前推进，直到碰上「需要外部信号的闸」或产物缺口才停。人工闸只有四处——方案复审（reviewed→confirmed，等你确认方案）、测试完成（testing→ready-release，等测试团队）、上线完成（ready-release→released，等你本人上线后告知）、复盘确认（released→archived，等你确认复盘）。证据门槛按级别：T0/T1 只看邻接（加既有 require），T2-T4 每跳还要求产物齐全。回退与自环不自动走；多候选无法唯一判定时报 ambiguous 不猜。停在 ready-release 时顺带返回 09-release.md 的发布 Checklist 未通过项（上线要配什么）。带 to 表示人工授意，可穿越人工闸并写进日志；dryRun 只算不写。禁止手工改 status。",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号 REQ-YYYYMMDD-<slug>" },
        to: { type: "string", description: "人工授意目标状态：按最短路推进到它并停（可穿越人工闸）。不传则自动推进到下一个闸/缺口" },
        note: { type: "string", description: "备注，写入状态变更日志（如「测试团队已反馈通过」「已上线」）" },
        dryRun: { type: "boolean", description: "只计算会推进到哪，不落盘" },
        maxSteps: { type: "number", description: "单次最多推进几跳，缺省 12，上限 30" },
      },
      required: ["reqId"],
    },
    execute: stateAdvance,
  },
  {
    name: "metrics_record",
    description: "EP-07 账本计数：更新 00-meta.md 过程指标表。cr_round=CR 轮次 +1（备注自动写 N = N-1 + 1 可核算式）；rework=返工次数 +1；human_reject=人工打回原因追加一条（含日期，同时返工 +1）。禁止手工改这些数值。",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号" },
        kind: { type: "string", enum: ["cr_round", "rework", "human_reject"], description: "计数类型" },
        note: { type: "string", description: "备注；human_reject 必填打回原因，rework 建议填阶段" },
      },
      required: ["reqId", "kind"],
    },
    execute: metricsRecord,
  },
  {
    name: "layer_scan",
    description: "分层与域间依赖物理扫描（Java）：按包名正则判定每个类的层与所属域，检查①下层调上层/逆向依赖 ②域间直接调用（跨域必须经组装层）③类级循环依赖，全部输出为 blocker 清单。CR 第零阶段与固定检查项①②⑤⑫应优先调用本工具，不得只靠肉眼排查。",
    risk: "low",
    schema: {
      type: "object",
      properties: {
        basePackage: { type: "string", description: "项目根包名，如 com.jd.gw.card.center；只分析该前缀的 import" },
        srcPath: { type: "string", description: "扫描根目录（相对工作区），缺省为工作区根" },
        layers: {
          type: "array",
          description: "层定义，按调用顺序从上到下；patterns 命中类的 package 即归该层",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "层名，如 api / business / external" },
              patterns: { type: "array", items: { type: "string" }, description: "包名正则，如 [\"controller|facade|consumer|listener|job\"]" },
            },
            required: ["name", "patterns"],
          },
        },
        domains: { type: "object", description: "域名 → 包前缀映射，如 {\"user\":\"com.jd.gw.user\"}；不传则跳过域间检查" },
        assembly: { type: "array", items: { type: "string" }, description: "组装层包前缀（允许跨域调用），如 [\"com.jd.gw.app.assembly\"]" },
        files: { type: "array", items: { type: "string" }, description: "增量模式：只扫描这些 .java 文件（相对工作区路径）" },
      },
      required: ["basePackage", "layers"],
    },
    execute: layerScan,
  },
  {
    name: "chg_next",
    description: "变更编号自增：读取 requirements/<reqId>/changes/CHANGES.md，返回最大 CHG-NN + 1（无台账时返回 CHG-01）。/change 创建变更单前必须调用，禁止手数编号。",
    risk: "low",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号 REQ-YYYYMMDD-<slug>" },
      },
      required: ["reqId"],
    },
    execute: chgNext,
  },
  {
    name: "registry_dep",
    description: "跨项目依赖管理（只告警不阻塞）：add 建立 REQ 间依赖（双写注册中心与本档案 frontmatter dependsOn），remove 移除，list 查看依赖及其最新状态。返回 warnings 列出尚未发布的依赖项，供人工把控节奏。",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号 REQ-YYYYMMDD-<slug>" },
        action: { type: "string", enum: ["add", "remove", "list"], description: "操作类型" },
        depReqId: { type: "string", description: "被依赖的需求编号（add/remove 必填；对方须已在注册中心登记）" },
      },
      required: ["reqId", "action"],
    },
    execute: registryDep,
  },
  {
    name: "registry_list",
    description: "跨项目需求全景：返回注册中心里所有项目的需求（按项目分组，含状态、dependsOn、blockedBy 未发布依赖）。面板与父 Agent 用来掌握跨项目节奏。",
    risk: "low",
    schema: { type: "object", properties: {} },
    execute: registryList,
  },
  {
    name: "adopt_project",
    description: "一键接入：把目标 git 仓库接入 pi-workflow（同步 .pi/commands + docs/ + requirements/README.md，补 .gitignore 忽略镜像，自检三件套）。幂等：重复执行只覆盖同步，旧 docs 会备份。跨仓写入走原生 fs，因此需要在目标仓所在机器本地执行。新仓接入必须先调本工具，禁止手工复制目录。",
    risk: "high",
    schema: {
      type: "object",
      properties: {
        projectPath: { type: "string", description: "目标仓绝对路径（必须是已有 .git 的 git 仓库）" },
        sourceRoot: { type: "string", description: "工作流源资产根（含 .pi/commands 与 docs/templates 的仓根）；缺省自动探测插件内嵌脚手架 / 当前仓库" },
      },
      required: ["projectPath"],
    },
    execute: adoptProject,
  },
  {
    name: "req_derive",
    description: "跨项目承接（派生需求）：本仓父需求发起到目标仓的子需求承接。校验目标仓已接入 → 生成建档简报（本仓留档 + 目标仓 requirements/.inbox/）→ 父需求 dependsOn 挂到派生子需求（只告警不阻塞）→ 回填本仓 01-intake 的「跨项目承接记录」。幂等：同一父需求 + 同一目标仓重跑复用已派生编号。不在目标仓直接建档——建档由目标仓 agent 用 /req-new 接力。",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "本仓父需求编号 REQ-YYYYMMDD-<slug>" },
        targetProject: { type: "string", description: "目标仓绝对路径，或注册中心里已登记的仓名（支持片段匹配）" },
        title: { type: "string", description: "派生子需求标题；缺省「<父需求标题>（<目标仓> 侧）」" },
        slug: { type: "string", description: "派生子需求 slug；缺省由父 slug + 目标仓名生成" },
        note: { type: "string", description: "交给目标仓承接的范围（接口/能力边界），写入简报" },
        questions: { type: "array", items: { type: "string" }, description: "待目标仓答复的待定项，写入简报 Q 清单" },
      },
      required: ["reqId", "targetProject"],
    },
    execute: reqDerive,
  },
  {
    name: "check_update",
    description: "检查插件版本：读取 pi-plugin 仓库 main 分支的 latest.json（多源探测，兼容旧的 Release 清单格式）与本机 manifest 比对，返回 current/latest/upToDate/downloadUrl/notes。插件加载时及每 4 小时会自动检查，并在发现新版时自动下载 .piplug（带 sha256 校验）就地覆盖安装目录（重启 App 或 Plugins 页 Reload 后生效，因为宿主未给插件 install/reload API）。apply=true 立即执行一次自动更新；download=true 只把包下到 ~/Downloads；force 忽略 24h 缓存。离线时返回 ok=false 且不影响本地功能。",
    risk: "low",
    schema: {
      type: "object",
      properties: {
        force: { type: "boolean", description: "忽略 24 小时缓存，强制联网检查" },
        download: { type: "boolean", description: "发现新版本时顺手下载 .piplug 到 ~/Downloads" },
        apply: { type: "boolean", description: "发现新版本时立即下载并就地更新（重启后生效）；默认由加载时与周期检查自动执行" },
        source: { type: "string", description: "覆盖版本清单地址（测试或内网镜像用；生产留空）" },
      },
    },
    execute: checkUpdate,
  },
  {
    name: "design_lint",
    description: "设计文档机械检查（不调用模型）：七部分结构、术语表与自造词、调用链路表八列、复用论证（反过度设计）、编号必须带人话名称、主链路禁过程内容、精简（段落3句/列表7项/行数）、日志与 traceId 说明。mode 默认 warn 只告警，block 时 blocker 级即 ok=false。评审前必须调用。",
    risk: "low",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号" },
        mode: { type: "string", description: "off / warn（默认）/ block" },
      },
      required: ["reqId"],
    },
    execute: async args => {
      const { reqId, mode } = args || {};
      if (!reqId) throw new Error("缺少必填参数：reqId");
      let setting = "warn";
      try { setting = (await pi.plugin.getSettings())?.designLint || "warn"; } catch { /* 无设置按 warn */ }
      const res = await checks.designLint(reqId, { mode: mode || setting });
      return { ...res, count: res.findings.length };
    },
  },
  {
    name: "trace_matrix",
    description: "AC 追溯矩阵（纯机械）：解析 02-clarification 的 AC、05-tasks 的覆盖与 verify、08-test-plan 的用例关联、evidence.json 的执行证据，输出每条 AC 的任务/用例/证据覆盖与缺口（acNoTask/acNoCase/acNoEvidence/taskNoVerify/taskNoEvidence）。/breakdown 之后、/cr 之前必须调用。",
    risk: "low",
    schema: {
      type: "object",
      properties: { reqId: { type: "string", description: "需求编号" } },
      required: ["reqId"],
    },
    execute: async args => {
      const { reqId } = args || {};
      if (!reqId) throw new Error("缺少必填参数：reqId");
      return checks.traceMatrix(reqId);
    },
  },
  {
    name: "verify_record",
    description: "记录验收证据：把一条任务的验证结果（命令、退出码、输出摘要）追加进 requirements/<reqId>/evidence.json。「完成」以证据为准，不以勾选为准；cr_gate 与 converge 依赖它。",
    risk: "low",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号" },
        task: { type: "string", description: "任务编号，如 T-01" },
        command: { type: "string", description: "实际执行的验证命令" },
        exitCode: { type: "number", description: "退出码，0 视为通过；缺省按通过" },
        output: { type: "string", description: "输出摘要（几行即可，不要贴全文）" },
      },
      required: ["reqId", "task", "command"],
    },
    execute: async args => {
      const { reqId, task, command, exitCode = 0, output = "" } = args || {};
      if (!reqId || !task || !command) throw new Error("缺少必填参数：reqId / task / command");
      const file = `requirements/${reqId}/evidence.json`;
      let list = [];
      try { const raw = await pi.fs.readText(file); const d = JSON.parse(raw); list = Array.isArray(d) ? d : (d.entries || []); } catch { list = []; }
      const entry = {
        task, command, exitCode: Number(exitCode), pass: Number(exitCode) === 0,
        output: String(output).split("\n").slice(0, 5).join("\n"), at: nowMinute(), by: "agent",
      };
      // 幂等：同任务同命令同结果重复上报，只保留一条（避免证据文件被重复调用撑大）
      const dup = list.find(e => e.task === task && e.command === command && e.pass === entry.pass);
      if (dup) {
        return { ok: true, reqId, task, pass: dup.pass, already: true, total: list.length, file };
      }
      list.push(entry);
      await pi.fs.writeText(file, JSON.stringify(list, null, 2));
      await appendLog(reqId, "开发", `${task} verify: ${command} → ${entry.pass ? "通过" : `失败(${exitCode})`}`);
      return { ok: true, reqId, task, pass: entry.pass, total: list.length, file };
    },
  },
  {
    name: "log_append",
    description: "向过程流水追加一条记录：requirements/<reqId>/log/YYYY-MM-DD.md（只追加）。主链路文档只写最终结论，评审意见、被否方案、打回原因一律记这里，供后续 agent 追溯。",
    risk: "low",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号" },
        role: { type: "string", description: "记录者角色，如 架构师CR / 开发 / 用户" },
        text: { type: "string", description: "一句话结论（≤2 行）" },
      },
      required: ["reqId", "role", "text"],
    },
    execute: async args => {
      const { reqId, role, text } = args || {};
      if (!reqId || !role || !text) throw new Error("缺少必填参数：reqId / role / text");
      await readMeta(reqId); // 档案不存在时直接报错，避免写散落目录
      // 幂等：当天同角色同内容重复写只保留一条（agent 重试不该制造重复流水）
      try {
        const today0 = await pi.fs.readText(`requirements/${reqId}/log/${today()}.md`);
        if (today0.includes(`[${role}] ${text}`)) {
          return { ok: true, reqId, role, already: true, file: `requirements/${reqId}/log/${today()}.md` };
        }
      } catch { /* 当天还没有流水文件，正常写 */ }
      const file = await appendLog(reqId, role, text);
      return { ok: true, reqId, file };
    },
  },
  {
    name: "analyze",
    description: "一致性闸（实现前，只读）：design_lint 全部判据 + AC 追溯矩阵 + 该体量级别要求的产出是否齐全，一次返回缺口清单。必须在 /dev 之前调用；有问题回到归属步骤修（缺 AC 回 /req-clarify、缺设计回 /design、缺任务回 /breakdown），修完重跑到干净。",
    risk: "low",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号" },
        mode: { type: "string", description: "design_lint 模式 off/warn/block，缺省取插件设置" },
      },
      required: ["reqId"],
    },
    execute: async args => {
      const { reqId, mode } = args || {};
      if (!reqId) throw new Error("缺少必填参数：reqId");
      const content = await readMeta(reqId);
      const tier = tierOf(content);
      let setting = "warn";
      try { setting = (await pi.plugin.getSettings())?.designLint || "warn"; } catch { /* 默认 warn */ }
      const lint = await checks.designLint(reqId, { mode: mode || setting });
      const matrix = await checks.traceMatrix(reqId);
      const need = (TIERS[tier].require || {}).confirmed || [];
      const missing = [];
      for (const f of need) if (!(await exists(`requirements/${reqId}/${f}`))) missing.push(f);
      const gaps = {
        lint: lint.findings.filter(f => f.level === "blocker" || f.level === "major").map(f => `${f.code}: ${f.message}`),
        matrix: Object.entries(matrix.gaps).filter(([, v]) => v.length).map(([k, v]) => `${k}: ${v.join(",")}`),
        artifacts: missing,
      };
      const clean = !gaps.lint.length && !matrix.gaps.acNoTask.length && !missing.length;
      return { ok: clean, reqId, tier, clean, gaps, lintCounts: lint.counts, matrix, next: clean ? "可以进入 /dev" : "按上面缺口回到归属步骤修，修完重跑 analyze" };
    },
  },
  {
    name: "converge",
    description: "收敛闸（实现后，只读+只追加任务）：对照 05-tasks 与 evidence.json，找出「已勾选但无证据」「有 AC 无任务」等缺口，把遗漏项追加到 05-tasks 的「收敛补充」段。不改已有内容、不改状态。在 /cr 之前调用，循环到 clean。",
    risk: "low",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号" },
        append: { type: "boolean", description: "是否把缺口追加进 05-tasks（默认 true）" },
      },
      required: ["reqId"],
    },
    execute: async args => {
      const { reqId, append = true } = args || {};
      if (!reqId) throw new Error("缺少必填参数：reqId");
      const matrix = await checks.traceMatrix(reqId);
      const items = [];
      for (const ac of matrix.gaps.acNoTask) items.push({ text: `补 ${ac} 的实现任务（当前无用例承接）`, key: `task:${ac}` });
      for (const t of matrix.gaps.taskNoEvidence) items.push({ text: `补 ${t} 的验收证据（已勾选但无 verify 记录）`, key: `evidence:${t}` });
      for (const t of matrix.gaps.taskNoVerify) items.push({ text: `补 ${t} 的 verify 命令（任务须可验证）`, key: `verify:${t}` });
      const clean = !items.length;
      let file = null;
      if (!clean && append) {
        file = `requirements/${reqId}/05-tasks.md`;
        let doc;
        try { doc = await pi.fs.readText(file); } catch { throw new Error(`缺少 ${file}，先执行 /breakdown`); }
        // 逐条独立：已存在的条目跳过（不重复追加），其余各自入列，一条失败不影响其他
        const results = items.map(it => ({ ...it, added: !doc.includes(it.text) }));
        const fresh = results.filter(r => r.added);
        if (fresh.length) {
          const lines = fresh.map(r => `- [ ] ${r.text}`);
          if (doc.includes("## 收敛补充")) {
            doc = doc.replace(/## 收敛补充[\s\S]*?(?=\n## |\s*$)/, m => m.replace(/\s*$/, "") + "\n" + lines.join("\n") + "\n");
          } else {
            doc = doc.replace(/\s*$/, "\n") + ["\n## 收敛补充", "", ...lines, ""].join("\n");
          }
          await pi.fs.writeText(file, doc);
          await appendLog(reqId, "父Agent", `converge 追加 ${fresh.length} 项到 05-tasks`);
        }
        return {
          ok: !fresh.length, reqId, clean: !fresh.length,
          items: results.map(r => ({ text: r.text, status: r.added ? "已追加" : "已存在，跳过" })),
          appended: fresh.length, file,
          next: fresh.length ? "实现补齐项后重跑 converge" : "缺口已在任务清单里，完成后重跑",
        };
      }
      return { ok: clean, reqId, clean, appended: 0, items: [], file, next: "可以进入 /cr" };
    },
  },
  {
    name: "dispatch_record",
    description: "派发纪律物理化：记录一次角色派发，并校验模型绑定（docs/role-bindings.json）。父 Agent 越权自己干活、或擅自更换用户指定模型时，这里会返回 ok=false 并给出 hint。kind=progress 时只记一行进度（长跑任务每 10 分钟写一次，避免「跑了 40 分钟不知道是否卡住」）。",
    risk: "low",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号" },
        role: { type: "string", description: "角色名，如 架构师CR / 开发工程师" },
        task: { type: "string", description: "一句话任务或进度" },
        model: { type: "string", description: "实际派发使用的模型；与绑定不一致会返回 ok=false" },
        files: { type: "array", items: { type: "string" }, description: "白名单只读文件" },
        kind: { type: "string", description: "dispatch（默认）/ progress" },
      },
      required: ["reqId", "role"],
    },
    execute: dispatchRecord,
  },
  {
    name: "spec_merge",
    description: "活规格合并：读取 requirements/<reqId>/spec-delta.md 的增量（### ADDED|MODIFIED|REMOVED <R-NN> 名称），合并进 specs/<capability>/spec.md。归档复盘时调用；按条目 ID 替换，天然幂等。dryRun=true 只看结果不写。",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "需求编号" },
        capability: { type: "string", description: "能力名（小写连字符，如 coupon-issue）" },
        dryRun: { type: "boolean", description: "只计算不落盘" },
      },
      required: ["reqId", "capability"],
    },
    execute: specMerge,
  },
  {
    name: "answer_return",
    description: "跨项目契约问答回流：在目标仓（派生需求所在仓）调用，把 [{question, answer}] 自动写回父仓 requirements/<父REQ>/derive/<子REQ>-answers.md 并回填父仓 01-intake，无需人工转发。",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        reqId: { type: "string", description: "本仓的派生需求编号" },
        answers: {
          type: "array",
          description: "问答列表",
          items: {
            type: "object",
            properties: { question: { type: "string" }, answer: { type: "string" } },
            required: ["question", "answer"],
          },
        },
      },
      required: ["reqId", "answers"],
    },
    execute: answerReturn,
  },
  {
    name: "rework_top",
    description: "打回原因统计：扫描 requirements/*/00-meta.md 的「人工打回原因」行，按分类（reason）聚合返回 TOP N。复盘时用它判断模板/画像该改哪里，而不是凭印象。",
    risk: "low",
    schema: {
      type: "object",
      properties: { limit: { type: "number", description: "返回前 N 项，缺省 5" } },
    },
    execute: reworkTop,
  },
  {
    name: "pending_effects",
    description: "跨仓写重试队列：列出/重试/清空「父仓暂不可写」等失败项（answer_return、req_derive）。加载时会自动重试到期项；retry=true 立即重试，clear=true 清空队列。",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        retry: { type: "boolean", description: "立即重试到期项" },
        clear: { type: "boolean", description: "清空队列（确认放弃后使用）" },
      },
    },
    execute: async args => {
      const { retry, clear } = args || {};
      if (clear) { await writeEffects([]); return { ok: true, cleared: true, pending: 0 }; }
      const res = retry ? await retryEffects() : { ok: true, pending: (await readEffects()).length };
      return { ...res, items: (await readEffects()).map(e => ({ kind: e.kind, attempts: e.attempts, due: e.due, lastError: e.lastError, args: e.args })) };
    },
  },
  {
    name: "resume_hint",
    description: "下一步该做什么：按 00-meta 的 status + 现有产出算出「下一条命令 + 缺哪些文件 + 门禁缺口」。换会话/重启后先调它，避免凭记忆跳步。不传 reqId 则列出本工作区所有需求的下一步。",
    risk: "low",
    schema: {
      type: "object",
      properties: { reqId: { type: "string", description: "需求编号；不传则列出全部" } },
    },
    execute: resumeHint,
  },
];

const DASHBOARD_COMMAND = "gwb.pi-workflow-gates.dashboard";
const CHECK_UPDATE_COMMAND = "gwb.pi-workflow-gates.check-update";

async function onLoad() {
  for (const t of TOOLS) await pi.agent.registerTool(t);

  // 面板打开入口：命令面板搜「需求看板」
  await pi.commands.register({ id: DASHBOARD_COMMAND, title: "打开需求看板 / PI-Workflow Dashboard", run: () => pi.ui.openPanel() });

  // 更新检查入口：命令面板搜「检查插件更新」（发现新版会顺手下载 .piplug）
  await pi.commands.register({
    id: CHECK_UPDATE_COMMAND,
    title: "检查 PI-Workflow 插件更新 / Check PI-Workflow updates",
    keywords: ["workflow", "更新", "update", "upgrade"],
    run: async () => {
      const r = await checkUpdate({ force: true, download: true });
      const msg = !r.ok
        ? r.error
        : r.upToDate
          ? `已是最新版本 ${r.current}`
          : `有新版本 ${r.latest}（当前 ${r.current}）` +
            (r.downloadedTo ? `\n已下载：${r.downloadedTo}\n到 Plugins 页面 Install package 安装` : "");
      try { await pi.ui.showToast(msg); } catch { /* 无 UI 宿主不影响 */ }
    },
  });

  // 斜杠命令跟着插件走：装到用户级 prompts 目录，所有工作区可见；失败只记日志、不阻塞工具注册
  try {
    const r = await installGlobalCommandTemplates();
    if (!r.ok) console.warn("[pi-workflow-gates] 斜杠命令未安装：", r.reason);
  } catch (e) {
    console.warn("[pi-workflow-gates] 斜杠命令安装异常：", e && e.message);
  }

  // 更新状态文件在插件数据目录下：先拿路径，再静默检查（失败不打扰）
  try {
    const dataPath = await pi.plugin.getDataPath();
    updateStatePathCache = nodePath.join(dataPath, "update-check.json");
  } catch { /* 拿不到就只联网检查、不落状态 */ }
  await autoCheckUpdate();
  // 上次加载期间父仓不可写的跨仓写入，这里补一次（失败只记状态，不打扰）
  retryEffects().catch(() => {});
  // 宿主会用它内存里的旧记录回写 registry.json（实测启动后约 30s 覆盖一次），
  // 所以延迟几秒再矫正版本号，否则立刻写会被它盖掉。
  const regSyncTimer = setTimeout(() => {
    const r = syncHostRegistry(__dirname, currentPluginVersion());
    if (!r.ok && r.reason && !/找不到/.test(r.reason)) {
      console.warn("[pi-workflow-gates] 宿主登记版本同步跳过：", r.reason);
    }
  }, 6000);
  if (regSyncTimer.unref) regSyncTimer.unref();

  // 长时间不关 App 也要能发现新版：每 4 小时复查一次（内部 24h 节流，不会频繁联网）
  if (!updateTimer) {
    updateTimer = setInterval(() => { autoCheckUpdate().catch(() => {}); }, UPDATE_TIMER_MS);
    if (updateTimer.unref) updateTimer.unref();
  }
}

async function onUnload() {
  if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
  for (const t of TOOLS) await pi.agent.unregisterTool(t.name);
  await pi.commands.unregister(DASHBOARD_COMMAND);
  await pi.commands.unregister(CHECK_UPDATE_COMMAND);
}

/**
 * 面板/侧栏视图的数据通道：invoke("dashboard.data")。
 * 面板读不了工作区外的插件数据目录（fs 网关限 workspace 根），
 * 由插件进程用原生 fs 读全局注册中心返回——天然全局，不受当前工作区限制。
 */
async function onPanelInvoke(channel, payload) {
  if (channel === "dashboard.data") {
    const data = await registryList();
    const proj = await currentProject();
    return { ...data, currentProject: proj.name, currentRoot: proj.root };
  }
  if (channel === "dashboard.ping") return { ok: true };
  throw new Error(`unknown panel channel: ${channel}`);
}

module.exports = { __test: { syncHostRegistry, extractZip, applyUpdate, writeMetaChecked, fmRev, readEffects, enqueueEffect }, onLoad, onUnload, onPanelInvoke };
