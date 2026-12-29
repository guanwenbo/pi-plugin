/**
 * System Map — PI-Desktop 插件入口。
 *
 * 1) 工具 system_map_scripts：把内置 5+1 个 Python 脚本的绝对目录告诉 agent。
 * 2) 命令 System Map: 生成/刷新能力地图：对当前工作区判断有没有地图，把对应的
 *    整段指令复制到剪贴板并 toast 提示（宿主不允许插件直接往对话里发消息）。
 *
 * 插件本身没有 fs / net 权限；脚本是 agent 用 Bash 在目标仓库里跑的。
 */

const path = require("node:path");
const fs = require("node:fs");

const TOOL_NAME = "system_map_scripts";
const COMMAND_ID = "local.guanwenbo.system-map.generate";
const SCRIPTS = ["scan.py", "chain.py", "condense.py", "render_module.py", "verify.py", "refresh.py"];

function scriptsDir() {
  const dir = path.join(__dirname, "scripts");
  const present = SCRIPTS.filter((f) => fs.existsSync(path.join(dir, f)));
  return { dir, present };
}

async function workspaceRoot() {
  try {
    const ws = await pi.workspace.get();
    if (ws && ws.path) return ws.path;
  } catch {
    /* 没有工作区 */
  }
  return null;
}

function buildPrompt(root) {
  const hasMap = fs.existsSync(path.join(root, "doc", "system-map", "index.json"));
  if (hasMap) {
    return (
      `刷新 ${root} 的系统能力地图：先用 system-map 技能（工具 system_map_scripts 可取到脚本目录）。` +
      `流程：git fetch origin <基线分支>（默认 master）→ 跑 doc/system-map/refresh.py 做增量刷新 → ` +
      `verify.py 自检必须 0 差异 → 提交到 docs/system-map 分支（不推 master）→ ` +
      `告诉我基线 sha、受影响入口数、提交 hash 和分支名。`
    );
  }
  return (
    `给 ${root} 做一份系统能力地图：用 system-map 技能（工具 system_map_scripts 可拿到脚本目录）。` +
    `流程：git fetch origin master（用户另说了分支就用那个）→ 基于它建新分支 docs/system-map（独立 worktree）→ ` +
    `跑 scan.py / chain.py / condense.py / render_module.py ALL → 补 MAP.md 人工段 → ` +
    `verify.py 自检 0 差异 → 提交到新分支 → 最后告诉我新分支名、基线 sha、提交 hash。`
  );
}

async function onLoad() {
  await pi.agent.registerTool({
    name: TOOL_NAME,
    description:
      "Return the absolute directory of the bundled system-map pipeline scripts " +
      "(scan.py / chain.py / condense.py / render_module.py / verify.py / refresh.py). " +
      "Call this before running the pipeline so you use the real paths instead of guessing.",
    risk: "low",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["path"], description: "Fixed action name." },
      },
      required: ["action"],
    },
    execute: async () => {
      const { dir, present } = scriptsDir();
      return {
        dir,
        scripts: present,
        missing: SCRIPTS.filter((f) => !present.includes(f)),
        usage: [
          `python3 ${dir}/scan.py <repo>`,
          `python3 ${dir}/chain.py <repo>`,
          `python3 ${dir}/condense.py <repo>`,
          `python3 ${dir}/render_module.py <repo> ALL`,
          `python3 ${dir}/verify.py <repo>`,
          `python3 ${dir}/refresh.py <repo> [--branch <name>] [--to <sha>] [--full]`,
        ],
        note:
          "每个脚本的第一个参数都是目标仓库根目录（绝对路径）。它们在 <repo>/doc/system-map/ 下读写；" +
          "建议先把 scripts/ 复制到 <repo>/doc/system-map/ 再跑，这样仓库自带脚本可重复运行。",
      };
    },
  });

  await pi.commands.register({
    id: COMMAND_ID,
    title: "System Map：为当前仓库生成 / 刷新能力地图",
    keywords: ["system-map", "system map", "系统地图", "能力地图", "地图", "map"],
    run: async () => {
      const root = await workspaceRoot();
      if (!root) {
        await pi.ui.showToast("System Map：没有打开工作区");
        return;
      }
      const prompt = buildPrompt(root);
      try {
        await pi.clipboard.writeText(prompt);
        const hasMap = fs.existsSync(path.join(root, "doc", "system-map", "index.json"));
        await pi.ui.showToast(
          hasMap
            ? "已复制「刷新系统能力地图」指令，粘贴到输入框发送"
            : "已复制「生成系统能力地图」指令，粘贴到输入框发送"
        );
      } catch {
        await pi.ui.showToast("System Map：写入剪贴板失败（检查 clipboard.write 权限）");
      }
    },
  });
}

async function onUnload() {
  await pi.agent.unregisterTool(TOOL_NAME);
  await pi.commands.unregister(COMMAND_ID);
}

module.exports = { onLoad, onUnload };
