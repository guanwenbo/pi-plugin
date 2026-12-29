#!/usr/bin/env python3
"""Render one module page from index.json digests (chain-driven)."""
import json, os, sys

ROOT = sys.argv[1]; MODULE = sys.argv[2]
idx = json.load(open(os.path.join(ROOT, "doc/system-map/index.json")))
es = [e for e in idx["entries"] if e["module"] == MODULE]

def card(e):
    d = e.get("digest") or {}
    out = [f"### {e['id']}  【{e['role']}】"]
    out.append(f"- 入口：`{e['coord']}`")
    out.append(f"- 职责：{e['what'] or '（待补）'}")
    flow = " → ".join(s if isinstance(s, str) else s.get("step","") for s in d.get("flow", []))
    if flow:
        out.append(f"- 链路：{flow}")
    data = d.get("data") or {}
    if data.get("tables"):
        out.append(f"- 表：{', '.join('`'+t+'`' for t in data['tables'])}")
    if data.get("jimdb_keys"):
        out.append(f"- 缓存 key：{', '.join('`'+k+'`' for k in data['jimdb_keys'])}")
    if d.get("ducc"):
        out.append(f"- 开关（Ducc）：{', '.join('`'+k+'`' for k in d['ducc'])}")
    if d.get("rpc"):
        out.append(f"- 下游：{', '.join('`'+r+'`' for r in d['rpc'])}")
    if d.get("mq"):
        out.append(f"- 发 MQ：{', '.join('`'+m+'`' for m in d['mq'])}")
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
        out.append(f"- 链路未展开完（深度 {ch.get('max_depth')}，{ch.get('nodes')} 节点，见 chains.json）")
    out.append(f"- 坐标：`{e['code']['file']}:{e['code']['line']}`")
    return "\n".join(out)

groups = [
    ("JSF（C 端）", [e for e in es if e["kind"] == "jsf"]),
    ("HTTP（C 端 /consumer）", [e for e in es if e["kind"] == "http" and "/consumer/" in e["coord"]]),
    ("HTTP（管理端 /web）", [e for e in es if e["kind"] == "http" and "/web/" in e["coord"]]),
    ("其他 HTTP", [e for e in es if e["kind"] == "http" and "/consumer/" not in e["coord"] and "/web/" not in e["coord"]]),
]
parts = []
for title, items in groups:
    if not items:
        continue
    parts.append(f"\n## {title}（{len(items)}）\n")
    parts.append("\n\n".join(card(e) for e in items))
print("\n".join(parts))
