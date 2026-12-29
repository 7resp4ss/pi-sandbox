import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SwitchMode } from "../pi/mode-switch.ts";
import type { Policy } from "../policy/config.ts";
import { dataPath } from "../policy/paths.ts";
import { inspectTools, shellDecision } from "../policy/tools.ts";
import { summary, type Snapshot } from "../runtime/activity.ts";
import { clean, review } from "./review.ts";

export const missing = "No OS sandbox. Start the Node.js Pi CLI with the pi-sandbox extension enabled.";

export function updateStatus(ctx: ExtensionContext, policy?: Policy) {
  const host = policy?.mode === "yolo";
  const mode = !policy ? "NOT ACTIVE" : policy.mode === "read-only" ? "r" :
    policy.mode === "workspace-write" ? "w" : "YOLO ⚠";
  // Keep the warning visible in compact footers.
  const status = host && policy?.distribution === "custom" ? mode : "sandbox · " + mode;
  const color = !policy ? "error" : host ? "warning" : undefined;
  ctx.ui.setStatus("sandbox", color && ctx.mode === "tui" ? ctx.ui.theme.fg(color, status) : status);
}

function shell(policy: Policy, rule = shellDecision(policy).action) {
  if (policy.mode === "read-only") return "Disabled";
  if (policy.mode === "yolo") return "Host access";
  if (rule === "deny") return "Disabled by policy";
  return "Sandboxed" + (rule === "ask" ? " · Approval required" : "");
}

// Keep the default view independent of project size, path length and tool count.
export function overview(policy: Policy, active: string[]) {
  const host = policy.mode === "yolo";
  const files = host ? "Host access" : policy.mode === "read-only" ? "Read only · cwd + /tmp" : "Writable · cwd + /tmp";
  const domains = policy.network.allowedDomains.length;
  const grants = policy.network.allowedTools.length;
  const network = host ? "Host access" : policy.noNetwork ? "Disabled" :
    domains ? domains + " allowlist " + (domains === 1 ? "entry" : "entries") : "No extra domains";
  const extra = !host && !policy.noNetwork && grants ? " · " + grants + " tool " + (grants === 1 ? "grant" : "grants") : "";
  const rule = shellDecision(policy).action;
  const inactive = !active.includes("bash") && rule !== "deny";
  return [
    "sandbox · " + (host ? "YOLO ⚠" : policy.mode),
    "  Files    " + files,
    "  Shell    " + shell(policy, rule) + (inactive ? " · Agent tool off" : ""),
    "  Network  " + network + extra,
  ].join("\n");
}

function list(items: string[]) {
  return items.map(clean).join(", ") || "none";
}

// Give the agent actionable limits without injecting the diagnostic inventory.
export function guidance(policy: Policy) {
  if (policy.mode === "yolo") return "YOLO: all enabled tools run outside sandbox file and network rules.";
  const extra = (path: string) => path !== policy.workspace && path !== dataPath("/tmp");
  const read = policy.read.filter(extra);
  const write = policy.mode === "read-only" ? [] : policy.write.filter(extra);
  return [
    "Sandbox " + policy.mode + " in " + clean(policy.workspace) + " and /tmp.",
    policy.mode === "read-only" ? "Pi shell commands and file edits are disabled." : "Bash: " + shell(policy),
    "Protect .env*, .git and .pi. Tool network allowlist: " + list(policy.network.allowedDomains) + " (sandbox proxy).",
    ...(policy.network.deniedDomains.length ? ["Network denied: " + list(policy.network.deniedDomains)] : []),
    ...(read.length ? ["Extra reads: " + list(read)] : []),
    ...(write.length ? ["Extra writes: " + list(write)] : []),
    ...(process.platform === "linux" ? ["Writes to hidden sandbox paths may be temporary."] : []),
  ].join("\n");
}

