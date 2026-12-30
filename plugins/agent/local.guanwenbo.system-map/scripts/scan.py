#!/usr/bin/env python3
"""Read-only entry scanner (pilot) for airp-fdc-marketing.
Emits docs/system-map/index.json skeleton + stats. Never modifies source.
"""
import os, re, json, sys, glob, subprocess

ROOT = sys.argv[1] if len(sys.argv) > 1 else os.getcwd()
BASE_BRANCH = "master"
if "--branch" in sys.argv:
    BASE_BRANCH = sys.argv[sys.argv.index("--branch") + 1]
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import smlib

JAVA_ROOTS = smlib.java_roots(ROOT)
RES_ROOTS = smlib.resource_roots(ROOT)
SRC_BASES = JAVA_ROOTS + RES_ROOTS
MODULE_CFG = smlib.load_module_config(ROOT)

def rel(p):
    return os.path.relpath(p, ROOT) if p else ""

def read(p):
    with open(p, encoding="utf-8", errors="ignore") as fh:
        return fh.read()

FQN, SIMPLE = {}, {}
for base in SRC_BASES:
    for dirpath, _d, files in os.walk(base):
        for f in files:
            if f.endswith(".java"):
                p = os.path.join(dirpath, f)
                fqn = os.path.relpath(p, base)[:-5].replace(os.sep, ".")
                FQN.setdefault(fqn, p)
                SIMPLE.setdefault(fqn.split(".")[-1], []).append(fqn)


