#!/usr/bin/env bash
# 把仓库里的两个工作流插件同步到 PI-Desktop 安装目录（开发态用；正式使用走 releases/*.piplug）
#
# 为什么会先重建内嵌脚手架（scaffold.generated.js）：分发包里插件目录之外没有本仓库，
# adopt_project 与斜杠命令只能靠这份内嵌副本，所以打包/同步前它必须是最新的。
#
# 用法：bash scripts/sync-install.sh                     （重建脚手架 + 同步 + 更新 registry.json 版本）
#      PI_PLUGINS_DIR=/path bash scripts/sync-install.sh  （改安装根目录）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLUGINS_DIR="${PI_PLUGINS_DIR:-$HOME/.pi-desktop/plugins}"
IDS=("gwb.pi-workflow-gates" "gwb.pi-code-review")

echo "→ 重建内嵌脚手架"
node "$ROOT/scripts/build-scaffold.mjs"

sync_one() {
  local id="$1"
  local pkg="$ROOT/plugins/dev/$id"
  local dest="$PLUGINS_DIR/installed/$id"
  [ -f "$pkg/manifest.json" ] || { echo "✘ 找不到插件源码：$pkg" >&2; return 1; }
  [ -d "$dest" ] || { echo "✘ 安装目录不存在：$dest（请先在 PI-Desktop 里安装 $id）" >&2; return 1; }

  # dist/ 是打包产物，package.json 只是给 node 跑测试用的，两者都不该出现在安装目录
  rm -rf "$dest"
  mkdir -p "$dest"
  ( cd "$pkg" && tar -cf - --exclude=dist --exclude=package.json . ) | ( cd "$dest" && tar -xf - )

  local version
  version="$(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('$pkg/manifest.json','utf8')).version)")"
  echo "✓ $id@$version → $dest"
}

for id in "${IDS[@]}"; do sync_one "$id"; done

# 注册表里的版本号必须与 manifest 一致（否则面板/宿主显示陈旧版本）
if [ -f "$PLUGINS_DIR/registry.json" ]; then
  node - "$PLUGINS_DIR/registry.json" "$ROOT" "${IDS[@]}" <<'NODE'
const fs = require("fs");
const [file, root, ...ids] = process.argv.slice(2);
const doc = JSON.parse(fs.readFileSync(file, "utf8"));
const list = Array.isArray(doc) ? doc : doc.plugins || [];
let changed = 0;
for (const id of ids) {
  const hit = list.find((p) => p && p.id === id);
  if (!hit) { console.log(`⚠ registry.json 里没有 ${id}，跳过`); continue; }
  const mf = JSON.parse(fs.readFileSync(`${root}/plugins/dev/${id}/manifest.json`, "utf8"));
  if (String(hit.version) === String(mf.version)) continue;
  hit.version = mf.version;
  hit.updatedAt = new Date().toISOString();
  changed += 1;
  console.log(`→ registry.json 已置 ${id} ${mf.version}`);
}
if (changed) fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
NODE
fi

echo "✓ 完成（重启 App 或 Plugins 页 Reload 后生效）"