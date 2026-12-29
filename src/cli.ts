#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxManager as runtime, SandboxRuntimeConfigSchema } from "@anthropic-ai/sandbox-runtime";
import { entries } from "./entrypoints.ts";
import { childPath, filesystem, hostPath, localExtensions, workspaceAccess } from "./launcher/filesystem.ts";
import { readProfile, startRelay } from "./launcher/model.ts";
import { warning } from "./pi/mode-switch.ts";
import { expandPath, forMode, parseOptions, type Policy } from "./policy/config.ts";
import { contains } from "./policy/paths.ts";
import { publishActivity } from "./runtime/activity.ts";
import type { Launch } from "./runtime/client.ts";
import { describe } from "./ui/status.ts";

const help = [
  "Usage: pi-sandbox [sandbox options] [--] [pi arguments]",
  "  --read-only          Disable Pi shell commands and workspace writes",
  "  --workspace-write    Use workspace-write mode for this session",
  "  --yolo               Run all tools with host user permissions",
  "  --no-network         Disable all network grants, including the model",
  "  --allow-read PATH    Grant read access to an existing path",
  "  --allow-write PATH   Grant read and write access to an existing path",
  "  --allow-domain HOST  Add a network destination, e.g. registry.npmjs.org:443",
  "  --ask-tool PATTERN   Require confirmation for a tool name or prefix*",
  "  --deny-tool PATTERN  Deny matching tool calls",
  "  --config FILE        Use this trusted policy instead of ~/.pi/agent/sandbox.json",
  "  --doctor             Check the real sandbox and print its effective policy",
  "  --help               Show this help. Use -- --help for Pi options.",
  "  Switch modes with /sandbox r, /sandbox w or /sandbox yolo in the main terminal.",
  "",
  "Examples:",
  "  pi-sandbox --read-only -p 'Review this repository'",
  "  pi-sandbox --allow-domain registry.npmjs.org:443 -- -e ./tools.ts",
].join("\n");

