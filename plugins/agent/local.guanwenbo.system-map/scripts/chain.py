#!/usr/bin/env python3
"""Deep chain scanner (read-only).

Given doc/system-map/index.json entries, walk the call chain:
  entry method -> service/impl -> domain -> dao / rpc / mq / ducc / cache
and emit doc/system-map/chains.json with per-entry steps + side-effect signals.

Static analysis only (regex + field/import type resolution); it reports what it
sees, with file:line evidence, and marks truncation instead of guessing.
"""
import os, re, json, sys, glob
from collections import defaultdict, deque

ROOT = sys.argv[1] if len(sys.argv) > 1 else os.getcwd()
ONLY = None
if "--only" in sys.argv:
    ONLY = set(x.strip() for x in sys.argv[sys.argv.index("--only") + 1].split(",") if x.strip())
if "--ids-file" in sys.argv:
    ONLY = set(x.strip() for x in open(sys.argv[sys.argv.index("--ids-file") + 1]) if x.strip())
INDEX = os.path.join(ROOT, "doc/system-map/index.json")
OUT = os.path.join(ROOT, "doc/system-map/chains.json")
MAX_DEPTH = 8
MAX_NODES = 200

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import smlib

JAVA_ROOTS = smlib.java_roots(ROOT)

def read(p):
    with open(p, encoding="utf-8", errors="ignore") as fh:
        return fh.read()

# ---------- class index ----------
FQN, SIMPLE = {}, defaultdict(list)
for base in JAVA_ROOTS:
    for dp, _d, fs in os.walk(base):
        for f in fs:
            if f.endswith(".java"):
                p = os.path.join(dp, f)
                fqn = os.path.relpath(p, base)[:-5].replace(os.sep, ".")
                FQN.setdefault(fqn, p)
                SIMPLE[fqn.split(".")[-1]].append(fqn)

CLASS_CACHE = {}
IMPL = defaultdict(list)   # interface simple name -> impl fqns

def _build_impl_map():
    for fqn, p in FQN.items():
        try:
            t = read(p)
        except Exception:
            continue
        if "implements" not in t and "extends" not in t:
            continue
        m = re.search(r"\bclass\s+\w+[^{]*?\bimplements\s+([\w\.,\s<>{}\?]+?)\{", t, re.S)
        if not m:
            continue
        for part in re.split(r"[,\s]+", m.group(1)):
            name = part.split("<")[0].strip().split(".")[-1]
            if name and name[0].isupper():
                IMPL[name].append(fqn)
_build_impl_map()

MAPPER_TABLE = defaultdict(set)   # mapper/dao fqn -> table names
PO_TABLE = {}

def _build_table_maps():
    # mybatis mapper xml: namespace -> tables
    for xml in glob.glob(os.path.join(ROOT, "**", "mapper", "**", "*.xml"), recursive=True):
        try:
            t = read(xml)
        except Exception:
            continue
        ns = re.search(r'namespace="([^"]+)"', t)
        if not ns:
            continue
        tbls = set(m.group(1) for m in re.finditer(r"(?i)\b(?:from|into|update)\s+([a-z_][a-z0-9_]{2,})", t))
        if tbls:
            MAPPER_TABLE[ns.group(1)] |= tbls
    # PO @TableName
    for fqn, p in FQN.items():
        try:
            t = read(p)
        except Exception:
            continue
        m = re.search(r'@TableName\s*\(\s*(?:value\s*=\s*)?"?([\w]+)"?', t) or \
            re.search(r'@TableName\s+([a-z_][\w]*)', t)
        if m:
            PO_TABLE[fqn] = m.group(1)

_build_table_maps()

def super_class(fqn):
    """class FQN -> its `extends` parent FQN（用于继承来的方法）"""
    p = FQN.get(fqn)
    if not p:
        return None
    text = re.sub(r"/\*.*?\*/", "", read(p), flags=re.S)
    m = re.search(r"\bclass\s+\w+(?:<[^>]*>)?\s+extends\s+([\w\.]+)", text)
    if not m:
        return None
    name = m.group(1).split(".")[-1]
    for imp in re.findall(r"(?m)^\s*import\s+([\w\.]+)\s*;", text):
        if imp.split(".")[-1] == name:
            return imp
    hits = SIMPLE.get(name, [])
    return hits[0] if hits else None

def resolve_impl(fqn):
    """if fqn is an interface (or abstract), return the impl class fqn"""
    name = fqn.split(".")[-1]
    cands = IMPL.get(name, [])
    if not cands:
        return None
    for c in cands:
        if ".provider." in c or ".impl." in c or c.endswith("Impl"):
            return c
    return cands[0]

