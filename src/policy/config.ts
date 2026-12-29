import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";

const value = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\0\r\n]+$/);
const strings = z.array(value).max(128).default([]);
const pattern = z.string().max(200).regex(/^[^\s*\x00-\x1f]+\*?$|^\*$/);
const patterns = z.array(pattern).max(256).default([]);
const capability = z.enum(["read", "write", "exec", "network", "remoteWrite", "destructive"]);
export const capabilityNames = capability.options;
// Zod silently drops __proto__ from records. Never discard a policy entry.
const capabilities = z.unknown()
  .refine((raw) => raw == null || !Object.hasOwn(raw, "__proto__"), "Invalid tool selector")
  .pipe(z.record(pattern, z.array(capability).min(1).max(capability.options.length)))
  .refine((rules) => Object.keys(rules).length <= 256, "At most 256 capability rules")
  .default({});
const decision = z.enum(["allow", "ask", "deny"]);
const schema = z.strictObject({
  mode: z.enum(["read-only", "workspace-write"]).default("workspace-write"),
  filesystem: z
    .strictObject({
      allowRead: strings,
      allowWrite: strings,
      denyRead: strings,
      denyWrite: strings,
    })
    .prefault({}),
  network: z
    .strictObject({
      model: z.boolean().default(true),
      allowedDomains: strings,
      deniedDomains: strings,
      allowedTools: patterns,
    })
    .prefault({}),
  tools: z
    .strictObject({
      default: decision.default("allow"),
      allow: patterns,
      ask: patterns,
      deny: patterns,
      readOnly: patterns,
      capabilities,
    })
    .prefault({}),
  extensions: strings,
});

export type Config = z.infer<typeof schema>;
export type Capability = z.infer<typeof capability>;
export type ToolRules = Config["tools"];
// Only an explicit startup flag or interactive confirmation can authorize YOLO.
export type Mode = Config["mode"] | "yolo";

export interface Policy {
  mode: Mode;
  defaultMode: Config["mode"];
  distribution: "pi" | "custom";
  noNetwork: boolean;
  workspace: string;
  read: string[];
  write: string[];
  hidden: string[];
  protected: string[];
  network: Config["network"];
  tools: ToolRules;
  modelHosts: Record<string, string>;
  skippedProviders: string[];
  extensions: string[];
  budgetChild?: string;
  sessions?: string;
}

export function matches(patterns: string[], name: string, aliases: string[]) {
  const names = [name, ...aliases];
  return patterns.some((p) => names.some((id) => p.endsWith("*") ? id.startsWith(p.slice(0, -1)) : p === id));
}

export function matchingRule(rules: ToolRules, name: string, aliases: string[]) {
  for (const action of ["deny", "ask", "allow"] as const) {
    if (matches(rules[action], name, aliases)) return action;
  }
}

export function decide(rules: ToolRules, name: string, aliases: string[] = []) {
  return matchingRule(rules, name, aliases) ?? rules.default;
}

export function expandPath(path: string, cwd = process.cwd()): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(cwd, path);
}

export function readJson(path: string, optional: boolean): unknown {
  try {
    if (statSync(path).size > 256 * 1024) throw new Error("File exceeds 256 KiB");
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // JSON parse errors may quote credentials.
    throw new Error(
      "Cannot read " + path + (error instanceof SyntaxError ? " (invalid JSON)" : " (" + String(error) + ")"),
    );
  }
}

export function parseConfig(raw: unknown): Config {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  throw new Error(
    "Invalid sandbox policy\n" +
      result.error.issues.map((i) => "  " + (i.path.join(".") || "config") + " — " + i.message).join("\n"),
  );
}

