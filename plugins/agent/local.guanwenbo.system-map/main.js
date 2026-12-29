/**
 * System Map — PI-Desktop 插件入口。
 *
 * 只做一件事：把插件内置的 5 个 Python 脚本目录路径告诉 agent。
 * 技能正文（skills/system-map.md）负责流程，脚本负责扫描与渲染；
 * 真正的读写都发生在 agent 用 Bash 跑那些脚本的时候（作用在目标仓库的
 * doc/system-map/ 上），本插件自己没有任何 fs / net 权限。
 */

const path = require("node:path");
const fs = require("node:fs");

const TOOL_NAME = "system_map_scripts";
const SCRIPTS = ["scan.py", "chain.py", "condense.py", "render_module.py", "verify.py"];

function scriptsDir() {
  const dir = path.join(__dirname, "scripts");
  const present = SCRIPTS.filter((f) => fs.existsSync(path.join(dir, f)));
  return { dir, present };
}

async function onLoad() {
  await pi.agent.registerTool({
    name: TOOL_NAME,
    description:
      "Return the absolute directory of the bundled system-map pipeline scripts " +
      "(scan.py / chain.py / condense.py / render_module.py / verify.py). " +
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
        ],
        note: "每个脚本的第一个参数都是目标仓库根目录（绝对路径）。它们在 <repo>/doc/system-map/ 下读写；建议先把 scripts/ 复制到 <repo>/doc/system-map/ 再跑，这样仓库自带脚本可重复运行。",
      };
    },
  });
}

async function onUnload() {
  await pi.agent.unregisterTool(TOOL_NAME);
}

module.exports = { onLoad, onUnload };
