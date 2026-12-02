#!/bin/bash
# 会话指挥中心 — 网络解锁还原（删除 /etc/resolver 规则文件）
# 只删除本插件写入的、带标记的文件；系统 DNS 从未被改动，无需恢复。
set -euo pipefail

RESOLVER_DIR="/etc/resolver"
MARKER="# session-command-netfix"
REMOVED=0

if [ -d "$RESOLVER_DIR" ]; then
  for file in "$RESOLVER_DIR"/*; do
    [ -f "$file" ] || continue
    if head -1 "$file" | grep -qF "$MARKER"; then
      rm -f "$file"
      REMOVED=$((REMOVED + 1))
    fi
  done
fi

dscacheutil -flushcache 2>/dev/null || true
killall -HUP mDNSResponder 2>/dev/null || true
echo "已删除 $REMOVED 个 resolver 规则文件，系统 DNS 保持原样"
echo "DONE"