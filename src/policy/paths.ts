import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Policy } from "./config.ts";

export function contains(base: string, path: string) {
  const rel = relative(base, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export function dataPath(path: string) {
  return process.platform === "darwin" && contains("/tmp", path)
    ? join("/private/tmp", relative("/tmp", path))
    : path;
}

export function environmentFile(name: string) {
  return /^\.env(?:\.|$)/i.test(name);
}

export function metadata(name: string) {
  return /^(?:\.git|\.pi)$/i.test(name);
}

export const fileTools = new Set(["read", "ls", "find", "grep", "write", "edit"]);

// Use the same file URL, tilde and Unicode spelling rules as the pinned Pi.
// Its CLI's path resolver is internal. A missing resolver must block the call.
interface PiPaths {
  resolveToCwd(input: string, cwd: string): string;
  resolveReadPath(input: string, cwd: string): string;
}

let paths: Promise<PiPaths> | undefined;
function loadPaths(): Promise<PiPaths> {
  const pi = import.meta.resolve("@earendil-works/pi-coding-agent");
  return import(new URL("./core/tools/path-utils.js", pi).href);
}

// write can create missing parents. Resolve the nearest existing ancestor.
// A dangling symlink exists according to lstat and must fail realpath.
function destination(path: string) {
  path = dataPath(path);
  let prefix = path;
  while (!lstatSync(prefix, { throwIfNoEntry: false })) {
    const parent = dirname(prefix);
    if (prefix === parent) throw new Error("Cannot resolve path");
    prefix = parent;
  }
  return join(realpathSync.native(prefix), relative(prefix, path));
}

function restriction(policy: Policy, path: string, writing: boolean) {
  if (writing && policy.mode === "read-only") return "read-only mode";
  path = dataPath(path);
  const writable = policy.mode === "read-only" ? [] : policy.write;
  const roots = writing ? writable : [policy.workspace, ...policy.read, ...writable];
  if (!roots.some((root) => contains(root, path)))
    return writing ? "outside writable paths" : "outside readable paths";
  const parts = path.split(sep);
  if (parts.some(environmentFile)) return "private environment file";
  if (policy.hidden.some((root) => contains(root, path))) return "hidden by policy";
  if (writing && parts.some(metadata)) return "protected project metadata";
  if (writing && policy.protected.some((root) => contains(root, path))) return "write-protected path";
}

export async function fileRule(policy: Policy, name: string, input: Record<string, unknown>, cwd: string) {
  if (policy.mode === "yolo") return;
  const writing = name === "write" || name === "edit";
  const path = input.path ?? (["ls", "find", "grep"].includes(name) ? "." : undefined);
  if (typeof path !== "string") return "Sandbox requires a file path for " + name;
  const denial = "Sandbox denied " + name + " · ";
  try {
    const pi = await (paths ??= loadPaths());
    const requested = pi.resolveToCwd(path || ".", cwd);
    const reason = restriction(policy, requested, writing);
    if (reason) return denial + reason;
    const target = name === "write" ? requested : pi.resolveReadPath(path || ".", cwd);
    // Never reveal a hidden symlink destination or its classification.
    if (restriction(policy, target, writing) || restriction(policy, destination(target), writing))
      return denial + "restricted target";
  } catch {
    return denial + "cannot verify path";
  }
}
