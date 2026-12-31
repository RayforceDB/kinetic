import { FileDiff, Terminal, Wrench } from "lucide-react";
import type { JournalBatch } from "./types";
import { AgentMark, Rich } from "./ui";

// A task's journal as people read it: what the agent said, the tools it used
// (collapsed), the files it changed. Each entry is the agent CLI's own JSON
// event (Claude Code, Codex, Gemini CLI, OpenCode), tagged with `agent`.

type Item =
  | { t: "text"; text: string; agent?: string }
  | { t: "tool"; name: string; summary: string; input: unknown; agent?: string; id?: string }
  | { t: "result"; output: string; error: boolean; id?: string }
  | { t: "edit"; path: string; how: string; agent?: string }
  | { t: "final"; text: string; agent?: string }
  | { t: "other"; label: string };

const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v, null, 2));
const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "edit", "write", "patch", "replace", "write_file", "apply_patch"]);

function summary(name: string, input: Record<string, any>): string {
  const p = input.file_path ?? input.filePath ?? input.path ?? input.absolute_path;
  if (p) return String(p);
  if (input.command) return String(Array.isArray(input.command) ? input.command.join(" ") : input.command).slice(0, 160);
  if (input.pattern) return String(input.pattern);
  if (input.url) return String(input.url);
  if (input.query) return String(input.query);
  if (name.startsWith("mcp__kinetic__")) return name.slice(14);
  const first = Object.values(input).find((v) => typeof v === "string");
  return first ? String(first).slice(0, 120) : "";
}

function toolItem(name: string, input: Record<string, any>, agent?: string, id?: string): Item {
  const path = input.file_path ?? input.filePath ?? input.path;
  if (EDITS.has(name) && path) return { t: "edit", path: String(path), how: name.toLowerCase().includes("write") ? "wrote" : "edited", agent };
  return { t: "tool", name, summary: summary(name, input), input, agent, id };
}

/** Flattens journal batches into readable items. */
export function items(batches: JournalBatch[]): Item[] {
  const out: Item[] = [];
  for (const b of batches)
    for (const e of b.entries) {
      const agent = typeof e.agent === "string" ? e.agent : undefined;
      const type = String(e.type ?? "");
      if (type === "assistant" || type === "user") {
        // Claude Code: message.content blocks.
        const content = obj(e.message).content;
        if (typeof content === "string" && type === "assistant") out.push({ t: "text", text: content, agent });
        for (const c of Array.isArray(content) ? content : []) {
          const block = obj(c);
          if (block.type === "text" && type === "assistant" && block.text?.trim()) out.push({ t: "text", text: block.text, agent });
          else if (block.type === "tool_use") out.push(toolItem(String(block.name), obj(block.input), agent, block.id));
          else if (block.type === "tool_result") {
            const text = Array.isArray(block.content) ? block.content.map((x: any) => x?.text ?? "").join("\n") : str(block.content);
            out.push({ t: "result", output: text, error: !!block.is_error, id: block.tool_use_id });
          }
        }
      } else if (type === "result") {
        const r = e.result ?? e.response;
        if (typeof r === "string" && r.trim()) out.push({ t: "final", text: r, agent });
      } else if (type.startsWith("item.")) {
        // Codex: items.
        const item = obj(e.item);
        if (type !== "item.completed") continue;
        if (item.type === "agent_message" && item.text) out.push({ t: "text", text: String(item.text), agent });
        else if (item.type === "command_execution") {
          out.push({ t: "tool", name: "shell", summary: String(item.command ?? ""), input: { command: item.command }, agent });
          if (item.aggregated_output) out.push({ t: "result", output: String(item.aggregated_output), error: Number(item.exit_code) > 0 });
        } else if (item.type === "file_change") for (const ch of Array.isArray(item.changes) ? item.changes : []) out.push({ t: "edit", path: String(obj(ch).path ?? "?"), how: String(obj(ch).kind ?? "changed"), agent });
        else if (item.type === "mcp_tool_call") out.push({ t: "tool", name: `${item.server}:${item.tool}`, summary: "", input: item.arguments, agent });
        else if (item.type === "web_search") out.push({ t: "tool", name: "web_search", summary: String(item.query ?? ""), input: item, agent });
      } else if (type === "message" && e.role === "assistant" && typeof e.content === "string") {
        // Gemini CLI streams text in pieces.
        const last = out.at(-1);
        if (last && last.t === "text" && e.delta) last.text += e.content;
        else out.push({ t: "text", text: e.content, agent });
      } else if (type === "tool_use" && typeof e.tool_name === "string") out.push(toolItem(e.tool_name, obj(e.parameters), agent, String(e.tool_id ?? "")));
      else if (type === "tool_use" && e.part) {
        // OpenCode: part.tool with its state.
        const part = obj(e.part), st = obj(part.state);
        out.push(toolItem(String(part.tool), obj(st.input), agent, String(part.callID ?? "")));
        if (st.output) out.push({ t: "result", output: str(st.output), error: st.status === "error" });
      } else if (type === "tool_result" && e.tool_id) out.push({ t: "result", output: str(e.output ?? e.error), error: e.status === "error" });
      else if (type === "text" && e.part && obj(e.part).text) out.push({ t: "text", text: String(obj(e.part).text), agent });
      else if (type === "kinetic.truncated") out.push({ t: "other", label: `${e.dropped} older entries were left out to fit` });
    }
  return out;
}

export function Journal({ batches }: { batches: JournalBatch[] }) {
  const list = items(batches);
  if (!list.length) return <p className="quiet">The agent has not written anything yet. Its messages and tool calls appear here as it works.</p>;
  return (
    <ol className="journal">
      {list.map((it, i) => {
        if (it.t === "text") return <li key={i} className="j-text"><AgentMark agent={it.agent} /><div className="j-body"><Rich text={it.text} /></div></li>;
        if (it.t === "final") return <li key={i} className="j-final"><span className="label accent">Final answer</span><div className="j-body"><Rich text={it.text} /></div></li>;
        if (it.t === "edit") return <li key={i} className="j-edit"><FileDiff aria-hidden="true" /><span className="mono">{it.path}</span><span className="muted">{it.how}</span></li>;
        if (it.t === "tool")
          return (
            <li key={i} className="j-tool">
              <details>
                <summary>{it.name === "shell" || it.name === "Bash" ? <Terminal aria-hidden="true" /> : <Wrench aria-hidden="true" />}<span className="j-tool-name">{it.name}</span><span className="j-tool-sum">{it.summary}</span></summary>
                <pre>{str(it.input)}</pre>
              </details>
            </li>
          );
        if (it.t === "result")
          return (
            <li key={i} className={`j-result ${it.error ? "err" : ""}`}>
              <details>
                <summary>{it.error ? "Tool failed" : "Tool output"} <span className="muted">· {it.output.split("\n").length} lines</span></summary>
                <pre>{it.output.slice(0, 6000)}</pre>
              </details>
            </li>
          );
        return <li key={i} className="j-other muted">{it.label}</li>;
      })}
    </ol>
  );
}
