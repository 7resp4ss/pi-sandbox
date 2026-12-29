import { basename, dirname, extname } from "node:path";
import type { ExtensionAPI, ToolInfo } from "@earendil-works/pi-coding-agent";
import { childGuardPath } from "./child-extensions.ts";
import { contains, fileTools } from "./paths.ts";
import { capabilityNames, matches, matchingRule, readOnlyBlockedTools, type Capability, type Policy } from "./config.ts";

const resources = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

// Selectors supplement Pi tool names, including tools registered after startup.
// Keep precedence global: an exact allow cannot override a denied source.
function selectors(name: string, info?: ToolInfo, input?: Record<string, unknown>) {
  // Pi normalizes hyphens and may truncate a tool name. The namespace
  // keeps the original mcp.json server ID as its first alias.
  const namespace = info?.namespace;
  const server = namespace?.name.startsWith("mcp__")
    ? namespace.aliases?.[0] ?? namespace.name.slice(5)
    : /^mcp__(.+?)__/.exec(name)?.[1];
  const path = info?.sourceInfo?.path;
  const aliases: string[] = [];
  if (server) aliases.push("mcp:" + server);
  else if (resources.has(name) || path === "builtin:mcp")
    aliases.push("mcp:" + (typeof input?.server === "string" ? input.server.trim() : ""));
  if (!path) return aliases.length ? aliases : ["plugin:unknown"];
  if (path.startsWith("builtin:") || path === "<inline:sandbox>" || path === childGuardPath) return aliases;
  // A plugin can provide MCP-shaped tools. Keep both sources in the decision.
  const stem = basename(path, extname(path));
  const parent = dirname(path);
  const id = stem === "index" ? basename(["dist", "src", "bundle"].includes(basename(parent)) ? dirname(parent) : parent) : stem;
  return [...aliases, "plugin:" + id, "plugin:" + path];
}

// Only the selected packages can supply these unannotated tools. Interactive
// helpers and guarded delegation can run in r without granting arbitrary reads.
const integrations = new Map([
  ["pi-subagents", new Set(["subagent", "subagent_agents", "subagent_status", "subagent_wait"])],
  ["pi-token-budget", new Set([
    "get_context_remaining", "history_list_windows", "history_list_items", "history_read_item",
    "history_search_contents", "notes_list_files_by_prefix", "notes_read_file", "notes_search_contents",
  ])],
  ["pi-web-access", new Set(["web_enable", "web_search", "fetch_content", "get_search_content", "source_check"])],
  ["rpiv-ask-user-question", new Set(["ask_user_question"])],
  ["pi-plan-mode", new Set(["plan_mode_question", "plan_mode_complete"])],
]);

function integration(policy: Policy, name: string, path?: string) {
  if (!path) return;
  for (const root of policy.extensions) {
    const id = basename(root);
    if (!integrations.get(id)?.has(name)) continue;
    if (contains(root, path) || (id === "pi-token-budget" && path === policy.budgetChild)) return id;
  }
}

interface Decision {
  action: "allow" | "ask" | "deny";
  capabilities: Capability[];
  reason?: string;
  warning?: string;
}

function approvalWarning(required: Set<Capability>, sandboxed: boolean) {
  const effects = [];
  if (!sandboxed && required.has("exec")) effects.push("Host execution");
  if (required.has("remoteWrite")) effects.push("Remote write");
  if (required.has("destructive")) effects.push("Destructive change");
  return effects.join(" · ");
}

