import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bootstrap } from "./launcher/bootstrap.ts";
import type { SwitchMode } from "./pi/mode-switch.ts";
import { decide, type Policy } from "./policy/config.ts";
import { fileRule, fileTools } from "./policy/paths.ts";
import { decisions, inspectTools, shellDecision } from "./policy/tools.ts";
import { summary, type Activity, type Snapshot } from "./runtime/activity.ts";
import type { Dispatch } from "./runtime/client.ts";
import { approve } from "./ui/review.ts";
import { guidance, missing, registerSandbox, updateStatus } from "./ui/status.ts";

export { decide };
export { describe } from "./ui/status.ts";

export function install(
  pi: ExtensionAPI,
  policy: Policy | undefined,
  activity?: () => Snapshot | undefined,
  switchMode?: SwitchMode,
  dispatch?: Dispatch,
) {
  let previous: Activity | undefined;
  // Pi may dispatch parallel calls. Never replace another call's dialog.
  let queue = Promise.resolve();
  async function blocked(current: Policy, name: string, input: Record<string, unknown>, ctx: ExtensionContext, shell: boolean) {
    const mode = current.mode;
    if (mode === "yolo") return;
    const decision = shell ? shellDecision(current) : inspectTools(pi, current)(name, input ?? {});
    const { action, warning } = decision;
    if (action === "deny") {
      const reason = mode === "read-only" ? " in read-only mode" : "";
      return "Sandbox denied tool " + name + reason + " · " + decision.reason;
    }
    const check = fileTools.has(name);
    const reason = check ? await fileRule(current, name, input, ctx.cwd) : undefined;
    if (reason || action === "allow") return reason;
    if (!ctx.hasUI)
      return "Sandbox requires interactive approval for " + name + " · " + (warning || decision.reason);
    const body = JSON.stringify(input);
    if (body.length > 3000) return "Sandbox approval requires shorter arguments (max 3000 characters)";
    const pending = queue.then(() => policy?.mode === mode ? approve(ctx, name, body, warning) : false);
    queue = pending.then(
      () => {},
      () => {},
    );
    if ((await pending.catch(() => false)) !== true) return "Sandbox did not receive approval for " + name;
    if (policy?.mode !== mode) return "Sandbox mode changed. Retry the tool call.";
    if (check) return fileRule(current, name, input, ctx.cwd);
  }

  // Pi reports thrown hook errors and may continue execution. Always return
  // an explicit denial if the launcher disappears or a session is replaced.
  async function permission(name: string, input: Record<string, unknown>, ctx: ExtensionContext, shell = false) {
    try {
      if (!policy) return { reason: missing };
      // Resolve the live getter once for all path and policy checks, then
      // verify the session again after any asynchronous work.
      const current = { ...policy };
      const reason = await blocked(current, name, input, ctx, shell);
      if (reason) return { reason };
      if (current.mode !== policy.mode) return { reason: "Sandbox mode changed. Retry the tool call." };
      return { mode: current.mode };
    } catch {
      return { reason: "Sandbox could not verify the active session or tool permissions" };
    }
  }

  pi.on("session_start", (_, ctx) => {
    previous = activity?.();
    updateStatus(ctx, policy);
    if (!policy) ctx.ui.notify(missing, "error");
  });
  if (policy) {
    // Pi persists active tools. Hide restricted declarations on each request
    // so a later writable session can recover the user's shell selection.
    // The policy independently denies direct, nested and interactive calls.
    pi.on("context_with_system", ({ messages }) => {
      // The next provider request must see a switch made mid-turn. This
      // projection is a clone, independent of the persistent Pi tool loadout.
      const current = { ...policy };
      const head = messages[0];
      if (head?.role === "system") head.sections = { ...head.sections, sandbox: guidance(current) };
      if (current.mode === "yolo") return { messages };
      const action = decisions(pi, current);
      const visible = (tool: { name: string }) => action(tool.name) !== "deny";
      for (const message of messages) {
        if (message.role !== "system") continue;
        if (message.toolsAdded) message.toolsAdded = message.toolsAdded.filter(visible);
        if (message.toolsRemoved) message.toolsRemoved = message.toolsRemoved.filter(visible);
      }
      return { messages };
    });
  }
  pi.on("tool_call", async (event, ctx) => {
    const { mode, reason } = await permission(event.toolName, event.input, ctx);
    if (!mode) return { block: true, reason };
    if (mode !== "yolo" && event.toolName === "grep" && !event.input.glob)
      event.input.glob = "!{.[eE][nN][vV],.[eE][nN][vV].*}";
    if (fileTools.has(event.toolName) || event.toolName === "bash" || event.toolName === "powershell")
      dispatch?.authorize(event.toolCallId, mode);
  });
  pi.on("tool_execution_end", (event) => dispatch?.finish(event.toolCallId));
  pi.on("turn_end", (event) => {
    const current = activity?.();
    if (!current) return;
    const before = previous;
    previous = current;
    if (!before || !event.toolResults.length || event.outcome !== "completed") return;
    const delta = summary({
      writes: current.writes - before.writes,
      network: current.network - before.network,
    });
    if (!delta) return;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: "sandbox",
          content: "Sandbox activity across restricted tools · " + delta + ". Verify affected results.",
          display: false,
        },
      ],
    };
  });
  pi.on("user_bash", async (event, ctx) => {
    const { mode, reason } = await permission("bash", { command: event.command }, ctx, true);
    if (!mode || !dispatch)
      return { result: { output: reason ?? "Sandbox shell unavailable", exitCode: 1, cancelled: false, truncated: false } };
    return { operations: dispatch.bash(mode) };
  });
  registerSandbox(pi, policy, activity, switchMode);
}

// SDK callers must establish their own OS boundary.
export default function standalone(pi: ExtensionAPI) {
  if (bootstrap()) return;
  install(pi, undefined);
}
