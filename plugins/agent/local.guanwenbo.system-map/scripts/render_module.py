#!/usr/bin/env python3
"""Render module pages from index.json digests.

usage: render_module.py <repo> <module|ALL> [outdir]

Module display names / groups come from <repo>/doc/system-map/modules.json
(optional): {"modules":[{"id","cn","group","match"}], ...}. Missing → id itself.
"""
import json
import os
import re
import sys

ROOT = sys.argv[1]
WHICH = sys.argv[2] if len(sys.argv) > 2 else "ALL"
OUTDIR = sys.argv[3] if len(sys.argv) > 3 else os.path.join(ROOT, "doc/system-map/modules")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import smlib

IDX = json.load(open(os.path.join(ROOT, "doc/system-map/index.json")))
SHA = (IDX.get("base_sha") or "")[:8]
CFG = smlib.load_module_config(ROOT)
META = {m["id"]: m for m in (CFG.get("modules") or []) if m.get("id")}
CN = {k: (v.get("cn") or k) for k, v in META.items()}
GROUP = {k: (v.get("group") or "") for k, v in META.items()}
REVIEWED = set(CFG.get("reviewed") or [])

def card(e):
    d = e.get("digest") or {}
    out = [f"### {e['id']}  【{e['role']}】",
           f"- 入口：`{e['coord']}`",
           f"- 职责：{e['what'] or '（待补）'}"]
    flow = " → ".join(s if isinstance(s, str) else s.get("step", "") for s in d.get("flow", []))
    if flow:
        out.append(f"- 链路：{flow}")
    data = d.get("data") or {}
    if data.get("tables"):
        out.append("- 表：" + ", ".join(f"`{t}`" for t in data["tables"]))
    if data.get("jimdb_keys"):
        out.append("- 缓存 key：" + ", ".join(f"`{k}`" for k in data["jimdb_keys"]))
    if d.get("ducc"):
        out.append("- 开关（Ducc）：" + ", ".join(f"`{k}`" for k in d["ducc"]))
    if d.get("rpc"):
        out.append("- 下游：" + ", ".join(f"`{r}`" for r in d["rpc"]))
    if d.get("mq"):
        out.append("- 发 MQ：" + ", ".join(f"`{m}`" for m in d["mq"]))
    if d.get("flow_ref"):
        out.append("- 触发流程：" + ", ".join(f"`{f}`" for f in d["flow_ref"]))
    risk = d.get("risk") or {}
    bits = []
    if risk.get("tx"):
        bits.append("事务：" + ", ".join(risk["tx"]))
    if risk.get("lock"):
        bits.append(f"锁×{risk['lock']}")
    if bits:
        out.append("- 风险点：" + "；".join(bits))
    ch = d.get("chain") or {}
    if ch.get("truncated"):
        out.append(f"- 链路未展开完（深度 {ch.get('max_depth')}，{ch.get('nodes')} 节点）")
    out.append(f"- 坐标：`{e['code']['file']}:{e['code']['line']}`")
    return "\n".join(out)

def table(rows, header):
    out = ["| " + " | ".join(header) + " |", "|" + "---|" * len(header)]
    for r in rows:
        out.append("| " + " | ".join(r) + " |")
    return "\n".join(out)

GENERATED_HEADINGS = ("## JSF ·", "## HTTP ·", "## MQ 消费", "## 编排流程", "## 定时任务", "## 待补")


def preserved_section(path):
    """读旧页面里所有「非生成」的 ## 章节（手写的边界 / 主流程 / 落点…），渲染时原样保留。"""
    if not os.path.exists(path):
        return ""
    try:
        txt = open(path, encoding="utf-8").read()
    except Exception:
        return ""
    parts = re.split(r"(?m)^(?=## )", txt)
    kept = []
    for part in parts:
        if not part.startswith("## "):
            continue
        first = part.splitlines()[0].strip()
        if any(first.startswith(h) for h in GENERATED_HEADINGS):
            continue
        kept.append(part.rstrip() + "\n\n")
    return "".join(kept)