def brace_block(text, start_idx):
    """return (block_text, end_idx) for the first { after start_idx, balanced"""
    i = text.find("{", start_idx)
    if i < 0:
        return "", start_idx
    depth, j = 0, i
    while j < len(text):
        c = text[j]
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return text[i + 1:j], j
        j += 1
    return text[i + 1:], len(text)

MEMBER_RE = re.compile(
    r"(?P<ann>(?:^\s*@[\w.]+(?:\([^)]*\))?\s*\n)*)"
    r"^\s*(?P<mods>(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)*)"
    r"(?:<[^>\n]+>\s*)?(?P<type>[A-Za-z_][\w<>\[\],\.\s\?]*?)\s+(?P<name>\w+)\s*\(",
    re.M)

def parse_class(fqn):
    if fqn in CLASS_CACHE:
        return CLASS_CACHE[fqn]
    p = FQN.get(fqn)
    info = {"fqn": fqn, "file": p, "fields": {}, "field_keys": {}, "imports": [], "methods": {}, "tx": False}
    if not p:
        CLASS_CACHE[fqn] = info
        return info
    text = read(p)
    info["imports"] = re.findall(r"(?m)^import\s+(?:static\s+)?([\w\.]+);", text)
    info["package"] = (re.search(r"(?m)^package\s+([\w\.]+);", text) or [None, ""])[1]

    # ---- methods / fields: line based (robust vs annotation+generic signatures) ----
    lines = text.splitlines(keepends=True)
    offsets, acc = [], 0
    for l in lines:
        offsets.append(acc)
        acc += len(l)
    cls_idx = next((i for i, l in enumerate(lines) if re.search(r"\b(class|interface|enum)\b", l)), 0)
    info["tx"] = "@Transactional" in "".join(lines[:cls_idx + 1])

    decl_re = re.compile(r"^\s*(?:(?:public|private|protected|static|final|synchronized|abstract|default)\s+)+(?:<[^>]+>\s+)?[\w<>\[\],\.\?]+(?:\s*<[^;\n]*?>)?\s+(\w+)\s*\(")
    pkg_decl_re = re.compile(r"^\s{1,8}(?:<[^>]+>\s+)?[A-Z][\w<>\[\],\.\?]*\s+(\w+)\s*\(")
    field_re = re.compile(r"^\s*(?:(?:private|protected|public|static|final|volatile|transient)\s+)+[\w<>\[\],\.\?]+(?:\s*<[^;\n]*?>)?\s+(\w+)\s*(?:=[^;]*)?;\s*(?://.*)?$")
    for i in range(cls_idx + 1, len(lines)):
        raw = lines[i]
        if raw.lstrip().startswith(("//", "*", "/*")):
            continue
        dm = decl_re.match(raw) or pkg_decl_re.match(raw)
        if dm:
            name = dm.group(1)
            if name in ("if", "for", "while", "switch", "catch", "try", "return", "new", "class"):
                continue
            # find the body: first '{' before any ';'
            j = i
            tail = raw
            while "{" not in tail and ";" not in tail and j + 1 < len(lines):
                j += 1
                tail += lines[j]
            if ";" in tail.split("{")[0]:
                continue  # abstract / interface signature
            if "{" not in tail:
                continue
            block, _end = brace_block(text, offsets[i] + tail.index("{"))
            pre = "".join(lines[max(0, i - 4):i])
            rm = re.match(r"^\s*(?:(?:public|private|protected|static|final|synchronized|abstract|default)\s+)*(?:<[^>]+>\s+)?([\w<>\[\],\.\?]+?)\s+" + re.escape(name) + r"\s*\(", raw)
            ret = rm.group(1) if rm else ""
            info["methods"].setdefault(name, {
                "line": i + 1, "body": block, "ann": pre, "ret": ret,
                "tx": "@Transactional" in pre, "async": "@Async" in pre,
            })
            continue
        fm = field_re.match(raw)
        if fm:
            name = fm.group(1)
            tm = re.match(r"^\s*(?:(?:private|protected|public|static|final)\s+)*([\w\.<>\[\],\?\s]+?)\s+" + re.escape(name) + r"\s*;", raw)
            if tm:
                typ = tm.group(1).strip()
                for kw in ("private", "protected", "public", "static", "final"):
                    typ = re.sub(r"\b" + kw + r"\b", "", typ).strip()
                if typ and typ not in ("class", "interface", "return"):
                    info["fields"][name] = typ
            pre = "".join(lines[max(0, i - 12):i])
            vm = re.search(r'@Value\(\s*"\$\{([^}]+)\}"\s*\)', pre)
            if vm:
                info["field_keys"][name] = vm.group(1)
            lm = re.search(r'@LafValue\(\s*"([^"]+)"\s*\)', pre)
            if lm:
                info["field_keys"][name] = lm.group(1)
                info.setdefault("laf_fields", {})[name] = lm.group(1)
            if vm:
                info["field_keys"][name] = vm.group(1)
                lm = re.search(r'@LafValue\(\s*"([^"]+)"\s*\)', pre)
                if lm:
                    info["field_keys"][name] = lm.group(1)
                    info.setdefault("laf_fields", {})[name] = lm.group(1)

    # @BootReference 字段（DongBoot 注解式下游引用）
    for m in re.finditer(r"@BootReference\b.*?;", text, re.S):
        chunk = m.group(0)
        fm = re.search(r"(?:private|protected|public)\s+([A-Z]\w+)(?:<[^>]*>)?\s+(\w+)\s*;", chunk)
        if fm:
            info.setdefault("boot_refs", {})[fm.group(2)] = fm.group(1)
    for mname, m in info["methods"].items():
        for fname, key in (info.get("laf_fields") or {}).items():
            if re.search(r"\b" + re.escape(fname) + r"\b", m["body"]):
                info.setdefault("laf_getters", {})[mname] = key
    CLASS_CACHE[fqn] = info
    return info

