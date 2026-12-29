import type { SandboxViolationStore } from "@anthropic-ai/sandbox-runtime";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// SRT observes all the restricted tool processes in the session, including
// parallel calls and native subagents. Never assign a change
// in these counters to an individual tool or use it to grant permissions.
export interface Activity {
  writes: number;
  network: number;
}

export interface Snapshot extends Activity {
  recent: string[];
}

// Compare a reported filename without copying log lines (or host paths)
// into the control file, the UI or a model message.
export function pathTag(path: string) {
  return createHash("sha256").update(path).digest("hex").slice(0, 24);
}

export function classify(line: string, control: string, platform = process.platform): string | undefined {
  // Proxy denials have no process-name prefix on either backend.
  if (line.startsWith("deny network-outbound ")) return "network";
  if (line.endsWith(control + "/unexpected-write")) return; // launcher self-check
  if (platform === "darwin") {
    // Pi probes the controlling terminal during interactive startup.
    return /^.+\(\d+\) deny\(\d+\) file-write-\S+ (\/(?!dev\/tty(?:s\d+)?$).+)$/.exec(line)?.[1];
  }
  // Linux observes write *intent*, including writes to hidden tmpfs paths.
  return /^deny \w+ (\/(?!dev\/|proc\/|sys\/).*)$/.exec(line)?.[1];
}

export function publishActivity(store: SandboxViolationStore, control: string) {
  const totals: Snapshot = { writes: 0, network: 0, recent: [] };
  const path = join(control, "activity.json");
  let timer: NodeJS.Timeout | undefined;
  let lastFlush = 0;
  function flush() {
    timer = undefined;
    lastFlush = Date.now();
    try {
      writeFileSync(path + ".new", JSON.stringify(totals), { mode: 0o600 });
      renameSync(path + ".new", path);
    } catch {
      // Monitoring is best effort. Containment is enforced independently.
    }
  }
  flush();
  let seen = store.getTotalCount();
  const stop = store.subscribe((items) => {
    const count = store.getTotalCount();
    if (seen === count) return;
    seen = count;
    const last = items.at(-1);
    const target = last && classify(last.line, control);
    if (!target) return;
    if (target === "network") totals.network++;
    else {
      totals.writes++;
      totals.recent.push(pathTag(target));
      if (totals.recent.length > 64) totals.recent.shift();
    }
    // Coalesce bursts of filesystem events from compilers and package managers.
    if (!timer) {
      if (Date.now() - lastFlush >= 5) flush();
      else timer = setTimeout(flush, 5).unref();
    }
  });
  return () => {
    stop();
    clearTimeout(timer);
  };
}

export function readActivity(control: string): Snapshot | undefined {
  try {
    return JSON.parse(readFileSync(join(control, "activity.json"), "utf8"));
  } catch {
    return undefined;
  }
}

export function summary(activity: Activity, platform = process.platform) {
  return [
    activity.writes &&
      (platform === "linux"
        ? "write attempts outside permitted paths (may be temporary)"
        : "file write denials") +
        " × " +
        activity.writes,
    activity.network && "network proxy denials × " + activity.network,
  ]
    .filter(Boolean)
    .join(", ");
}