export function describe(policy: Policy) {
  const hosts = Object.entries(policy.modelHosts ?? {}).map(([id, host]) => id + " (" + host + ")");
  return [
    ...(policy.mode === "yolo" ? ["Sandbox yolo in " + clean(policy.workspace)] : []),
    guidance(policy),
    "Extensions and local MCP servers run on the host. Tool rules apply to Pi calls.",
    hosts.length ? "Model credentials held by host: " + list(hosts) : "Model key: none",
    ...(policy.skippedProviders?.length ? ["Unavailable providers: " + list(policy.skippedProviders)] : []),
    "Sessions: " + clean(policy.sessions ?? "temporary"),
    "Policy extensions: " + list(policy.extensions),
    ...(policy.mode === "yolo" ? [] : [
      "Hidden paths: " + list(policy.hidden.map((path) => local(policy, path))),
      "Write protected: " + list(policy.protected.map((path) => local(policy, path))),
      "Network tool grants: " + list(policy.network.allowedTools),
      "Tool rules: " + clean(JSON.stringify(policy.tools)),
    ]),
  ].join("\n");
}

function local(policy: Policy, path: string) {
  return path.startsWith(policy.workspace + "/") ? "." + path.slice(policy.workspace.length) : path;
}

function details(pi: ExtensionAPI, policy: Policy, snapshot?: Snapshot) {
  const groups = { allow: new Map<string, string[]>(), ask: new Map<string, string[]>(), deny: new Map<string, string[]>() };
  const inspect = inspectTools(pi, policy);
  for (const name of pi.getActiveTools().toSorted()) {
    const { action, capabilities, reason } = inspect(name);
    const label = [capabilities.join(" + "), reason].filter(Boolean).join(" · ");
    const group = groups[action];
    if (!group.has(label)) group.set(label, []);
    group.get(label)!.push(clean(name));
  }
  return [
    describe(policy),
    ...Object.entries(groups).flatMap(([action, group]) => Array.from(group, ([label, names]) =>
      "Active · " + action + " → " + names.join(", ") + (label ? " · " + label : ""))),
    "Session activity (best effort): " + (snapshot ? summary(snapshot) || "none recorded" : "unavailable"),
  ].join("\n");
}

export function registerSandbox(
  pi: ExtensionAPI, policy?: Policy, activity?: () => Snapshot | undefined, switchMode?: SwitchMode,
) {
  const choices = [
    { value: "r", mode: "read-only", description: "Read only" },
    { value: "w", mode: "workspace-write", description: "Workspace write" },
    { value: "yolo", mode: "yolo", description: "All tools unrestricted" },
  ] as const;
  pi.registerCommand("sandbox", {
    description: "Show permissions or switch mode",
    getArgumentCompletions: (prefix) => [
      ...choices
        .filter(({ mode }) => switchMode && policy && (mode !== "yolo" || !policy.noNetwork))
        .map(({ mode, value, description }) => ({
          value, label: value, description: description + (mode === policy?.mode ? " · current" : ""),
        })),
      { value: "details", label: "details", description: "Full permissions" },
    ].filter(({ value }) => value.startsWith(prefix)),
    handler: async (args, ctx) => {
      if (!policy) return ctx.ui.notify(missing, "error");
      const option = args.trim();
      if (!option) return ctx.ui.notify(overview(policy, pi.getActiveTools()), "info");
      if (option === "details") {
        const text = details(pi, policy, activity?.());
        if (ctx.mode === "tui") await review(ctx, "Sandbox details", text);
        else ctx.ui.notify(text, "info");
        return;
      }
      const mode = choices.find((item) => option === item.value || option === item.mode)?.mode;
      if (!mode) return ctx.ui.notify("Use /sandbox r, w, yolo or details.", "warning");
      if (mode === policy.mode) return ctx.ui.notify("Sandbox already in " + mode + " mode.", "info");
      if (!switchMode || ctx.mode !== "tui")
        return ctx.ui.notify("Switching requires the main interactive terminal.", "warning");
      if (mode === "yolo" && policy.noNetwork)
        return ctx.ui.notify("Cannot enable yolo with --no-network.", "warning");
      try {
        await switchMode(mode, ctx);
        updateStatus(ctx, policy);
      } catch (error) {
        ctx.ui.notify("Sandbox switch failed. " + String(error), "error");
      }
    },
  });
}