export function parseOptions(args: string[], agentDir: string) {
  let file: string | undefined;
  let requested: Mode | undefined;
  let noNetwork = false;
  let doctor = false;
  let help = false;
  const read: string[] = [],
    write: string[] = [],
    domains: string[] = [];
  const ask: string[] = [],
    deny: string[] = [];
  let i = 0;
  function next(): string {
    const argument = args[i++];
    if (!argument || argument.startsWith("-")) throw new Error("Missing value for " + args[i - 2]);
    return argument;
  }
  // Only a leading sequence of launcher options can grant permissions. A Pi
  // prompt or an extension flag value must never be mistaken for a grant.
  options: while (i < args.length) {
    switch (args[i++]) {
      case "--":
        break options;
      case "--config":
        file = expandPath(next());
        break;
      case "--read-only":
      case "--workspace-write":
      case "--yolo":
        if (requested) throw new Error("Choose only one workspace mode");
        requested = args[i - 1]!.slice(2) as Mode;
        break;
      case "--no-network":
        noNetwork = true;
        break;
      case "--allow-read":
        read.push(next());
        break;
      case "--allow-write":
        write.push(next());
        break;
      case "--allow-domain":
        domains.push(next());
        break;
      case "--ask-tool":
        ask.push(next());
        break;
      case "--deny-tool":
        deny.push(next());
        break;
      case "--doctor":
        doctor = true;
        break;
      case "--help":
      case "-h":
        help = true;
        break;
      default:
        i--;
        break options;
    }
  }
  const piArgs = args.slice(i);
  const flags = piArgs.includes("--") ? piArgs.slice(0, piArgs.indexOf("--")) : piArgs;
  const misplaced = flags.find((arg) =>
    /^--(config|doctor|read-only|workspace-write|yolo|no-network|allow-domain|allow-read|allow-write|ask-tool|deny-tool)(=|$)/.test(
      arg,
    ),
  );
  if (misplaced) throw new Error("Place sandbox options before Pi arguments: " + misplaced);
  if (flags.some((arg) => /^--(api-key|agent-dir)(=|$)/.test(arg))) {
    throw new Error(
      "Sandbox manages the Pi profile and credentials. Use a provider API key in auth.json or its environment variable.",
    );
  }
  const configPath = file ?? join(agentDir, "sandbox.json");
  const config = parseConfig(help ? {} : readJson(configPath, !file));
  const initialMode = requested ?? config.mode;
  if (initialMode !== "yolo") config.mode = initialMode;
  if (initialMode === "read-only" && write.length)
    throw new Error("--allow-write conflicts with read-only mode");
  if (noNetwork && domains.length) throw new Error("--allow-domain conflicts with --no-network");
  if (noNetwork && initialMode === "yolo") throw new Error("--yolo conflicts with --no-network");
  config.filesystem.allowRead.push(...read);
  config.filesystem.allowWrite.push(...write);
  config.network.allowedDomains.push(...domains);
  if (noNetwork) {
    config.network.model = false;
    config.network.allowedDomains = [];
    config.network.allowedTools = [];
  }
  config.tools.ask.push(...ask);
  config.tools.deny.push(...deny);
  return {
    config: parseConfig(config),
    initialMode,
    noNetwork,
    configPath,
    doctor,
    help,
    piArgs,
    noSession: flags.includes("--no-session"),
    nonInteractive: flags.some((flag, i) => flag === "-p" || flag === "--print" ||
      (flag === "--mode" && (flags[i + 1] === "rpc" || flags[i + 1] === "json"))),
  };
}

export const readOnlyBlockedTools: readonly string[] = ["edit", "write", "bash", "powershell"];

// Derive each mode from the original rules, never from a previous grant.
export function forMode(base: Config, mode: Mode, distribution: Policy["distribution"]): Config {
  if (mode === "yolo") return { ...base, tools: schema.parse({}).tools };
  const deny = new Set(base.tools.deny);
  if (mode === "read-only") for (const name of readOnlyBlockedTools) deny.add(name);
  // Bundled web tools require a network grant in both restricted modes.
  if (distribution === "custom" && !base.network.allowedDomains.length)
    deny.add("web_enable").add("web_search").add("fetch_content").add("source_check");
  return {
    ...base,
    mode: mode === "read-only" ? mode : "workspace-write",
    tools: { ...base.tools, deny: [...deny] },
  };
}
