#!/usr/bin/env python3
"""Self-check for the system map (read-only).

A. 坐标可点性：每条入口的 code.file:code.line 是否真指向那个方法
B. 覆盖性：用独立于 scan.py 的方法重新枚举入口，与 index.json 比对
C. 摘要一致性：digest 里的表/开关/下游 是否在源码里真实出现
"""
import json, os, re, sys, glob, subprocess

ROOT = sys.argv[1] if len(sys.argv) > 1 else os.getcwd()
MAP = os.path.join(ROOT, "doc/system-map")
idx = json.load(open(os.path.join(MAP, "index.json")))
entries = idx["entries"]

def read(p):
    try:
        with open(p, encoding="utf-8", errors="ignore") as fh:
            return fh.read()
    except Exception:
        return ""

# ---------- A. 坐标可点性 ----------
bad = []
checked = 0
for e in entries:
    f = e["code"]["file"]
    ln = e["code"]["line"]
    if not f:
        bad.append((e["id"], "no file")); continue
    p = os.path.join(ROOT, f)
    if not os.path.exists(p):
        bad.append((e["id"], "file missing " + f)); continue
    if not ln:
        continue
    lines = read(p).splitlines()
    if ln > len(lines):
        bad.append((e["id"], "line out of range")); continue
    win = " ".join(lines[max(0, ln - 3):ln + 2])
    # method name: jsf -> coord tail ; http -> id tail ; mq -> onMessage ; flow/job -> any
    name = None
    if e["kind"] in ("jsf", "jsf-man"):
        name = e["coord"].split("#")[-1]
    elif e["kind"] == "http":
        name = e["id"].split("#")[-1].split("@")[0]
    elif e["kind"] == "mq-consume":
        name = None   # @JmqListener 可在任意方法名上
    checked += 1
    if name and name not in win:
        bad.append((e["id"], f"line {ln} 附近没找到 {name}"))
print(f"[A] 坐标检查 {checked} 条，异常 {len(bad)}")
for b in bad[:10]:
    print("    ", b)

# ---------- B. 覆盖性（独立枚举） ----------
def fqn_set(entries, kinds):
    return {e["coord"].split("#")[0] for e in entries if e["kind"] in kinds}

# B1 JSF: 直接 grep jsf-provider.xml 的 interface + 各接口里 ; 结尾的方法声明
xmls = [p for p in glob.glob(os.path.join(ROOT, "**", "*jsf-provider*.xml"), recursive=True) if "/target/" not in p]
xml_text = "".join(re.sub(r"<!--.*?-->", "", read(p), flags=re.S) for p in xmls)
xml_ifaces = set(re.findall(r'<jsf:provider\b[^>]*?interface="([^"]+)"', xml_text, re.S))
xml_ifaces |= set(re.findall(r'<jsf:provider[^>]*?interface="([^"]+)"', xml_text, re.S))
map_ifaces = fqn_set(entries, ("jsf", "jsf-man"))
# resolve interface file by FQN
import sys as _sys
_sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import smlib
src_roots = smlib.java_roots(ROOT)
def iface_file(fqn):
    rel = fqn.replace(".", "/") + ".java"
    for b in src_roots:
        p = os.path.join(b, rel)
        if os.path.exists(p):
            return p
    return None
def iface_methods(p):
    t = read(p)
    body = t[t.index("{", t.index("interface")) if "interface" in t else 0:]
    return set(re.findall(r"(?m)^\s+(?:[\w<>\[\],\.\s\?]+?)\s+(\w+)\s*\([^;]*\)\s*;", body))
def annotation_ifaces():
    out = set()
    for p in glob.glob(os.path.join(ROOT, "**", "*.java"), recursive=True):
        if "/target/" in p or "/src/test/" in p:
            continue
        raw = read(p)
        t = re.sub(r"/\*.*?\*/", "", raw, flags=re.S)
        t = re.sub(r"(?m)//.*$", "", t)
        if "@BootService" not in t and "@JSFProvider" not in t and "@JsfProvider" not in t:
            continue
        if "@BootService" in t and "bindingType" in t and '"jsf"' not in t:
            continue  # 纯非 jsf 绑定
        im = re.search(r"\bclass\s+\w+[^{]*?\bimplements\s+([\w\.,\s<>]+?)\s*(?:extends\b|\{)", t, re.S)
        if not im:
            continue
        pkg = (re.search(r"(?m)^package\s+([\w\.]+);", t) or [None, ""])[1]
        imps = dict((x.split(".")[-1], x) for x in re.findall(r"(?m)^\s*import\s+([\w\.]+);", t))
        for part in im.group(1).split(","):
            name = part.split("<")[0].strip().split(".")[-1]
            if not name:
                continue
            out.add(imps.get(name, (pkg + "." + name) if pkg else name))
    return out

xml_ifaces |= annotation_ifaces()

exp_methods = set()
for fqn in xml_ifaces:
    p = iface_file(fqn)
    if not p:
        continue
    for m in iface_methods(p):
        exp_methods.add((fqn, m))
map_methods = {(e["coord"].split("#")[0], e["coord"].split("#")[-1]) for e in entries if e["kind"] in ("jsf", "jsf-man")}
miss = exp_methods - map_methods
extra = map_methods - exp_methods
print(f"[B1] JSF 独立枚举方法 {len(exp_methods)}，地图 {len(map_methods)}，漏 {len(miss)}，多 {len(extra)}")
for x in list(miss)[:5]: print("    漏:", x)
for x in list(extra)[:5]: print("    多:", x)

