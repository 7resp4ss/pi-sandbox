import { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { basename, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StringDecoder } from "node:string_decoder";
import type { ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { pathTag, type Snapshot } from "./activity.ts";

// Pi merges stdout and stderr before tool_result. Observe the child's original
// stderr instead of interpreting source code printed by cat or grep as errors.
// This is feedback only. Processes control their output.
const processes = channel("child_process");
const diagnostic =
  /^(?:\/[^:\n]+\/)?(?:bash|sh|tee|cp|mv|rm|mkdir|touch|cat|install|chmod): (?:line \d+: )?(.+): (?:Operation not permitted|Permission denied|Read-only file system|不允许的操作|权限不够|权限被拒绝|只读文件系统)\r?$/m;

interface Call {
  command: string;
  cwd: string;
  before?: number;
  started: boolean;
  ambiguous: boolean;
  target?: string;
}

function watch(call: Call, child: ChildProcess) {
  const stream = child.stderr;
  if (!stream || stream.listenerCount("data") === 0) return;
  const decoder = new StringDecoder();
  let tail = "";
  const inspect = (data: Buffer) => {
    const text = tail + decoder.write(data);
    const reported = diagnostic.exec(text)?.[1];
    if (reported) {
      call.target = pathTag(resolve(call.cwd, reported));
      stream.off("data", inspect);
    }
    tail = text.slice(-4096);
  };
  stream.on("data", inspect);
}

export function corroborated(before: number | undefined, target: string, after?: Snapshot) {
  if (before === undefined || !after || after.writes <= before) return false;
  return after.recent.slice(before - after.writes).includes(target);
}

// Never rewrite the command or replace Pi's shell implementation. Duplicate
// concurrent commands cannot be attributed by argv, so omit individual labels.
export function observeShell(activity?: () => Snapshot | undefined) {
  const calls = new Map<string, Call>();
  const onChild = (message: unknown) => {
    const child = (message as { process?: ChildProcess } | null)?.process;
    if (!(child instanceof ChildProcess)) return;
    child.once("spawn", () => {
      if (!["bash", "sh"].includes(basename(child.spawnfile))) return;
      const [, flag, command] = child.spawnargs;
      if (flag !== "-c" || !command || child.spawnargs.length !== 3) return;
      const matched = [...calls.values()].filter((call) => call.command === command);
      const call = matched[0];
      if (!call) return;
      if (matched.length !== 1 || call.started) {
        for (const item of matched) item.ambiguous = true;
        return;
      }
      call.started = true;
      watch(call, child);
    });
  };
  function finish(id: string) {
    const call = calls.get(id);
    if (calls.delete(id) && !calls.size) processes.unsubscribe(onChild);
    return call;
  }
  return {
    start(id: string, command: string, cwd: string) {
      if (!calls.size) processes.subscribe(onChild);
      calls.set(id, { command, cwd, before: activity?.()?.writes, started: false, ambiguous: false });
    },
    finish,
    clear() {
      processes.unsubscribe(onChild);
      calls.clear();
    },
    async result(event: ToolResultEvent): Promise<ToolResultEventResult | undefined> {
      const call = finish(event.toolCallId);
      if (!call?.target || call.ambiguous || event.isError || event.input.command !== call.command) return;
      const output = event.structuredContent;
      if (!output || typeof output !== "object" || !("exit_code" in output) || output.exit_code !== 0) return;
      // Runtime notifications arrive asynchronously. Only wait on a real
      // stderr diagnostic, and never change a status on text alone.
      let matched = corroborated(call.before, call.target, activity?.());
      if (!matched && activity) {
        await delay(20);
        matched = corroborated(call.before, call.target, activity());
      }
      const warning = matched
        ? "[sandbox] Partial failure · Write restricted despite exit 0. Verify changes."
        : "[sandbox] Exit 0 · Permission error not independently confirmed. Verify changes.";
      const content = [...event.content];
      const last = content.at(-1);
      if (last?.type === "text")
        content[content.length - 1] = {
          ...last,
          text: last.text + (last.text.endsWith("\n") ? "\n" : "\n\n") + warning,
        };
      else content.push({ type: "text", text: warning });
      // The structured command output and exit_code are the original process
      // result. Only Pi's tool status and model-facing diagnostic change.
      return { content, structuredContent: output, isError: matched };
    },
  };
}
