#!/bin/bash
# 会话指挥中心 — 网络解锁（/etc/resolver 按域名分流，安全版）
#
# 原理：macOS 的 /etc/resolver/<domain> 文件只为匹配域名（含子域）指定 DNS，
# 其余所有流量仍走系统原 DNS。不劫持整机 DNS、无常驻进程、删文件即还原。
# 以 root 运行（仅写 /etc/resolver 几个文件）。
set -euo pipefail

DOMAINS=(trycloudflare.com argotunnel.com cftunnel.com tailscale.com localhost.run pinggy.io)
RESOLVER_DIR="/etc/resolver"
MARKER="# session-command-netfix"

mkdir -p "$RESOLVER_DIR"
for domain in "${DOMAINS[@]}"; do
  cat > "$RESOLVER_DIR/$domain" <<EOF
$MARKER
nameserver 223.5.5.5
nameserver 119.29.29.29
EOF
  chmod 644 "$RESOLVER_DIR/$domain"
done

dscacheutil -flushcache 2>/dev/null || true
killall -HUP mDNSResponder 2>/dev/null || true
sleep 1

# 自检：被墙域名应能解析；系统 DNS 必须保持原样
# 自检：用系统解析器（dscacheutil 走 /etc/resolver 规则；nslookup 不走，不能用）
if dscacheutil -q host -a name api.trycloudflare.com | grep -q "ip_address"; then
  echo "OK: 被屏蔽域名已可解析（系统 DNS 未改动）"
  echo "DONE"
else
  echo "FAIL: 自检未通过，自动清理 resolver 文件"
  for domain in "${DOMAINS[@]}"; do rm -f "$RESOLVER_DIR/$domain"; done
  dscacheutil -flushcache 2>/dev/null || true
  exit 1
fi