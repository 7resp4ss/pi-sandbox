import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { FilesystemConfig } from "@anthropic-ai/sandbox-runtime";
import { expandPath, type Config } from "./config.ts";
import { contains, dataPath, environmentFile, metadata } from "./paths.ts";

export const dist = dirname(fileURLToPath(import.meta.url));

// Use the pinned Pi parser so flag values and literal prompts after -- keep
// their CLI meaning. Import only the parser and path helpers in the launcher.
export async function localExtensions(args: string[]): Promise<string[]> {
  if (!args.some((arg) => arg === "-e" || arg === "--extension")) return [];
  const pi = import.meta.resolve("@earendil-works/pi-coding-agent");
  const { parseArgs } = await import(new URL("./cli/args.js", pi).href);
  const { isLocalPath, resolvePath } = await import(new URL("./utils/paths.js", pi).href);
  const paths: string[] = [];
  for (const value of parseArgs(args).extensions ?? []) {
    if (!isLocalPath(value)) continue;
    const path = resolvePath(value);
    if (existsSync(path)) paths.push(dataPath(path), realpathSync(path));
  }
  return paths;
}

function existingGrant(name: string, workspace: string) {
  const path = expandPath(name, workspace);
  const real = realpathSync(path);
  // Relative grants are convenient for project subdirectories. A symlink
  // supplied by the project must never turn one into a grant on the host.
  const projectRelative = !isAbsolute(name) && !name.startsWith("~/") && name !== "~";
  if ((projectRelative && !contains(workspace, real)) || (contains(workspace, path) && real !== path)) {
    throw new Error("Relative grants must stay in the workspace without symlinks: " + name);
  }
  if (real === "/" || contains(real, homedir())) throw new Error("Refusing an overly broad grant: " + name);
  return real;
}

function sessionDirectory(agentDir: string, workspace: string, namespace: string) {
  const id = createHash("sha256").update(workspace).digest("hex").slice(0, 24);
  const dir = join(agentDir, namespace, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const part of [dirname(dir), dir]) {
    if (!lstatSync(part).isDirectory()) throw new Error("Invalid session directory: " + part);
  }
  return realpathSync(dir);
}

// Linux mounts concrete paths. Discover them in one pass, including hidden
// and gitignored trees. Never descend into a project's directory symlinks.
function protectProjectFiles(roots: string[], hidden: string[], protectedPaths: string[]) {
  const waiting = [...new Set(roots)];
  const visited = new Set<string>();
  const excluded = new Set(hidden);
  for (const root of waiting) {
    if (root.split(sep).some(environmentFile)) throw new Error("Grant includes a protected .env path");
  }
  while (waiting.length) {
    const dir = waiting.pop()!;
    if (visited.has(dir) || excluded.has(dir)) continue;
    visited.add(dir);
    if (!lstatSync(dir).isDirectory()) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (environmentFile(entry.name)) {
        hidden.push(join(dir, entry.name));
        continue;
      }
      if (metadata(entry.name)) protectedPaths.push(join(dir, entry.name));
      if (entry.isDirectory()) waiting.push(join(dir, entry.name));
    }
  }
}

export function workspaceAccess(
  config: Config, agentDir: string, persist: boolean, configPath: string, namespace = "sandbox-sessions",
  cliExtensions: string[] = [],
) {
  const workspace = realpathSync(process.cwd());
  const profile = existsSync(agentDir) ? realpathSync(agentDir) : dataPath(agentDir);
  if (contains(workspace, dataPath(homedir())) || contains(workspace, profile)) {
    throw new Error("Start pi in a project directory that does not contain your home or Pi profile.");
  }
  const grant = (name: string) => existingGrant(name, workspace);
  const sharedTmp = realpathSync("/tmp");
  const read = config.filesystem.allowRead.map(grant);
  const write = config.mode === "read-only" ? [] : [workspace, ...config.filesystem.allowWrite.map(grant)];
  const hidden = config.filesystem.denyRead.map((p) => dataPath(expandPath(p, workspace)));
  const protectedPaths = config.filesystem.denyWrite.map((p) => dataPath(expandPath(p, workspace)));
  if (write.some((root) => root.split(sep).some(metadata)))
    throw new Error("Write grants inside .git or .pi are not allowed");
  if (existsSync(configPath)) {
    const policy = realpathSync(configPath);
    if ([...write, sharedTmp].some((root) => contains(root, policy))) protectedPaths.push(configPath, policy);
  }
  // Protect explicitly selected host code when its path lies in a writable tree.
  const extensionPaths = [...cliExtensions];
  const extensions = config.extensions.map((entry) => {
    if (!entry.startsWith("npm:")) return grant(entry);
    // Load a previously installed Pi package, never run a package manager on the host.
    const name = entry.slice(4);
    if (!/^(?:@[\w-]+\/)?[\w-][\w.-]*$/.test(name)) throw new Error("Expected npm:package without a version");
    const modules = realpathSync(join(agentDir, "npm", "node_modules"));
    extensionPaths.push(modules);
    const path = realpathSync(join(modules, name));
    if (!contains(modules, path)) throw new Error("Pi package links outside node_modules: " + entry);
    return path;
  });
  extensionPaths.push(...extensions);
  const roots = [workspace, ...read, ...write];
  for (const root of roots) {
    if (contains(root, join(profile, "auth.json")))
      throw new Error("Grant includes the host Pi profile: " + root);
    if (hidden.some((p) => contains(p, root))) throw new Error("Grant overlaps a hidden path: " + root);
  }
  protectProjectFiles(roots.filter((root) => root !== sharedTmp), hidden, protectedPaths);
  // /tmp is shared data, never recursively scan other users' temporary trees.
  // macOS resolves the public /tmp alias to /private/tmp.
  read.push(sharedTmp);
  if (config.mode !== "read-only" && !write.includes(sharedTmp)) write.push(sharedTmp);
  if (contains(sharedTmp, profile)) hidden.push(profile);
  protectedPaths.push(...extensionPaths.filter((path) => write.some((root) => contains(root, path))));
  const sessions = persist ? sessionDirectory(agentDir, workspace, namespace) : undefined;
  return {
    workspace,
    read: [...new Set(read)],
    write,
    hidden,
    protected: [...new Set(protectedPaths)],
    extensions,
    sessions,
  };
}