def render(mod, entries, keep=""):
    kinds = {}
    for e in entries:
        kinds[e["kind"]] = kinds.get(e["kind"], 0) + 1
    head = [f"# {mod} · {CN.get(mod, mod)}", ""]
    if GROUP.get(mod):
        head.append(f"> 归属：{GROUP[mod]} · 入口 {len(entries)} 条（" +
                    " · ".join(f"{k} {v}" for k, v in sorted(kinds.items())) + "）。")
    else:
        head.append(f"> 入口 {len(entries)} 条（" + " · ".join(f"{k} {v}" for k, v in sorted(kinds.items())) + "）。")
    head.append(f"> 自动生成，基线 `origin/{(IDX.get('base_branch') or 'master')}` @ `{SHA}`；"
                f"复核状态：{'已人工复核' if mod in REVIEWED else '待人工复核'}。")
    head.append(f"> 清单来源：`../index.json`（`module==\"{mod}\"`）。")
    head.append("")
    L = head
    if keep:
        L = head + [keep]

    def sect(title, items):
        if not items:
            return
        L.append(f"## {title}（{len(items)}）")
        L.append("")
        L.append("\n\n".join(card(e) for e in items))
        L.append("")

    sect("JSF · C 端", [e for e in entries if e["kind"] == "jsf"])
    sect("JSF · 管理端", [e for e in entries if e["kind"] == "jsf-man"])
    http = [e for e in entries if e["kind"] == "http"]
    sect("HTTP · C 端 /consumer", [e for e in http if "/consumer/" in e["coord"]])
    sect("HTTP · 管理端 /web", [e for e in http if "/web/" in e["coord"]])
    rest = [e for e in http if "/consumer/" not in e["coord"] and "/web/" not in e["coord"]]
    if rest:
        L.append(f"## HTTP · 其他（{len(rest)}）")
        L.append("")
        L.append(table([[f"`{e['coord']}`", e["what"] or "（待补）", e["role"],
                         f"`{e['code']['file']}:{e['code']['line']}`"] for e in rest],
                       ["入口", "职责", "读写", "坐标"]))
        L.append("")

    for kind, title, cols in (
        ("mq-consume", "MQ 消费（异步）", ["topic key", "listener", "坐标"]),
        ("flow", "编排流程", ["chain", "定义文件"]),
        ("job", "定时任务", ["job", "配置"]),
    ):
        items = [e for e in entries if e["kind"] == kind]
        if not items:
            continue
        L.append(f"## {title}（{len(items)}）")
        L.append("")
        if kind == "flow":
            rows = [[f"`{e['coord']}`", f"`{e['code']['file'].split('/')[-1]}`"] for e in items]
        elif kind == "job":
            rows = [[f"`{e['coord']}`", f"`{e['code']['file']}`"] for e in items]
        else:
            rows = [[f"`{e['coord']}`", f"`{e['code']['file'].split('/')[-1]}`",
                     f"`{e['code']['file']}:{e['code']['line']}`"] for e in items]
        L.append(table(rows, cols))
        L.append("")

    L.append("## 待补")
    L.append("")
    empty = sum(1 for e in entries if not e.get("what"))
    trunc = sum(1 for e in entries if (e.get("digest") or {}).get("chain", {}).get("truncated"))
    L.append(f"- 职责为空 {empty} 条；链路未展开完 {trunc} 条。")
    L.append("- 复核后把模块 id 加进 `modules.json` 的 `reviewed` 数组，并补「已核实的边界」（踩坑）一节。")
    L.append("")
    return "\n".join(L)

by = {}
for e in IDX["entries"]:
    by.setdefault(e["module"], []).append(e)

os.makedirs(OUTDIR, exist_ok=True)
mods = sorted(by) if WHICH == "ALL" else [WHICH]
for m in mods:
    p = os.path.join(OUTDIR, m + ".md")
    keep = preserved_section(p)          # 必须在 open(p, "w") 截断文件之前读
    text = render(m, by[m], keep)
    with open(p, "w", encoding="utf-8") as fh:
        fh.write(text)
    print(f"{m:24} {len(by[m]):3} entries -> doc/system-map/modules/{m}.md")

# orphan cleanup: pages whose module no longer exists（除非像 lottery 这种手工页被删）
if WHICH == "ALL":
    keep = {m + ".md" for m in by}
    for f in os.listdir(OUTDIR):
        if f.endswith(".md") and f not in keep:
            os.remove(os.path.join(OUTDIR, f))
            print("removed orphan", f)
print("total modules:", len(mods), "entries:", sum(len(by[m]) for m in mods))
