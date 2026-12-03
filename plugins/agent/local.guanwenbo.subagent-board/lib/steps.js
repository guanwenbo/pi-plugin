/**
 * lib/steps.js — 把「子 agent 自己的一行记录」压成一句人话。
 *
 * 宿主把被委派 agent 的每一步都写进了父会话记录，形态是：
 *   { type:"message", role:"tool", toolName:"Read", createdAt,
 *     meta:{ agentName:"fixer", parentToolCallId:"call_xxx", status:"complete" },
 *     blocks:[ { type:"tool_call", name:"Read", args:{…}, result:{…},
 *                durationMs, status:"success" } ] }
 *   { type:"message", role:"assistant",
 *     meta:{ agentName:"fixer", parentToolCallId:"call_xxx" },
 *     blocks:[ {type:"thinking", text}, {type:"text", text} ] }
 *
 * 视图要的是「读取 /path (L68-L135)」「搜索 pattern (3 处匹配)」「M File.java +8 -1」
 * 这种一行摘要，所以参数到摘要的映射集中放这里，别散到视图里。
 */

/** 路径太长就留尾部：`…/assemble/RightAssemblerRegistry.java`。 */
function shortPath(value, keep = 46) {
  const text = String(value ?? "");
  if (text.length <= keep) return text;
  return `…${text.slice(-keep)}`;
}

function oneLine(value, max = 90) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function countLines(value) {
  const text = String(value ?? "");
  if (text === "") return 0;
  return text.split("\n").length;
}

/** result 里可能挂着 details（Bash 的 exitCode、Grep 的匹配数等）。 */
function details(block) {
  const result = block?.result;
  if (result !== null && typeof result === "object" && result.details !== null && typeof result.details === "object") {
    return result.details;
  }
  // 有的工具把 details 塞在 text 里（一坨 JSON 字符串）
  const text = typeof block?.text === "string" ? block.text : "";
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.details === "object" && parsed.details !== null) return parsed.details;
    } catch {
      // 不是 JSON 就算了
    }
  }
  return {};
}

function resultText(block) {
  const content = block?.result?.content;
  if (Array.isArray(content)) {
    return content
      .map((item) => (typeof item?.text === "string" ? item.text : ""))
      .join("\n");
  }
  if (typeof block?.text === "string") {
    const text = block.text;
    if (text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed?.content)) {
          return parsed.content.map((item) => (typeof item?.text === "string" ? item.text : "")).join("\n");
        }
      } catch {
        // 忽略
      }
    }
    return text;
  }
  return "";
}

function lineRange(args) {
  const offset = Number(args?.offset);
  const limit = Number(args?.limit);
  if (Number.isFinite(offset) && Number.isFinite(limit) && limit > 0) {
    return `L${offset + 1}-L${offset + limit}`;
  }
  if (Number.isFinite(limit) && limit > 0) return `L1-L${limit}`;
  if (Number.isFinite(offset) && offset > 0) return `从 L${offset + 1}`;
  return "";
}

/**
 * 一行工具调用/回复/思考 → { kind, label, meta }。
 * label 是「做了什么」，meta 是右侧那枚小标签（行范围、匹配数、退出码、耗时）。
 */
