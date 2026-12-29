#!/usr/bin/env python3
"""Incremental refresh for the system map.

usage: refresh.py <repo> [--to <sha>] [--full]

Reads base_sha from doc/system-map/index.json, diffs it against the target
(default: origin/master), and only re-traces the entries whose code (or whose
recorded chain files) changed. Everything else keeps its digest.

Steps: scan.py (full, cheap) -> merge old digests -> chain.py --only <ids>
       -> condense.py -> render_module.py ALL -> bump base_sha
"""
import json, os, re, subprocess, sys, datetime

ROOT = sys.argv[1] if len(sys.argv) > 1 else os.getcwd()
HERE = os.path.dirname(os.path.abspath(__file__))
MAPDIR = os.path.join(ROOT, "doc/system-map")
IDX = os.path.join(MAPDIR, "index.json")
FULL = "--full" in sys.argv
TARGET = sys.argv[sys.argv.index("--to") + 1] if "--to" in sys.argv else None
BRANCH_ARG = sys.argv[sys.argv.index("--branch") + 1] if "--branch" in sys.argv else None

def git(*a):
    return subprocess.run(["git", "-C", ROOT, *a], capture_output=True, text=True).stdout.strip()

def run(script, *args):
    r = subprocess.run([sys.executable, os.path.join(HERE, script), ROOT, *args],
                       capture_output=True, text=True)
    if r.returncode != 0:
        print(r.stdout[-2000:]); print(r.stderr[-2000:])
        raise SystemExit(f"{script} failed")
    return r.stdout

def module_assign(changed):
    """返回 (shared_hit, hit_modules, unknown_hit)。模块来自 modules.json，匹配不到算 unknown（保守=全量）。"""
    sys.path.insert(0, HERE)
    import smlib
    cfg = smlib.load_module_config(ROOT)
    SHARED_RE = re.compile(r"(/common/|/bootstrap/resources/|"
                           r"(Constants|Enum|Utils?|Helper)\.java$|\.properties$|\.el\.xml$|jsf-provider.*\.xml$|jsf-consumer.*\.xml$)")
    shared = any(SHARED_RE.search(f) for f in changed)
    mods, unknown = set(), False
    for f in changed:
        hit = smlib.module_of(f, cfg)
        if hit:
            mods.add(hit)
        elif not SHARED_RE.search(f):
            unknown = True
    return shared, mods, unknown

def main():
    if not os.path.exists(IDX):
        print("no doc/system-map/index.json — run the full pipeline first (scan/chain/condense/render).")
        raise SystemExit(1)
    old = json.load(open(IDX))
    old_sha = old.get("base_sha") or ""
    branch = BRANCH_ARG or old.get("base_branch") or "master"
    target = TARGET or git("rev-parse", "origin/" + branch)
    if not target:
        raise SystemExit(f"cannot resolve origin/{branch} (run: git fetch origin {branch})")
    if target == old_sha and not FULL:
        print(f"up to date: base_sha == {target[:10]} ({old.get('generated_at','?')})")
        return
    # 基线校验：当前工作树必须已经包含 target（否则会「扫旧代码、盖新 base_sha」，以后永久漏更新）
    if old_sha and not FULL:
        anc = subprocess.run(["git", "-C", ROOT, "merge-base", "--is-ancestor", target, "HEAD"])
        if anc.returncode != 0:
            raise SystemExit(
                f"HEAD 还没包含 {branch} 的最新提交 {target[:10]}；先 `git merge origin/{branch}`（或 rebase）再跑 refresh.py"
            )

    changed = []
    if old_sha and not FULL:
        raw = git("diff", "--name-only", f"{old_sha}..{target}", "--", "src/main/*", "*/src/main/*")
        changed = [l for l in raw.splitlines() if l.strip()]
    print(f"base {old_sha[:10] or '-'} -> {target[:10]}   changed files: {len(changed)}")

    # 1. full entry scan (cheap) — regenerates index.json without digests
    run("scan.py")
    new = json.load(open(IDX))
    new["base_sha"] = target
    new["base_branch"] = branch
    new["generated_at"] = datetime.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")

    # 变更文件 → 受影响范围：共享代码/公共模块=全量；否则按模块
    changed_set = set(changed)
    shared_hit, hit_modules, unknown_hit = module_assign(changed_set) if changed_set else (False, set(), False)
    print(f"shared files changed: {shared_hit}  modules touched: {sorted(hit_modules)}  unmapped: {unknown_hit}")

    old_by_id = {e["id"]: e for e in old.get("entries", [])}
    CHAINABLE = ("jsf", "jsf-man", "http", "mq-consume", "job")
    affected = []
    for e in new["entries"]:
        o = old_by_id.get(e["id"])
        d = (o or {}).get("digest")
        if e["kind"] not in CHAINABLE:
            if d:
                e["digest"] = d
            continue
        if FULL or not d:
            affected.append(e["id"]); continue
        if shared_hit or unknown_hit or e["module"] in hit_modules or e["code"].get("file") in changed_set:
            affected.append(e["id"]); continue
        e["digest"] = d          # unchanged → keep old digest
    json.dump(new, open(IDX, "w"), ensure_ascii=False, indent=1)

    print(f"affected entries: {len(affected)} / {len(new['entries'])}")
    if affected:
        if FULL:
            run("chain.py")
        else:
            ids_file = os.path.join(MAPDIR, ".refresh-ids")
            open(ids_file, "w").write("\n".join(affected))
            try:
                run("chain.py", "--ids-file", ids_file)
            finally:
                os.remove(ids_file)
        run("condense.py")
        new = json.load(open(IDX))
        new["base_sha"] = target
        new["generated_at"] = datetime.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
        json.dump(new, open(IDX, "w"), ensure_ascii=False, indent=1)
    run("render_module.py", "ALL")
    print("refresh done. verify with: python3 doc/system-map/verify.py", ROOT)

if __name__ == "__main__":
    main()