function hostEnvironment() {
  const env: NodeJS.ProcessEnv = { HOME: homedir(), SHELL: "/bin/bash" };
  for (const key of [
    "PATH", "USER", "LOGNAME", "TMPDIR", "TERM", "TERM_PROGRAM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "NO_COLOR", "TZ",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

interface LauncherProfile {
  sessions: "sandbox-sessions" | "orchestrator-sessions";
  extensions: string[];
  prepare: (profile: string, provider?: string) => object;
}

export async function run(args: string[], launcher?: LauncherProfile) {
  const agentDir = expandPath(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
  const options = parseOptions(args, agentDir);
  if (options.help) {
    console.log(help);
    return 0;
  }
  if (!["darwin", "linux"].includes(process.platform))
    throw new Error("Requires macOS or Linux with bubblewrap");
  if (process.env.SANDBOX_RUNTIME)
    throw new Error("Already inside Sandbox Runtime. Run pi directly inside this boundary.");

  const base = options.config;
  if (launcher) base.extensions = [...new Set([...launcher.extensions, ...base.extensions])];
  const distribution = launcher ? "custom" : "pi";
  const { initialMode: mode, configPath, doctor, piArgs, noSession, nonInteractive, noNetwork } = options;
  const models = readProfile(agentDir, piArgs, base.network.model, base.network.deniedDomains);
  const hostEnv = hostEnvironment();
  // Keep the original grants available for live switching. The read-only
  // process is wrapped independently with no workspace or /tmp write grant.
  const config = forMode(base, "workspace-write", distribution);
  const access = workspaceAccess(config, agentDir, !doctor && !noSession, configPath, launcher?.sessions, await localExtensions(piArgs));
  const interactive = !!(!doctor && !nonInteractive && process.stdin.isTTY && process.stdout.isTTY);
  const allowedDomains = [...new Set(config.network.allowedDomains)];
  const policy: Policy = {
    ...access,
    network: { ...config.network, allowedDomains },
    modelHosts: Object.fromEntries(models.targets.map(({ id, endpoint }) => [id, endpoint.host])),
    skippedProviders: models.skipped,
    tools: config.tools,
    mode,
    defaultMode: base.mode,
    distribution,
    noNetwork,
  };
  // The switch record, Pi profile and launch plan must stay outside the
  // shared /tmp grant, including on Linux where tmpdir() usually is /tmp.
  const root = contains(realpathSync("/tmp"), realpathSync(tmpdir())) ? homedir() : tmpdir();
  const dir = realpathSync(mkdtempSync(join(root, "pi-sandbox-")));
  const saved = ["PATH", "TMPDIR", "JAVA_TOOL_OPTIONS", "GIT_CONFIG_COUNT", "CLAUDE_CODE_TMPDIR"];
  const previous = new Map(saved.map((key) => [key, process.env[key]]));
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  let stopActivity: (() => void) | undefined;
  try {
    const home = join(dir, "home");
    const profile = join(dir, "private");
    const control = join(dir, "control");
    const bin = join(control, "bin");
    const temp = join(home, "tmp");
    for (const subdir of [profile, temp, bin]) mkdirSync(subdir, { recursive: true, mode: 0o700 });
    access.hidden.push(profile, join(dir, "host-only"));
    access.protected.push(control);
    writeFileSync(join(dir, "host-only"), "unreadable from inside");
    writeFileSync(join(control, "policy.json"), JSON.stringify(policy));
    writeFileSync(join(profile, "args.json"), JSON.stringify(piArgs));
    const prepared = launcher?.prepare(profile, models.selected);
    const mcp = join(agentDir, "mcp.json");
    if (!doctor && existsSync(mcp)) copyFileSync(mcp, join(profile, "mcp.json"));
    // Restore a child model only when its provider has an available route.
    const children = prepared && "subagents" in prepared ? prepared.subagents : undefined;
    const subagents = children && typeof children === "object" ? children : undefined;
    // The inference relay streams HTTP responses, including Codex SSE.
    writeFileSync(join(profile, "settings.json"), JSON.stringify({
      ...models.settings, ...prepared,
      ...((subagents || models.subagentModel) && { subagents: { ...subagents, defaultModel: models.subagentModel } }),
      ...(policy.modelHosts["openai-codex"] && { transport: "sse" }),
    }));
    if (models.targets.length) {
      relay = await startRelay(models, policy.network.deniedDomains);
      writeFileSync(join(profile, "models.json"), JSON.stringify({ providers: relay.providers }));
    }
    writeFileSync(join(profile, "auth.json"), JSON.stringify(relay?.auth ?? {}));
    symlinkSync(entries.pi, join(bin, "pi"));

    // Pi may already have downloaded its two file-search helpers.
    const helpers: string[] = [];
    for (const name of ["fd", "rg"]) {
      const path = join(agentDir, "bin", name);
      if (existsSync(path) && lstatSync(path).isFile()) {
        helpers.push(path);
        symlinkSync(path, join(bin, name));
      }
    }

    process.env.PATH = hostPath();
    delete process.env.JAVA_TOOL_OPTIONS;
    delete process.env.GIT_CONFIG_COUNT;
    process.env.CLAUDE_CODE_TMPDIR = temp;
    const runtimeConfig = SandboxRuntimeConfigSchema.parse({
      filesystem: filesystem(access, home, control, helpers),
      network: {
        allowedDomains,
        deniedDomains: policy.network.deniedDomains,
        strictAllowlist: true,
      },
    });
    // SRT creates its Linux proxy and observer sockets before /tmp is masked.
    // Put them in the read-only control mount. Pi has a separate writable TMPDIR.
    if (process.platform === "linux") process.env.TMPDIR = control;
    await runtime.initialize(runtimeConfig, undefined, !doctor);
    if (!doctor) stopActivity = publishActivity(runtime.getSandboxViolationStore(), control);
    if (process.platform === "linux") {
      const { warnings } = runtime.checkDependencies();
      const unsupported = warnings.find((message) => /seccomp|older than/i.test(message));
      if (unsupported) throw new Error(unsupported);
    }
    if (!runtime.isSandboxingEnabled()) throw new Error("Sandbox Runtime unavailable");

    const wrap = async (readOnly: boolean) => {
      const fs = readOnly ? filesystem({ ...access, write: [] }, home, control, helpers) : runtimeConfig.filesystem;
      const { argv } = await runtime.wrapWithSandboxArgv(
        'exec "$PI_SANDBOX_NODE" "$PI_SANDBOX_ENTRY"', "/bin/bash", { filesystem: fs },
      );
      return argv;
    };
    const env: NodeJS.ProcessEnv = {
      PATH: childPath(bin), HOME: home, SHELL: "/bin/bash", GIT_CONFIG_NOSYSTEM: "1", TMPDIR: temp,
      PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), PI_OFFLINE: "1", NODE_USE_ENV_PROXY: "1",
      PI_SANDBOX_NODE: process.execPath, PI_SANDBOX_ENTRY: entries.worker,
      PI_SANDBOX_CONTROL: control,
    };
    for (const key of ["TERM", "TERM_PROGRAM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "NO_COLOR", "TZ"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    if (doctor) {
      const restricted = mode === "read-only" ? mode : "workspace-write";
      const code = await supervise(await wrap(restricted === "read-only"), { ...env, PI_SANDBOX_TOOL_MODE: restricted }, true);
      if (!code) {
        console.log(describe(policy));
        if (mode === "yolo") console.log("Doctor checks the restricted tool process only.");
      }
      return code;
    }
    const launch: Launch = {
      argv: { "read-only": await wrap(true), "workspace-write": await wrap(false) }, env, host: hostEnv,
    };
    writeFileSync(join(profile, "launch.json"), JSON.stringify(launch));
    if (mode === "yolo") console.error(warning);
    const port = runtime.getProxyPort();
    const token = runtime.getProxyAuthToken();
    const proxy = port && token ? "http://srt:" + token + "@127.0.0.1:" + port : undefined;
    return await supervise([process.execPath, entries.pi], {
      ...hostEnv, TMPDIR: profile,
      PI_CODING_AGENT_DIR: profile, PI_SUBAGENT_PI_BINARY: join(bin, "pi"),
      PI_CODING_AGENT_SESSION_DIR: policy.sessions, PI_OFFLINE: "1",
      PI_SANDBOX_PROXY: proxy, NO_PROXY: "localhost,127.0.0.1",
      PI_SANDBOX_CONTROL: control, PI_SANDBOX_INITIAL: interactive ? "interactive" : "start",
    });
  } finally {
    stopActivity?.();
    try {
      await Promise.all([runtime.reset(), relay?.close()]);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

function supervise(argv: string[], env: NodeJS.ProcessEnv, relayOutput = false) {
  return new Promise<number>((resolve, reject) => {
    // Only the host can access redirected files outside the sandbox.
    // The interactive Pi process needs its original terminal descriptors.
    const child = spawn(argv[0]!, argv.slice(1), {
      env, stdio: relayOutput ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    child.stdout?.pipe(process.stdout, { end: false });
    child.stderr?.pipe(process.stderr, { end: false });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    const signals = ["SIGINT", "SIGHUP", "SIGTERM"] as const;
    for (const signal of signals) process.on(signal, forward);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      for (const sig of signals) process.off(sig, forward);
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
}

if (import.meta.main) {
  try {
    process.exitCode = await run(process.argv.slice(2));
  } catch (error) {
    console.error("pi-sandbox: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