function evaluate(policy: Policy, name: string, aliases: string[], info?: ToolInfo): Decision {
  const { mode, tools, network } = policy;
  if (mode === "yolo") return { action: "allow", capabilities: [] };

  const builtin = !aliases.length;
  const sandboxed = builtin && (fileTools.has(name) || name === "bash" || name === "powershell");
  const source = aliases[0]?.startsWith("plugin:") ? integration(policy, name, info?.sourceInfo?.path) : undefined;
  const guarded = (builtin && name === "codemode") || (source === "pi-subagents" && name === "subagent") ||
    source === "rpiv-ask-user-question" || source === "pi-plan-mode";
  const web = source === "pi-web-access" && name !== "get_search_content";
  const hints = info?.annotations;
  const required = new Set<Capability>();
  // Preserve the hard limits on shell and mutation even if another extension
  // replaces a built-in. Only a known source earns read access by name.
  if (readOnlyBlockedTools.includes(name)) {
    if (name === "edit") required.add("read");
    required.add(fileTools.has(name) ? "write" : "exec");
  } else if (builtin && (fileTools.has(name) || name === "tool_search")) required.add("read");
  if (source && !guarded) required.add("read");
  if (web) required.add("network");
  if (hints?.readOnlyHint === true || matches(tools.readOnly, name, aliases)) required.add("read");
  if (hints?.destructiveHint === true) required.add("destructive");
  for (const [selector, needs] of Object.entries(tools.capabilities)) {
    if (matches([selector], name, aliases)) for (const need of needs) required.add(need);
  }

  const capabilities = capabilityNames.filter((c) => required.has(c));
  const deny = (reason: string): Decision => ({ action: "deny", capabilities, reason });
  if (mode === "read-only") {
    const blocked = capabilities.find((c) => c !== "read" && c !== "network");
    if (blocked) return deny(blocked + " disabled");
    if (hints?.readOnlyHint === false) return deny("readOnlyHint is false");
    if (!required.has("read") && (!guarded || required.has("network"))) return deny("missing read capability");
  }
  if (required.has("network")) {
    if (policy.noNetwork) return deny("network disabled");
    // Only sandbox workers and the selected web adapter use the proxy grant.
    // A domain entry never authorizes an unrelated host plugin or MCP server.
    if (sandboxed || web) {
      if (!network.allowedDomains.length) return deny("requires network.allowedDomains");
    } else if (!matches(network.allowedTools, name, aliases)) return deny("requires network.allowedTools");
  }

  const rule = matchingRule(tools, name, aliases);
  const action = rule ?? tools.default;
  if (action === "deny") return deny(rule ? "tools.deny" : "tools.default");
  const warning = approvalWarning(required, sandboxed);
  if (action === "ask") return { action, capabilities, warning, reason: rule ? "tools.ask" : "tools.default" };
  if (!rule && warning) return { action: "ask", capabilities, warning };
  return { action, capabilities };
}

export function shellDecision(policy: Policy) {
  return evaluate(policy, "bash", []);
}

// Snapshot the tool registry once per projection. Rebuild it for each call so
// late registrations, annotations and session mode changes take effect.
export function inspectTools(pi: ExtensionAPI, current: Policy) {
  const policy = { ...current };
  const tools = new Map(pi.getAllTools?.().map((info) => [info.name, info]));
  return (name: string, input?: Record<string, unknown>): Decision => {
    const info = tools.get(name);
    const aliases = selectors(name, info, input);
    if (policy.budgetChild && info?.sourceInfo?.path === policy.budgetChild) aliases.push("plugin:pi-token-budget");
    let result = evaluate(policy, name, aliases, info);
    if (!resources.has(name) || aliases[0] !== "mcp:" || policy.mode === "yolo") return result;

    // A shared declaration needs one permissible target. A call with no
    // server reaches every server, including those outside named grants.
    // Check each scope separately so a grant cannot spill across servers.
    const declaration = input === undefined;
    if (declaration && result.action !== "deny") return result;
    if (!declaration && result.action === "deny") return result;
    const rules = policy.tools;
    const scopes = new Set([...rules.deny, ...rules.ask, ...rules.allow, ...rules.readOnly,
      ...Object.keys(rules.capabilities), ...policy.network.allowedTools]);
    const combined = new Set(result.capabilities);
    for (const scope of scopes) {
      if (!scope.startsWith("mcp:")) continue;
      const scoped = evaluate(policy, name, [scope, ...aliases.slice(1)], info);
      if (declaration) {
        if (scoped.action !== "deny") return scoped;
      } else {
        if (scoped.action === "deny") return scoped;
        if (scoped.action === "ask") result = scoped;
        for (const capability of scoped.capabilities) combined.add(capability);
      }
    }
    if (!declaration && result.action === "ask")
      return { ...result, capabilities: [...combined], warning: approvalWarning(combined, false) };
    return result;
  };
}

export function decisions(pi: ExtensionAPI, policy: Policy) {
  const inspect = inspectTools(pi, policy);
  return (name: string, input?: Record<string, unknown>) => inspect(name, input).action;
}
