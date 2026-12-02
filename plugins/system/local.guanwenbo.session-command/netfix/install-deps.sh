#!/bin/bash
# 会话指挥中心 — 底层依赖自动安装（无需 sudo）
# 插件安装后调用本脚本即可自动补齐依赖：node、cloudflared。
# 退出码：0=全部就绪；2=未安装 Homebrew（需用户先装 brew）
set -euo pipefail

have() { command -v "$1" >/dev/null 2>&1; }

# node：brew 或系统已有均可
if have node || [ -x /opt/homebrew/bin/node ] || [ -x /usr/local/bin/node ]; then
  echo "OK node $(node --version 2>/dev/null || echo present)"
else
  have brew || { echo "NEED_BREW: 请先安装 Homebrew（https://brew.sh）"; exit 2; }
  echo "安装 node..."
  brew install node
fi

# cloudflared：Cloudflare Tunnel 客户端
if have cloudflared || [ -x /opt/homebrew/bin/cloudflared ] || [ -x /usr/local/bin/cloudflared ]; then
  echo "OK cloudflared $(cloudflared --version 2>/dev/null | head -1 || echo present)"
else
  have brew || { echo "NEED_BREW: 请先安装 Homebrew（https://brew.sh）"; exit 2; }
  echo "安装 cloudflared..."
  brew install cloudflared
fi

echo "DEPS_READY"