def resolve_type(type_str, owner_fqn):
    t = re.sub(r"<.*", "", type_str).strip().split(".")[-1]
    if not t or t[0].islower():
        return None
    info = parse_class(owner_fqn)
    for imp in info["imports"]:
        if imp.split(".")[-1] == t:
            return imp
    if t in SIMPLE:
        # prefer same package then any
        pkg = info.get("package", "")
        for c in SIMPLE[t]:
            if c.startswith(pkg + "."):
                return c
        return SIMPLE[t][0]
    return None

CALL_RE = re.compile(r"(?:(?P<recv>\w+(?:\.\w+)*)\s*\.\s*)?(?P<method>\w+)\s*\(")
KEY_RE = re.compile(r"\b([A-Z][A-Z0-9_]{3,})\b")
DUCC_RE = re.compile(r"DuccConstants\.([A-Z0-9_]+)")
JIMDB_TYPES = ("JimDbUtil", "JimdbUtil", "JimDbClient", "JimdbClient",
               "RedisCacheUtils", "RedisUtil", "RedisClient", "RedisUtils")
DAO_SUFFIX = ("DAO", "Dao", "Mapper", "Repository")
RPC_SUFFIX = ("Rpc", "RPC", "Client", "Service")   # refined by package
MQ_TYPES = ("JmqProducer", "MessageProducer", "JmqTemplate")
EXTERNAL_PKGS = ("com.jd.", "com.jmq.", "org.springframework", "java.", "javax.", "lombok", "com.alibaba", "org.apache")

def classify_receiver(typ):
    if not typ:
        return None
    s = typ.split(".")[-1]
    if s in JIMDB_TYPES:
        return "jimdb"
    if s.endswith(DAO_SUFFIX):
        return "dao"
    if s in MQ_TYPES:
        return "mq"
    if "ducc" in typ.lower() or s in ("DuccConfiguration",):
        return "ducc"
    if s.endswith(("Rpc", "RPC")):
        return "rpc"
    if s in ("JmqProducer",):
        return "mq"
    return None