function describeRow(entry) {
  const blocks = Array.isArray(entry?.blocks) ? entry.blocks : [];
  const toolBlock = blocks.find((block) => block?.type === "tool_call");
  const at = Date.parse(String(entry?.createdAt ?? ""));
  const timestamp = Number.isFinite(at) ? at : null;

  if (entry?.role === "tool" && toolBlock !== undefined) {
    const name = String(toolBlock.name ?? entry.toolName ?? "tool");
    const args = toolBlock.args ?? {};
    const info = details(toolBlock);
    const status = String(toolBlock.status ?? info.status ?? "");
    const durationMs = Number.isFinite(toolBlock.durationMs) ? toolBlock.durationMs : null;
    const base = { kind: "tool", at: timestamp, toolName: name, status, durationMs, label: name, meta: "" };

    switch (name) {
      case "Read": {
        const range = lineRange(args);
        const lines = Number(info.lineCount);
        return {
          ...base,
          verb: "读取",
          label: shortPath(args.file_path ?? args.path ?? ""),
          meta: range !== "" ? range : Number.isFinite(lines) ? `${lines} 行` : "",
        };
      }
      case "Write": {
        const lines = countLines(args.content);
        return { ...base, verb: "写入", label: shortPath(args.file_path ?? args.path ?? ""), meta: lines > 0 ? `${lines} 行` : "" };
      }
      case "Edit": {
        const added = countLines(args.new_string);
        const removed = countLines(args.old_string);
        const delta = added > 0 || removed > 0 ? `+${Math.max(0, added - 1)} -${Math.max(0, removed - 1)}` : "";
        return { ...base, verb: "修改", label: shortPath(args.file_path ?? args.path ?? ""), meta: delta };
      }
      case "MultiEdit": {
        const edits = Array.isArray(args.edits) ? args.edits.length : 0;
        return { ...base, verb: "修改", label: shortPath(args.file_path ?? args.path ?? ""), meta: edits > 0 ? `${edits} 处` : "" };
      }
      case "Grep": {
        const text = resultText(toolBlock);
        const matchLines = text.split("\n").filter((line) => line.trim() !== "").length;
        const total = Number(info.matchCount ?? info.numMatches ?? info.totalMatches);
        const meta = Number.isFinite(total) ? `${total} 处匹配` : matchLines > 0 ? `${matchLines} 行匹配` : "";
        return { ...base, verb: "搜索", label: oneLine(args.pattern ?? args.query ?? "", 60), meta };
      }
      case "Glob": {
        const text = resultText(toolBlock);
        const files = text.split("\n").filter((line) => line.trim() !== "").length;
        return { ...base, verb: "查找", label: oneLine(args.pattern ?? "", 60), meta: files > 0 ? `${files} 个文件` : "" };
      }
      case "Bash": {
        const exitCode = Number(info.exitCode);
        return {
          ...base,
          verb: "运行",
          label: oneLine(args.command ?? args.cmd ?? "", 80),
          meta: Number.isFinite(exitCode) ? `exit ${exitCode}` : "",
        };
      }
      case "Task":
      case "TaskWait":
      case "TaskList":
      case "TaskStop": {
        const target = String(info.agent ?? args.agent ?? "");
        return { ...base, verb: "委派", label: oneLine(args.description ?? target ?? name, 60), meta: String(info.status ?? "") };
      }
      case "WebFetch":
        return { ...base, verb: "访问", label: oneLine(args.url ?? "", 70), meta: "" };
      case "WebSearch":
        return { ...base, verb: "搜索", label: oneLine(args.query ?? args.q ?? "", 60), meta: "" };
      case "asktool":
        return { ...base, verb: "提问", label: oneLine(args.question ?? args.title ?? "", 60), meta: "" };
      default: {
        const firstValue = Object.values(args).find((value) => typeof value === "string" && value !== "");
        return { ...base, verb: "", label: oneLine(`${name} ${String(firstValue ?? "")}`, 80), meta: "" };
      }
    }
  }

  if (entry?.role === "assistant") {
    const thinking = blocks.find((block) => block?.type === "thinking" && String(block.text ?? "").trim() !== "");
    const text = blocks.find((block) => block?.type === "text" && String(block.text ?? "").trim() !== "");
    if (thinking !== undefined) {
      return { kind: "thinking", at: timestamp, toolName: "", status: "", durationMs: null, verb: "思考", label: oneLine(thinking.text, 160), meta: "" };
    }
    if (text !== undefined) {
      return { kind: "text", at: timestamp, toolName: "", status: "", durationMs: null, verb: "回复", label: oneLine(text.text, 200), meta: "" };
    }
  }
  return null;
}

module.exports = { describeRow, shortPath, oneLine };