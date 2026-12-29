import { spawnSync } from "node:child_process";
import { accessSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionToolContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { readOnlyBlockedTools, type Policy } from "../policy/config.ts";
import { fileRule, fileTools } from "../policy/paths.ts";
import { readActivity } from "./activity.ts";
import type { Reply, Request } from "./client.ts";
import { observeShell } from "./shell.ts";

function expectDenied(attempt: () => void) {
  try { attempt(); } catch (e) {
    if (["EPERM", "EACCES", "ENOENT", "EROFS"].includes((e as NodeJS.ErrnoException).code ?? "")) return;
    throw e;
  }
  throw new Error("Sandbox self-check failed");
}

const control = process.env.PI_SANDBOX_CONTROL;
const mode = process.env.PI_SANDBOX_TOOL_MODE;
if (process.env.SANDBOX_RUNTIME !== "1" || !control || !(mode === "read-only" || mode === "workspace-write"))
  throw new Error("Missing tool sandbox");
expectDenied(() => readFileSync(join(control, "..", "host-only")));
expectDenied(() => writeFileSync(join(control, "unexpected-write"), "", { flag: "wx" }));
const policy: Policy = JSON.parse(readFileSync(join(control, "policy.json"), "utf8"));
policy.mode = mode;
if (mode === "read-only") policy.write = [];
accessSync(policy.workspace);

if (!process.send) {
  console.log("Sandbox self-check passed (" + (process.platform === "darwin" ? "Seatbelt" : "bubblewrap") + ")");
  for (const [tool, ...helpers] of [["find", "fd", "fdfind"], ["grep", "rg"]]) {
    const binary = helpers.find((name) =>
      spawnSync(name, ["--version"], { stdio: "ignore", timeout: 2000, killSignal: "SIGKILL" }).status === 0);
    console.log(tool + " · " + (binary ?? "missing " + helpers.join(" or ")));
  }
} else {
  const { builtins } = await import("./client.ts");
  const { createLocalBashOperations } = await import("@earendil-works/pi-coding-agent");
  const tools = new Map(builtins(policy.workspace).map((tool) => [tool.name, tool]));
  const shell = createLocalBashOperations();
  const observe = observeShell(() => readActivity(control));
  const active = new Map<number, AbortController>();
  function send(reply: Reply) {
    if (process.connected) process.send!(reply, () => {});
  }
  process.once("disconnect", () => {
    for (const task of active.values()) task.abort();
  });
  process.on("message", async ({ id, call }: Request) => {
    if (!call) return active.get(id)?.abort();
    const task = new AbortController();
    active.set(id, task);
    const { tool, input, cwd } = call;
    const key = String(id);
    try {
      if (mode === "read-only" && (readOnlyBlockedTools.includes(tool) || tool === "user_bash"))
        throw new Error("Sandbox denied " + tool + " in read-only mode");
      if (tool === "user_bash") {
        const { exitCode } = await shell.exec(String(input.command), cwd, {
          signal: task.signal, timeout: input.timeout as number | undefined,
          onData: (chunk) => send({ id, data: chunk.toString("base64") }),
        });
        return send({ id, exitCode });
      }
      const def = tools.get(tool);
      if (!def) throw new Error("Unknown sandbox tool");
      if (fileTools.has(tool)) {
        const reason = await fileRule(policy, tool, input, cwd);
        if (reason) throw new Error(reason);
      }
      if (tool === "bash") observe.start(key, String(input.command), cwd);
      const ctx = { cwd, model: call.model } as ExtensionToolContext;
      const result = await def.execute(key, input, task.signal, (update) => send({ id, update }), ctx);
      if (tool === "bash") {
        const change = await observe.result({ toolCallId: key, input, ...result } as ToolResultEvent);
        if (change) Object.assign(result, change);
      }
      send({ id, result });
    } catch (error) {
      send({ id, error: error instanceof Error ? error.message : String(error) });
    } finally {
      active.delete(id);
      observe.finish(key);
    }
  });
}