def walk(entry_fqn, entry_method, seed_cls=None):
    """BFS over call chain from one method"""
    nodes, edges, signals = [], [], defaultdict(set)
    queue = deque([(entry_fqn, entry_method, 0)])
    seen = set()
    truncated = False
    while queue and len(nodes) < MAX_NODES:
        fqn, meth, depth = queue.popleft()
        if (fqn, meth) in seen or depth > MAX_DEPTH:
            if depth > MAX_DEPTH:
                truncated = True
            continue
        seen.add((fqn, meth))
        info = parse_class(fqn)
        mi = info["methods"].get(meth)
        file_rel = os.path.relpath(info["file"], ROOT) if info["file"] else ""
        node = {"depth": depth, "cls": fqn, "method": meth,
                "line": mi["line"] if mi else None}
        nodes.append(node)
        if not mi:
            continue
        body = mi["body"]
        if mi["tx"] or info["tx"]:
            signals["tx"].add(fqn.split(".")[-1] + "#" + meth)
        if mi["async"]:
            signals["async"].add(fqn.split(".")[-1] + "#" + meth)
        for d in DUCC_RE.findall(body):
            signals["ducc"].add(d)
        for k in re.findall(r"(?:Jimdb|Cache|Redis|Jimq)\w*Constants\.([A-Z0-9_]+)", body):
            signals["jimdb_key"].add(k)
        for k in re.findall(r"(?:JimdbCacheKey|RedisKey|CacheKey)\w*\.([A-Z0-9_]+)", body):
            signals["jimdb_key"].add(k)
        # 流程引擎入口（liteflow/矩阵等）：startFlow(Const.flowName.X) / flowName.X
        for k in re.findall(r"(?:flowName|FlowName|flowCode|FLOW_NAME)\.([A-Za-z0-9_]+)", body):
            signals["flow_ref"].add(k)
        for fname, pkey in info["field_keys"].items():
            if not re.search(r"\b" + re.escape(fname) + r"\b", body):
                continue
            if "topic" in pkey.lower():
                signals["mq_topic"].add(pkey)
        # key constants used on lines that also call jimdb / lock
        for line in body.splitlines():
            if re.search(r"\.(lock|unlock|tryLock)\s*\(", line):
                signals["lock"].add(re.sub(r"\s+", " ", line.strip())[:120])
            if re.search(r"(jmqProducer|producer|Producer)\.\w+\s*\(", line):
                for k in KEY_RE.findall(line):
                    signals["mq_key"].add(k)
        # 1) 直接调用外部接口字段（类型不在本仓库）→ 下游
        for fname, ftype in info["fields"].items():
            simple = re.sub(r"<.*", "", ftype).strip().split(".")[-1]
            if simple and simple[0].isupper() and resolve_type(ftype, fqn) is None:
                if re.search(r"\b" + re.escape(fname) + r"\s*\.\s*(\w+)\s*\(", body):
                    for mm2 in re.finditer(r"\b" + re.escape(fname) + r"\s*\.\s*(\w+)\s*\(", body):
                        signals["rpc"].add(f"{simple}#{mm2.group(1)}")
        # 2) 链式：a.getter().method(...)，getter 返回外部接口
        for cm2 in re.finditer(r"(\w+)\s*\.\s*(\w+)\s*\(\s*\)\s*\.\s*(\w+)\s*\(", body):
            recv2, getter, method2 = cm2.group(1), cm2.group(2), cm2.group(3)
            recv_type = info["fields"].get(recv2)
            if not recv_type:
                continue
            rc_fqn = resolve_type(recv_type, fqn)
            if rc_fqn and rc_fqn in FQN:
                rt = parse_class(rc_fqn)["methods"].get(getter, {}).get("ret")
                if rt:
                    rs = re.sub(r"<.*", "", rt).strip().split(".")[-1]
                    if rs and rs[0].isupper() and resolve_type(rt, rc_fqn) is None:
                        signals["rpc"].add(f"{rs}#{method2}")
        # follow calls
        for cm in CALL_RE.finditer(body):
            recv, name = cm.group("recv"), cm.group("method")
            if name in ("if", "for", "while", "switch", "catch", "return", "new", "log", "info",
                        "warn", "error", "debug", "equals", "toString", "valueOf", "format", "size",
                        "isEmpty", "isNotEmpty", "get", "put", "add", "stream", "map", "filter",
                        "collect", "orElse", "of", "ofNullable", "join", "trim", "length"):
                continue
            target_type, target_fqn = None, None
            if recv:
                r = recv.split(".")[-1]
                if r in (info.get("boot_refs") or {}):
                    signals["rpc"].add(f"{info['boot_refs'][r]}#{name}")
                    continue
                if r in info["fields"]:
                    target_type = info["fields"][r]
                    target_fqn = resolve_type(target_type, fqn)
                elif recv.split(".")[0][:1].isupper():
                    target_fqn = resolve_type(recv.split(".")[0], fqn)
                    target_type = recv.split(".")[0]
            else:
                if name in info["methods"] and name != meth:
                    target_fqn, target_type = fqn, fqn.split(".")[-1]
            if target_fqn and re.search(r"(DTO|Dto|VO|Vo|BO|Bo|Response|Request|Enum|Constants|Converter|Convert)$", target_fqn.split(".")[-1]):
                target_fqn = None
            if target_fqn and re.search(r"\.(dto|vo|bo|enums|convert|constants)\.", target_fqn):
                target_fqn = None
            kind = classify_receiver(target_type)
            if kind and kind != "ducc":
                signals[kind].add(f"{target_type.split('.')[-1]}#{name}")
            if kind == "dao" and target_fqn:
                tbs = MAPPER_TABLE.get(target_fqn, set())
                if not tbs:
                    for po, tb in PO_TABLE.items():
                        if po.split(".")[-2:] and target_fqn.split(".")[-1].replace("DAO", "").replace("Mapper", "") in po:
                            tbs = {tb}
                            break
                for tb in sorted(tbs):
                    signals["table"].add(tb)
            if target_fqn:
                tinfo = parse_class(target_fqn)
                if target_fqn.split(".")[-1][0].isupper() and target_fqn.split(".")[-1][0].islower():
                    pass
                if name not in tinfo["methods"]:
                    impl = resolve_impl(target_fqn)
                    if impl:
                        target_fqn = impl
                        tinfo = parse_class(target_fqn)
                if name not in tinfo["methods"]:
                    sup = super_class(target_fqn)
                    if sup:
                        sinfo = parse_class(sup)
                        if name in sinfo["methods"]:
                            target_fqn, tinfo = sup, sinfo
                g = (tinfo.get("laf_getters") or {}).get(name)
                if g:
                    signals["ducc"].add(g)
            if target_fqn and target_fqn in FQN and target_fqn not in ("java.util", ""):
                if name in tinfo["methods"]:
                    edges.append([f"{fqn.split('.')[-1]}#{meth}", f"{target_fqn.split('.')[-1]}#{name}"])
                    if kind == "mq" or kind in ("rpc", "dao"):
                        # side effect endpoints: record but don't descend
                        nodes.append({"depth": depth + 1, "cls": target_fqn, "method": name,
                                      "line": tinfo["methods"][name]["line"], "side_effect": kind})
                        seen.add((target_fqn, name))
                        continue
                    queue.append((target_fqn, name, depth + 1))
            elif recv and recv.split(".")[0][:1].isupper():
                pass
    files = sorted({os.path.relpath(FQN[n["cls"]], ROOT) for n in nodes if n["cls"] in FQN})
    return {"nodes": nodes, "edges": edges[:40], "files": files,
            "signals": {k: sorted(v) for k, v in signals.items()}, "truncated": truncated}

