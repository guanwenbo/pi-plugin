#!/usr/bin/env python3
"""Condense chains.json into map-writable fields on index.json entries.

Rule: the map keeps only what a reader needs to NAVIGATE a capability:
  flow  : cross-class milestones, business classes only, <= 8 steps
  data  : JimDB key constants + DB tables
  ducc  : Ducc switch constants (behaviour toggles)
  rpc   : downstream JSF/RPC calls
  mq    : MQ topics produced
  risk  : lock / transaction signals
Dropped (stay in chains.json, never written to the map): DTO/VO conversion,
utils, logging, model classes, per-call getters.
"""
import json, os, re, sys

ROOT = sys.argv[1] if len(sys.argv) > 1 else os.getcwd()
IDX = os.path.join(ROOT, "doc/system-map/index.json")
CH = os.path.join(ROOT, "doc/system-map/chains.json")

KEEP_CLS = re.compile(
    r"(ProviderImpl|Controller|Listener|Service|ServiceImpl|Handler|Flow|Rpc|RPC|RpcImpl|DAO|Dao|Mapper|"
    r"Producer|Algorithm|Manager|Facade|Engine|Processor|Node|Job)$")
DROP_CLS = re.compile(r"(DTO|Dto|VO|Vo|BO|Bo|Response|Request|Enum|Constants|Converter|Convert|Utils|Util)$")
KEEP_PKG = re.compile(r"\.(service|provider|handler|flow|rpc|dao|mapper|controller|mq|algorithm|manager|facade|processor|node|job)\.")

def milestone(n):
    cls = n["cls"].split(".")[-1]
    if DROP_CLS.search(cls):
        return False
    if not (KEEP_CLS.search(cls) or KEEP_PKG.search(n["cls"])):
        return False
    if cls in ("HandlerFactory", "BizMonitorUtil", "IdServiceImpl"):
        return False
    return True

def digest(chain):
    steps, seen, last_cls = [], set(), None
    for n in sorted(chain["nodes"], key=lambda x: x["depth"]):
        if not milestone(n):
            continue
        cls = n["cls"].split(".")[-1]
        if cls == last_cls and n["depth"] <= 2:   # collapse controller-entry helpers only
            continue
        last_cls = cls
        label = cls + "#" + n["method"]
        if label in seen:
            continue
        seen.add(label)
        steps.append(label + ("*" if n.get("side_effect") else ""))
        if len(steps) >= 10:
            break
    sig = chain.get("signals") or {}
    out = {
        "flow": steps,
        "data": {"jimdb_keys": sig.get("jimdb_key", [])[:12], "tables": sig.get("table", [])[:12]},
        "ducc": sig.get("ducc", [])[:8],
        "rpc": sig.get("rpc", [])[:8],
        "mq": sig.get("mq_topic", [])[:6],
        "flow_ref": sig.get("flow_ref", [])[:6],
        "risk": {"lock": len(sig.get("lock", [])), "tx": sig.get("tx", [])[:4]},
        "chain": {"nodes": len(chain["nodes"]), "max_depth": max((n["depth"] for n in chain["nodes"]), default=0),
                  "truncated": bool(chain.get("truncated"))},
    }
    return out

def main():
    idx = json.load(open(IDX))
    chains = json.load(open(CH))["chains"]
    n = 0
    for e in idx["entries"]:
        c = chains.get(e["id"])
        if not c:
            continue
        e["digest"] = digest(c)
        n += 1
    idx["digest_rule"] = ("flow=跨类里程碑(业务类,≤8); data=JimDB key+表; ducc=开关; rpc=下游; "
                          "mq=生产 topic; risk=锁/事务。DTO/工具/日志不写入地图，见 chains.json")
    json.dump(idx, open(IDX, "w"), ensure_ascii=False, indent=1)
    print("digested entries:", n, "of", len(idx["entries"]))
    withflow = sum(1 for e in idx["entries"] if e.get("digest", {}).get("flow"))
    print("with flow:", withflow)
    print("with data:", sum(1 for e in idx["entries"] if e.get("digest", {}).get("data", {}).get("tables")
                           or e.get("digest", {}).get("data", {}).get("jimdb_keys")))
    print("with ducc:", sum(1 for e in idx["entries"] if e.get("digest", {}).get("ducc")))
    print("with rpc:", sum(1 for e in idx["entries"] if e.get("digest", {}).get("rpc")))
    print("truncated chains:", sum(1 for e in idx["entries"] if e.get("digest", {}).get("chain", {}).get("truncated")))

if __name__ == "__main__":
    main()