_LEX = re.compile(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|/\*.*?\*/|//[^\n]*', re.S)

def strip_java_comments(text):
    """去掉 Java 注释但保留换行数（行号不漂）；字符串/字符字面量原样保留，避免 "/**" 吃掉代码。"""
    def rep(m):
        g = m.group(0)
        if g[0] in "\"'":
            return g
        return "\n" * g.count("\n")
    return _LEX.sub(rep, text)


def imports_of(text):
    return re.findall(r"(?m)^\s*import\s+(?:static\s+)?([\w\.]+)\s*;", text)

def resolve_simple(name, imports, pkg=""):
    """simple class name -> FQN via imports; fall back to SIMPLE index"""
    for imp in imports:
        if imp.split(".")[-1] == name:
            return imp
    hits = [h for h in SIMPLE.get(name, []) if h.startswith(pkg + ".")] or SIMPLE.get(name, [])
    return hits[0] if hits else ""

def interfaces_of(fqn):
    """class FQN -> ['...Service', ...] from its `implements` clause (resolved)"""
    p = FQN.get(fqn)
    if not p:
        return []
    text = strip_java_comments(read(p))
    m = re.search(r"\bclass\s+\w+[^{]*?\bimplements\s+([\w\.,\s<>]+?)\s*(?:extends\b|\{)", text, re.S)
    if not m:
        return []
    imports = imports_of(text)
    pkg = ".".join(fqn.split(".")[:-1])
    out = []
    for part in m.group(1).split(","):
        name = part.split("<")[0].strip().split(".")[-1]
        if name:
            out.append(resolve_simple(name, imports, pkg))
    return [x for x in out if x]

def annotation_providers():
    """DongBoot/JSF 注解式 provider：@BootService({bindingType=jsf}) / @JSFProvider"""
    out = []
    for fqn, p in FQN.items():
        text = strip_java_comments(read(p))
        if not re.search(r"@(?:BootService|JSFProvider|JsfProvider)\b", text):
            continue
        if "@BootService" in text:
            seg = text[text.index("@BootService"):]
            seg = seg[:seg.find("class ") if "class " in seg else 2000]
            if "bindingType" in seg and '"jsf"' not in seg:
                continue  # 只有非 jsf 绑定
        if not re.search(r"\bclass\b", text):
            continue
        for iface in interfaces_of(fqn):
            out.append({"interface": iface, "impl": fqn, "xml": "(annotation) " + rel(p), "alias": ""})
    return out

def annotation_consumers():
    """@BootReference 字段 -> 下游接口 FQN（等价于 jsf-consumer.xml）"""
    out = set()
    for fqn, p in FQN.items():
        text = strip_java_comments(read(p))
        if "@BootReference" not in text:
            continue
        imports = imports_of(text)
        pkg = ".".join(fqn.split(".")[:-1])
        for m in re.finditer(r"@BootReference\b.*?;", text, re.S):
            chunk = m.group(0)
            fm = re.search(r"(?:private|protected|public)\s+([A-Z]\w+)(?:<[^>]*>)?\s+(\w+)\s*;", chunk)
            if fm:
                iface = resolve_simple(fm.group(1), imports, pkg)
                if iface:
                    out.add(iface)
    return sorted(out)

def lookup_suffix(suffix):
    for f in FQN.values():
        if f.endswith("/" + suffix):
            return f
    return None

def clean(s, limit=110):
    s = re.sub(r"<[^>]+>", " ", s or "")
    s = re.sub(r"\s+", " ", s).strip()
    s = re.sub(r"\*+", "", s).strip()
    s = re.split(r"\s@(?:param|return|date|author)\b", s)[0].strip()
    s = s.strip(" /").strip()
    return s[:limit]

def class_doc(text):
    """class-level javadoc 的第一句（MQ listener / job 的『职责』用）"""
    m = re.search(r"/\*\*(.*?)\*/\s*(?:@[\w.]+(?:\([^)]*\))?\s*)*(?:public\s+)?(?:final\s+)?class\b", text, re.S)
    return doc_line("/**" + m.group(1) + "*/") if m else ""


def doc_line(doc):
    if not doc:
        return ""
    body = re.sub(r"^\s*/\*\*|\*/\s*$", "", doc, flags=re.S)
    m = re.search(r"@description\s*[:：]?\s*(.+)", body)
    if m:
        return clean(m.group(1))
    for line in body.splitlines():
        t = line.strip(" *\t")
        if not t or t.startswith("@"):
            continue
        return clean(t)
    return ""

# ---------------- 1. JSF providers ----------------
def jsf_providers():
    out = list(annotation_providers())
    seen = {(p["interface"], p["impl"]) for p in out}
    for xml in glob.glob(os.path.join(ROOT, "**", "*jsf-provider*.xml"), recursive=True):
        if "/target/" in xml or "/src/test/" in xml:
            continue
        text = re.sub(r"<!--.*?-->", "", read(xml), flags=re.S)
        beans = dict(re.findall(r'<bean\s+id="([^"]+)"\s+class="([^"]+)"', text))
        for m in re.finditer(r"<jsf:provider\b([^>]*)>", text, flags=re.S):
            attrs = dict(re.findall(r'(\w+)="([^"]*)"', m.group(1)))
            iface = attrs.get("interface")
            if not iface:
                continue
            ref = attrs.get("ref", "")
            impl = beans.get(ref, "")
            if not impl and ref:
                cap = ref[0].upper() + ref[1:]
                hits = SIMPLE.get(cap, [])
                for cand in hits:
                    if ".provider." in cand:
                        impl = cand
                        break
                if not impl:
                    for suf in ("Impl", "Flow", "Service", "Api", "Manager", "Handler"):
                        hits2 = SIMPLE.get(cap + suf, [])
                        if hits2:
                            impl = hits2[0]
                            break
                if not impl and hits:
                    impl = hits[0]
            if (iface, impl) not in seen:
                seen.add((iface, impl))
                out.append({"interface": iface, "impl": impl, "xml": rel(xml), "alias": attrs.get("alias", "")})
    return out

def interface_methods(fqn):
    p = FQN.get(fqn)
    if not p:
        return []
    lines = read(p).splitlines()
    start = 0
    for i, l in enumerate(lines):
        if re.search(r"\b(interface|class)\b", l) and "import" not in l:
            start = i + 1
            break
    res, doc, open_, pending = [], "", False, ""
    for l in lines[start:]:
        s = l.strip()
        if s.startswith("/**"):
            doc = s
            open_ = "*/" not in s
            continue
        if open_:
            doc += " " + s
            if "*/" in s:
                open_ = False
            continue
        if s.startswith("*") or s.startswith("//") or s.startswith("@"):
            continue
        if not s:
            continue
        pending += " " + s
        m = re.match(r"^[A-Za-z][\w<>\[\],\.\s\?]*?\s+(\w+)\s*\(([^;{]*)\)\s*;", pending.strip())
        if m and m.group(1) not in ("package", "import", "return", "new"):
            res.append({"name": m.group(1), "doc": doc_line(doc)})
            doc = ""
            pending = ""
        elif ";" in pending:
            pending = ""
    return res

def impl_line(fqn, method):
    p = FQN.get(fqn)
    if not p:
        return None, None
    lines = read(p).splitlines()
    pat = re.compile(r"\b" + re.escape(method) + r"\s*\(")
    for i, line in enumerate(lines, 1):
        if pat.search(line) and ("public" in line or "protected" in line):
            return p, i
    return p, None

WRITE_WORDS = ("create", "add", "save", "update", "delete", "remove", "draw", "send", "grant",
               "init", "register", "bind", "submit", "deploy", "stop", "cancel", "audit",
               "join", "launch", "write", "deploypacket", "edit")

def role_of(name):
    n = name.lower()
    return "write" if any(k in n for k in WRITE_WORDS) else "read"

# ---------------- 2. HTTP controllers ----------------
MAPPING_RE = re.compile(r"@(PostMapping|GetMapping|RequestMapping|PutMapping|DeleteMapping)\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?\"([^\"]*)\"")

def controllers():
    out = []
    for base in SRC_BASES:
        for p in glob.glob(os.path.join(base, "**", "*.java"), recursive=True):
            if "/controller/" not in p.replace(os.sep, "/"):
                continue
            raw = read(p)
            text = strip_java_comments(raw)
            if "@RestController" not in text and "@Controller" not in text:
                continue
            lines = text.splitlines()
            cls_idx = next((i for i, l in enumerate(lines) if re.search(r"\bpublic\s+class\b", l)), None)
            if cls_idx is None:
                continue
            fqn = os.path.relpath(p, [b for b in SRC_BASES if p.startswith(b)][0])[:-5].replace(os.sep, ".")
            clsmap = ""
            for k in range(max(0, cls_idx - 10), cls_idx):
                mm = re.search(r'@RequestMapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?"([^"]*)"', lines[k])
                if mm:
                    clsmap = mm.group(1)
            for i in range(cls_idx + 1, len(lines)):
                mm = MAPPING_RE.search(lines[i].strip())
                if not mm:
                    continue
                verb, sub = mm.group(1), mm.group(2)
                if verb == "RequestMapping" and sub == "":
                    continue
                k_hit = None
                for k in range(i, min(i + 14, len(lines))):
                    md = re.search(r"\bpublic\s+[\w<>\[\],\.\?\s]+\s+(\w+)\s*\(", lines[k])
                    if md:
                        k_hit = k
                        break
                if k_hit is None:
                    continue
                # 文档：在「映射注解前后到方法签名」之间找 @ApiOperation / javadoc（注解顺序可能颠倒）
                doc = ""
                t = max(0, i - 8)
                while t < k_hit:
                    seg = lines[t].strip()
                    if seg.startswith("@ApiOperation"):
                        m2 = re.search(r'"([^"]+)"', seg)
                        if m2:
                            doc = clean(m2.group(1))
                        t += 1
                        continue
                    if seg.startswith("/**"):
                        buf = seg
                        j = t
                        while "*/" not in buf and j + 1 < len(lines):
                            j += 1
                            buf += lines[j].strip()
                        doc = doc_line(buf)
                        t = j + 1
                        continue
                    t += 1
                md = re.search(r"\bpublic\s+[\w<>\[\],\.\?\s]+\s+(\w+)\s*\(", lines[k_hit])
                path = (clsmap.rstrip("/") + "/" + sub.lstrip("/")) if sub else clsmap
                path = "/" + path.lstrip("/")
                out.append({
                    "cls": fqn, "method": md.group(1), "path": path,
                    "http": {"GetMapping": "GET", "PostMapping": "POST"}.get(verb, "ANY"),
                    "doc": doc, "file": rel(p), "line": k_hit + 1,
                })
    return out

# ---------------- 3. MQ consumers ----------------
def annotation_mq():
    out = []
    for fqn, p in FQN.items():
        raw = read(p)
        text = strip_java_comments(raw)
        if "@JmqListener" not in text:
            continue
        lines = text.splitlines()
        for i, l in enumerate(lines):
            if "@JmqListener" not in l:
                continue
            block = l
            j = i
            while ")" not in block and j + 1 < len(lines):
                j += 1
                block += " " + lines[j].strip()
            topics = re.findall(r'\$\{([^}:]+)(?::[^}]*)?\}', block)
            if not topics:
                m = re.search(r"topics?\s*=\s*\{([^}]*)\}", block)
                if m:
                    topics = re.findall(r'"([^"]+)"', m.group(1))
            if not topics:
                m = re.search(r'topics?\s*=\s*"([^"]+)"', block)
                if m:
                    topics = [m.group(1)]
            method_line = None
            for k in range(j, min(j + 4, len(lines))):
                mm = re.search(r"public\s+[\w<>\[\],\.\s]+\s+(\w+)\s*\(", lines[k])
                if mm:
                    method_line = k + 1
                    break
            doc = class_doc(raw)
            for t in (topics or ["(unknown)"]):
                out.append({"topic_key": t, "cls": fqn.split(".")[-1], "var": "",
                            "file": rel(p), "line": method_line, "what": doc})
    return out


def mq_consumers():
    out = list(annotation_mq())
    reg = lookup_suffix("JmqConsumerRegister.java")
    if not reg:
        return _uniq_mq(out)
    text = re.sub(r"/\*.*?\*/", "", read(reg), flags=re.S)
    text = re.sub(r"(?m)^\s*//.*$", "", text)
    subs = re.findall(r"consumer\.subscribe\(\s*\w+\.get(\w+)\(\)\s*,\s*(\w+)\s*\)", text)
    prop_text = ""
    for name, f in FQN.items():
        base = name.split(".")[-1]
        if any(k in base for k in ("Propert", "Config", "Mq")) and "/mq/" not in base:
            t = read(f)
            if "@Value" in t and "Topic" in t:
                prop_text += t + "\n"
    field_key = {}
    for m in re.finditer(r'@Value\(\s*"\$\{([^}]+)\}"\s*\)\s*(?:@[^\n]*\n\s*)*private\s+String\s+(\w+)', prop_text, re.S):
        field_key[m.group(2)] = m.group(1)
    var_cls = dict((var, cls) for cls, var in re.findall(r"(?:(?:private|public|protected)\s+)?(\w+)\s+(\w+)\s*;", text))
    reg_out = []
    for getter, var in subs:
        field = getter[0].lower() + getter[1:]
        key = field_key.get(field, field)
        cls = var_cls.get(var, "")
        lf = lookup_suffix(cls + ".java") if cls else None
        line = None
        if lf:
            for i, l in enumerate(read(lf).splitlines(), 1):
                if "onMessage" in l and "public" in l:
                    line = i
                    break
        reg_out.append({"topic_key": key, "var": var, "cls": cls or var, "file": rel(lf), "line": line,
                        "what": class_doc(read(lf)) if lf else ""})
    return _uniq_mq(out + reg_out)

def _uniq_mq(out):
    seen, uniq = set(), []
    for q in out:
        k = (q["cls"], q["topic_key"])
        if k in seen:
            continue
        seen.add(k)
        uniq.append(q)
    return uniq

# ---------------- 4. jobs / flows / downstream ----------------
def annotation_jobs():
    out = []
    for fqn, p in FQN.items():
        text = strip_java_comments(read(p))
        if "@DongJob" not in text:
            continue
        line = next((i + 1 for i, l in enumerate(read(p).splitlines()) if "@DongJob" in l), None)
        out.append({"name": fqn.split(".")[-1], "src": rel(p), "line": line, "what": class_doc(read(p))})
    return out

def interface_jobs():
    """类里 implements ...ScheduleFlowTask / 有 doTask(ScheduleContext) / execute(JobContext) 的 job 类"""
    out = []
    for fqn, p in FQN.items():
        text = strip_java_comments(read(p))
        m = re.search(r"\b(doTask|execute)\s*\(\s*(?:final\s+)?(?:ScheduleContext|JobContext)\s+\w+", text)
        if "ScheduleFlowTask" not in text and not m:
            continue
        if not m:
            m = re.search(r"\b(doTask|execute)\s*\(", text)
        if not m:
            continue
        line = text[:m.start()].count("\n") + 1
        out.append({"name": fqn.split(".")[-1], "src": rel(p), "line": line,
                    "what": class_doc(read(p))})
    return out

def jobs():
    out = list(annotation_jobs()) + interface_jobs()
    for f in glob.glob(os.path.join(ROOT, "**", "easyjob.properties"), recursive=True):
        if "/target/" in f:
            continue
        for line in read(f).splitlines():
            m = re.match(r"jdd\.easyjob\.desc\.(\w+)\s*=", line.strip())
            if m:
                out.append({"name": m.group(1), "src": rel(f), "line": None, "what": ""})
    by_lower = {j["name"].lower(): j for j in out if str(j.get("src", "")).endswith(".java")}
    merged = []
    for j in out:
        low = j["name"].lower()
        if not str(j.get("src", "")).endswith(".java") and low in by_lower:
            continue          # 同名已有 Java 类版本（能跟链路），丢弃 properties 这条
        merged.append(j)
    seen, uniq = set(), []
    for j in merged:
        if j["name"] in seen:
            continue
        seen.add(j["name"])
        uniq.append(j)
    return uniq

def flows():
    out = []
    for f in glob.glob(os.path.join(ROOT, "**", "liteflow", "*.el.xml"), recursive=True):
        if "/target/" in f:
            continue
        for m in re.finditer(r'<chain\s+name\s*=\s*"([^"]+)"', read(f)):
            out.append({"name": m.group(1), "src": rel(f)})
    return out

def downstream():
    out = []
    for f in glob.glob(os.path.join(ROOT, "**", "*jsf-consumer*.xml"), recursive=True):
        if "/target/" in f:
            continue
        text = re.sub(r"<!--.*?-->", "", read(f), flags=re.S)
        out += re.findall(r'<jsf:consumer\b[^>]*interface="([^"]+)"', text)
    out += annotation_consumers()
    return sorted(set(out))

# ---------------- module assignment ----------------
# 归类来自 <repo>/doc/system-map/modules.json（modules: [{id,cn,group,match}]，按顺序正则匹配）。
# 没有该文件 / 匹配不到时，退化成「类名去后缀小写」的自动模块 id，不猜业务含义。

def module_of(*words):
    blob = " ".join(w for w in words if w)
    hit = smlib.module_of(blob, MODULE_CFG)
    if hit:
        return hit
    first = str(words[0]).split(".")[-1] if words and words[0] else "misc"
    return smlib.auto_module(first)

def main():
    entries = []

    for p in jsf_providers():
        iface = p["interface"]
        simple = iface.split(".")[-1]
        kind = "jsf-man" if ".man.api." in iface else "jsf"
        for m in interface_methods(iface):
            f, ln = impl_line(p["impl"], m["name"]) if p["impl"] else (None, None)
            entries.append({
                "id": f"{kind}/{simple}#{m['name']}",
                "kind": kind,
                "module": module_of(simple, m["name"]),
                "coord": f"{iface}#{m['name']}",
                "role": role_of(m["name"]),
                "what": m["doc"],
                "code": {"file": rel(f), "line": ln},
                "impl": p["impl"],
                "xml": p["xml"],
            })

    for c in controllers():
        entries.append({
            "id": f"http/{c['cls'].split('.')[-1]}#{c['method']}",
            "kind": "http",
            "module": module_of(c["cls"].split(".")[-1], c["path"], c["method"]),
            "coord": f"{c['http']} {c['path']}",
            "role": role_of(c["method"]),
            "what": c["doc"],
            "code": {"file": c["file"], "line": c["line"]},
            "ctrl": c["cls"],
        })

    for q in mq_consumers():
        entries.append({
            "id": f"mq/{q['cls']}" + ("" if q['cls'] != q.get('var') else ""), "kind": "mq-consume",
            "module": module_of(q["cls"], q["topic_key"]),
            "coord": q["topic_key"], "role": "async", "what": q.get("what", ""),
            "code": {"file": q["file"], "line": q["line"]},
        })

    for j in jobs():
        entries.append({"id": f"job/{j['name']}", "kind": "job", "module": module_of(j["name"]),
                        "coord": j["name"], "role": "async", "what": j.get("what", ""),
                        "code": {"file": j["src"], "line": j.get("line")}})

    for f in flows():
        entries.append({"id": f"flow/{f['name']}", "kind": "flow", "module": module_of(f["name"]),
                        "coord": f["name"], "role": "async", "what": "",
                        "code": {"file": f["src"], "line": None}})

    # make ids unique: duplicates get "@<coord-slug>" suffix
    from collections import Counter as _C
    dup = {k for k, v in _C(e["id"] for e in entries).items() if v > 1}
    for e in entries:
        if e["id"] in dup:
            e["id"] = e["id"] + "@" + re.sub(r"[^A-Za-z0-9]+", "-", e["coord"]).strip("-")
    seen_ids = {}
    for e in entries:
        if e["id"] in seen_ids:
            seen_ids[e["id"]] += 1
            e["id"] = f'{e["id"]}#{seen_ids[e["id"]]}'
        else:
            seen_ids[e["id"]] = 1

    out_dir = os.path.join(ROOT, "doc/system-map")
    os.makedirs(out_dir, exist_ok=True)
    def _git(*a):
        return subprocess.run(["git", "-C", ROOT, *a], capture_output=True, text=True).stdout.strip()
    head = _git("rev-parse", "--verify", "origin/" + BASE_BRANCH) or _git("rev-parse", "HEAD")
    import datetime, collections as _c
    doc = {"system": os.path.basename(ROOT.rstrip("/")), "base_sha": head,
           "generated_at": datetime.datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),
           "base_branch": BASE_BRANCH,
           "generated_by": "scan.py v1",
           "counts": dict(_c.Counter(e["kind"] for e in entries)),
           "edges": {"jsf_consumers": downstream()}, "entries": entries}
    with open(os.path.join(out_dir, "index.json"), "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=1)

    from collections import Counter
    print("base_sha", head)
    print("kinds:", dict(Counter(e["kind"] for e in entries)))
    print("modules:", dict(Counter(e["module"] for e in entries).most_common()))
    print("what filled:", sum(1 for e in entries if e["what"]), "/", len(entries))
    print("impl resolved:", sum(1 for e in entries if e.get("impl")))
    print("downstream jsf:", len(doc["edges"]["jsf_consumers"]))

if __name__ == "__main__":
    main()