def rel(fqn):
    p = FQN.get(fqn)
    return os.path.relpath(p, ROOT) if p else ""

def main():
    idx = json.load(open(INDEX))
    entries = idx["entries"]
    # entry method -> (class fqn, method name)
    def loc(entry):
        code = entry["code"]
        f = code.get("file") or ""
        if not f.endswith(".java"):
            return None, None
        base = None
        for b in JAVA_ROOTS:
            if f.startswith(os.path.relpath(b, ROOT) + os.sep):
                base = b
                break
        if not base:
            return None, None
        fqn = os.path.relpath(os.path.join(ROOT, f), base)[:-5].replace(os.sep, ".")
        return fqn, None

    out = {}
    old_path = OUT
    if ONLY is not None and os.path.exists(old_path):
        try:
            out = json.load(open(old_path)).get("chains", {})
        except Exception:
            out = {}
    for e in entries:
        if e["kind"] not in ("jsf", "jsf-man", "http", "mq-consume", "job"):
            continue
        if ONLY is not None and e["id"] not in ONLY:
            continue
        fqn, _ = loc(e)
        if not fqn:
            continue
        m = e["coord"].split("#")[-1] if "#" in e["coord"] else None
        if e["kind"] == "http":
            # coord is "POST /path"; method name is the tail of id
            m = e["id"].split("#")[-1]
        info = parse_class(fqn)
        if e["kind"] in ("mq-consume", "job"):
            # 入口没有 #method：取该方法行号对应的 public 方法；job 优先 execute
            line = (e.get("code") or {}).get("line")
            cand = None
            for mname, mi in info["methods"].items():
                if line and mi.get("line") == line:
                    cand = mname
                    break
            if not cand and e["kind"] == "job" and "execute" in info["methods"]:
                cand = "execute"
            if not cand:
                pubs = list(info["methods"].keys())
                cand = pubs[0] if pubs else None
            m = cand
        if not m or m not in info["methods"]:
            continue
        out[e["id"]] = walk(fqn, m)

    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump({"base_sha": idx.get("base_sha"), "max_depth": MAX_DEPTH, "chains": out},
                  fh, ensure_ascii=False, separators=(",", ":"))

    depths = [max((n["depth"] for n in v["nodes"]), default=0) for v in out.values()]
    sig = defaultdict(int)
    for v in out.values():
        for k, val in v["signals"].items():
            sig[k] += len(val)
    print("entries traced:", len(out), "(only mode)" if ONLY is not None else "")
    print("max depth dist:", {d: depths.count(d) for d in sorted(set(depths))})
    print("truncated:", sum(1 for v in out.values() if v["truncated"]))
    print("signal totals:", dict(sig))

if __name__ == "__main__":
    main()