const macTools = [
  "/Applications/Xcode.app/Contents/Developer/usr/bin",
  "/Library/Developer/CommandLineTools/usr/bin",
  "/opt/homebrew/bin",
];
const systemPath = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

// The shell which applies the sandbox must never look up helpers in the project.
export function hostPath() {
  return [...systemPath, ...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : [])].join(":");
}

export function childPath(bin: string) {
  return [
    bin,
    dirname(process.execPath),
    ...(process.platform === "darwin" ? macTools : []),
    ...systemPath,
  ].join(":");
}

function systemPaths() {
  // The same boundary applies to Bash, scripts and file helpers. Keep
  // executables and libraries usable without granting all of /usr and /etc.
  const common = ["/usr/lib", "/usr/libexec", "/usr/local/lib", "/dev"];
  if (process.platform === "linux")
    return {
      deny: ["/"],
      commands: [],
      read: [
        ...common,
        ...systemPath,
        "/lib",
        "/lib64",
        "/usr/lib64",
        "/proc",
        "/sys",
        "/etc/ld.so.cache",
        "/etc/localtime",
        "/etc/ssl/certs",
        "/usr/share/nodejs",
        "/usr/share/git-core",
        "/usr/share/ca-certificates",
      ],
    };
  return {
    deny: ["/"],
    // Seatbelt can grant individual executables without making the directory
    // itself listable. These are fixed system paths, never user-supplied globs.
    commands: [...systemPath, "/opt/homebrew/bin"].map((dir) => dir + "/*"),
    read: [
      ...common,
      "/System/Library",
      "/System/iOSSupport",
      "/private/etc/ssl",
      "/Library/Apple",
      "/Library/Developer",
      "/Applications/Xcode.app",
      "/private/var/select",
      "/opt/homebrew/etc/openssl@3",
      "/opt/homebrew/Cellar",
      "/opt/homebrew/opt",
      "/opt/homebrew/lib",
    ],
  };
}

export function filesystem(
  access: ReturnType<typeof workspaceAccess>,
  profile: string,
  control: string,
  helpers: string[],
): FilesystemConfig {
  const system = systemPaths();
  const runtime = [
    dist,
    join(dirname(dist), "package.json"),
    join(dirname(dist), "node_modules"),
    process.execPath,
  ];
  // A hoisted Pi install may live in the consumer's node_modules.
  const pi = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const modules = resolve(dirname(pi), "../../..");
  if (modules.endsWith("/node_modules")) {
    runtime.push(modules);
  } else if (pi === join(modules, "packages/coding-agent/dist/index.js")) {
    // npm links workspace packages outside node_modules. Grant only their
    // runtime files, never the entire checkout or a sibling project.
    runtime.push(join(modules, "node_modules"));
    // Pi's getThemesDir() prefers source assets when src/ exists.
    for (const name of ["dark.json", "light.json"]) {
      runtime.push(join(modules, "packages/coding-agent/src/modes/interactive/theme", name));
    }
    for (const name of ["agent", "ai", "coding-agent", "codemode", "mcp", "schema", "telemetry", "tui"]) {
      const pkg = join(modules, "packages", name);
      runtime.push(join(pkg, "dist"), join(pkg, "package.json"), join(pkg, "node_modules"));
    }
  } else {
    throw new Error("Expected an npm installation or workspace build of Pi");
  }
  const writable = [...access.write, profile];
  const literal = (paths: string[]) => [...new Set(paths)].map((path) => ({ path, literal: true as const }));
  // Seatbelt can additionally enforce the rule on names created after launch.
  const dynamic = process.platform === "darwin" ? ["/**/.[eE][nN][vV]", "/**/.[eE][nN][vV].*"] : [];
  return {
    denyRead: [...literal([...system.deny, ...access.hidden, "/tmp/claude"]), ...dynamic],
    allowRead: [
      ...system.commands,
      ...literal(
        [
          ...system.read,
          ...runtime,
          ...helpers,
          access.workspace,
          ...access.read,
          "/tmp",
          ...writable,
          control,
        ].filter((p) => existsSync(p)),
      ),
    ],
    allowWrite: literal(writable),
    denyWrite: [
      ...literal([
        ...access.protected,
        ...access.hidden,
        control,
        "/tmp/claude",
        ...runtime.filter((p) => existsSync(p) && writable.some((root) => contains(root, p))),
      ]),
      ...dynamic,
    ],
  };
}
