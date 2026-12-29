#!/usr/bin/env python3
"""Shared helpers for the system-map scripts (stdlib only).

Nothing in here may assume a specific repository: modules are discovered from
the filesystem, and business module names come from <repo>/doc/system-map/modules.json
(or fall back to a token derived from the entry's class name).
"""
import glob
import json
import os
import re

MODULES_FILE = os.path.join("doc", "system-map", "modules.json")

def java_roots(repo):
    """every `<x>/src/main/java` (and root-level) that exists, excluding target/"""
    cands = [os.path.join(repo, "src", "main", "java")]
    for pat in ("*/src/main/java", "*/*/src/main/java"):
        cands += glob.glob(os.path.join(repo, pat))
    return sorted({os.path.normpath(p) for p in cands
                   if os.path.isdir(p) and "/target/" not in p and "/src/test/" not in p})

def resource_roots(repo):
    cands = [os.path.join(repo, "src", "main", "resources")]
    for pat in ("*/src/main/resources", "*/*/src/main/resources"):
        cands += glob.glob(os.path.join(repo, pat))
    return sorted({os.path.normpath(p) for p in cands
                   if os.path.isdir(p) and "/target/" not in p and "/src/test/" not in p})

def load_module_config(repo):
    """{modules:[{id,cn,group,match}], ...} from doc/system-map/modules.json（没有就空）"""
    path = os.path.join(repo, MODULES_FILE)
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as fh:
                return json.load(fh)
        except Exception:
            return {}
    return {}

def module_of(blob, config):
    """按 modules.json 的顺序做正则匹配；匹配不到返回 None（调用方走 auto_module）"""
    text = (blob or "").lower()
    for m in (config.get("modules") or []):
        pat = m.get("match")
        if not pat:
            continue
        try:
            if re.search(pat, text):
                return m.get("id")
        except re.error:
            continue
    return None

_SUFFIX = re.compile(r"(WebController|RestController|Controller|Provider|Listener|ServiceImpl|Service|Facade|Rpc|Api|Manager|Handler|Flow)$")

def auto_module(simple_name):
    """没有 modules.json 时的兜底模块 id：去掉接口/类后缀，小写"""
    t = _SUFFIX.sub("", simple_name or "")
    return (t or simple_name or "misc").lower()