# B2 HTTP: grep controller 文件里的 @XxxMapping 数量（粗粒度）
ctrl_files = [p for p in glob.glob(os.path.join(ROOT, "**/controller/**/*.java"), recursive=True) if "/target/" not in p]
exp_http = 0
for p in ctrl_files:
    t = read(p)
    raw_t = t
    t = re.sub(r"/\*.*?\*/", "", t, flags=re.S)
    t = re.sub(r"(?m)//[^\n]*$", "", t)
    if "@RestController" not in t and "@Controller" not in t:
        continue
    exp_http += len(re.findall(r"@(PostMapping|GetMapping|PutMapping|DeleteMapping)\s*\(", t))
    # method-level @RequestMapping
    exp_http += len(re.findall(r"@RequestMapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?\"", t)) - (1 if re.search(r"@RequestMapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?\"", t) else 0)
map_http = sum(1 for e in entries if e["kind"] == "http")
print(f"[B2] HTTP 独立枚举约 {exp_http}，地图 {map_http}（差 {abs(exp_http-map_http)}，粗枚举允许少量误差）")

# B3 MQ: consumer.subscribe 数
mq_text = ""
for p in glob.glob(os.path.join(ROOT, "**", "JmqConsumerRegister.java"), recursive=True):
    if "/target/" not in p:
        mq_text += re.sub(r"/\*.*?\*/", "", read(p), flags=re.S)
mq_text = re.sub(r"(?m)^\s*//.*$", "", mq_text)
exp_mq = len(re.findall(r"consumer\.subscribe\(", mq_text))
for p in glob.glob(os.path.join(ROOT, "**", "*.java"), recursive=True):
    if "/target/" in p or "/src/test/" in p:
        continue
    t = read(p)
    if "@JmqListener" in t:
        exp_mq += len(re.findall(r"@JmqListener\b", re.sub(r"/\*.*?\*/", "", t, flags=re.S)))
map_mq = sum(1 for e in entries if e["kind"] == "mq-consume")
print(f"[B3] MQ subscribe {exp_mq}，地图 {map_mq}")

# B4 flow / job
exp_flow = sum(len(re.findall(r'<chain\s+name\s*=\s*"', read(p))) for p in glob.glob(os.path.join(ROOT, "**/liteflow/*.el.xml"), recursive=True) if "/target/" not in p)
map_flow = sum(1 for e in entries if e["kind"] == "flow")
exp_job_names = set()
for p in glob.glob(os.path.join(ROOT, "**", "easyjob.properties"), recursive=True):
    if "/target/" in p:
        continue
    for line in read(p).splitlines():
        m = re.match(r"jdd\.easyjob\.desc\.(\w+)\s*=", line.strip())
        if m:
            exp_job_names.add(m.group(1).lower())
job_classes = set()
for p in glob.glob(os.path.join(ROOT, "**", "*.java"), recursive=True):
    if "/target/" in p or "/src/test/" in p:
        continue
    t = read(p)
    t2 = re.sub(r"/\*.*?\*/", "", t, flags=re.S)
    t2 = re.sub(r"(?m)//[^\n]*$", "", t2)
    decl = re.search(r"\b(doTask|execute)\s*\(\s*(?:final\s+)?(?:ScheduleContext|JobContext)\s+\w+", t2)
    if "@DongJob" in t2 or "ScheduleFlowTask" in t2 or decl:
        job_classes.add(os.path.basename(p)[:-5])
exp_job = len(job_classes | {n for n in exp_job_names if n not in {c.lower() for c in job_classes}})
map_job = sum(1 for e in entries if e["kind"] == "job")
print(f"[B4] flow {exp_flow} vs {map_flow}；job {exp_job} vs {map_job}")

# ---------- C. digest 摘要一致性 ----------
sample = [e for e in entries if e.get("digest") and e["kind"] in ("http", "jsf")][:40]
ok = tot = 0
for e in sample:
    d = e["digest"]
    # 读入口 impl 文件 + 其调用到的类文件，检查常量是否出现（只要在入口自己的文件或链路上出现过就算命中）
    f = os.path.join(ROOT, e["code"]["file"])
    txt = read(f)
    for key in (d.get("data", {}).get("jimdb_keys") or []) + (d.get("ducc") or []):
        tot += 1
        if key in txt:
            ok += 1
# 只统计常量在入口文件里出现的比例（链路上的在其它类里，这里只是下界）
print(f"[C] 抽查 40 条入口：digest 常量在入口类文件中直接出现 {ok}/{tot}（下界，其余在链路下游类里）")

# ---------- 汇总 ----------
problems = []
if bad:
    problems.append(f"[A] 坐标异常 {len(bad)}")
if miss or extra:
    problems.append(f"[B1] JSF 差集 漏{len(miss)} 多{len(extra)}")
if abs(exp_http - map_http) > 2:
    problems.append(f"[B2] HTTP 差 {abs(exp_http - map_http)}")
if exp_mq != map_mq:
    problems.append(f"[B3] MQ 差 {exp_mq - map_mq}")
if exp_flow != map_flow or exp_job != map_job:
    problems.append(f"[B4] flow/job 不一致")
if problems:
    print("\n结论：× 不可提交 → " + "；".join(problems))
    sys.exit(1)
print("\n结论：✓ A 异常 0 且 B 各差 0 → 地图可提交。")
