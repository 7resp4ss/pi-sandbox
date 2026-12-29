import { SandboxViolationStore } from "@anthropic-ai/sandbox-runtime";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { classify, pathTag, publishActivity, readActivity, summary } from "../../dist/runtime/activity.js";
import { install } from "../../dist/extension.js";
import { parseConfig } from "../../dist/policy/config.js";
import { corroborated, observeShell } from "../../dist/runtime/shell.js";
import { project } from "../support.mjs";

test("only report write events and proxy denials with platform-specific wording", () => {
  const read = (line) => classify(line, "/control", "darwin");
  assert.equal(read("deny network-outbound example.invalid:443"), "network");
  assert.equal(read("bash(123) deny(1) file-write-data /project/a b"), "/project/a b");
  assert.equal(read("node(123) deny(1) file-read-data /ignored"), undefined);
  assert.equal(read("node(123) deny(1) file-write-data /dev/ttys007"), undefined);
  assert.equal(read("node(123) deny(1) file-write-create /control/unexpected-write"), undefined);
  assert.equal(classify("deny openat /project/a b", "/control", "linux"), "/project/a b");
  assert.equal(classify("deny openat /dev/null", "/control", "linux"), undefined);
  const counts = { writes: 1, network: 0 };
  assert.match(summary(counts, "darwin"), /denials/);
  assert.match(summary(counts, "linux"), /attempts/);
  assert.equal(summary({ writes: 0, network: 0 }), "");
});

test("activity updates stay out of chat and reach the agent only when counters change", () => {
  let snapshot = { network: 0, writes: 0, recent: [] };
  const handlers = {};
  const pi = { on: (name, fn) => { handlers[name] = fn; }, registerCommand() {} };
  install(pi, parseConfig({}), () => snapshot);
  handlers.session_start({}, { ui: { setStatus() {} } });
  const event = { outcome: "completed", toolResults: [{}], entries: [{ type: "test" }] };
  assert.equal(handlers.turn_end(event), undefined);
  snapshot = { ...snapshot, network: 1 };
  const { entries } = handlers.turn_end(event);
  assert.equal(entries[0], event.entries[0]);
  assert.equal(entries[1].display, false);
  assert.match(entries[1].content, /network proxy denials × 1/);
  assert.equal(handlers.turn_end(event), undefined);
});

test("session counters keep a bounded window without exposing paths, commands or destinations", async (t) => {
  const { agent } = project(t);
  const store = new SandboxViolationStore();
  const report = (line) => store.addViolation({ line, command: "private command", timestamp: new Date() });
  report("deny network-outbound earlier.invalid:443");
  assert.equal(readActivity(agent), undefined);
  const stop = publishActivity(store, agent);
  t.after(stop);
  const prefix = process.platform === "darwin" ? "bash(123) deny(1) file-write-data " : "deny openat ";
  for (let i = 0; i < 120; i++) report(prefix + "/private/" + i);
  report("deny network-outbound blocked.invalid:443");
  store.clear();
  await delay(15);
  const snapshot = readActivity(agent);
  assert.equal(snapshot.writes, 120);
  assert.equal(snapshot.network, 1);
  assert.deepEqual(
    snapshot.recent,
    Array.from({ length: 64 }, (_, i) => pathTag("/private/" + (i + 56))),
  );
  assert.doesNotMatch(readFileSync(join(agent, "activity.json"), "utf8"), /private|command|invalid/);
  stop();
  report(prefix + "/other");
  await delay(10);
  assert.deepEqual(readActivity(agent), snapshot);
});

test("a match requires a recent event at the reported path within this call", () => {
  const snapshot = { writes: 80, network: 3, recent: ["old", "other", "target"] };
  assert.equal(corroborated(79, "target", snapshot), true);
  assert.equal(corroborated(79, "other", snapshot), false);
  assert.equal(corroborated(78, "old", snapshot), false);
  assert.equal(corroborated(80, "target", snapshot), false);
  assert.equal(corroborated(0, "evicted", snapshot), false);
  assert.equal(corroborated(undefined, "target", snapshot), false);
  assert.equal(corroborated(0, "target", undefined), false);
});

// Real stderr, controlled snapshots. OS logs may arrive late or be dropped,
// so the integration tests alone cannot reliably exercise both decisions.
const run = promisify(execFile);
const command = "printf '/bin/bash: a b: Permission denied\\n' >&2; printf finished";
const target = pathTag(join(process.cwd(), "a b"));
const snapshot = { writes: 1, recent: [target], network: 0 };
const empty = { writes: 0, recent: [], network: 0 };
function result(toolCallId) {
  return {
    toolCallId,
    input: { command },
    content: [{ type: "text", text: "finished" }],
    structuredContent: { output: "original", exit_code: 0, truncated: false },
    isError: false,
  };
}

test("only corroborated stderr can change a successful tool status, never the structured output", async (t) => {
  let current = empty;
  const shell = observeShell(() => current);
  t.after(() => shell.clear());
  for (const [before, after, confirmed] of [
    [empty, snapshot, true],
    [snapshot, snapshot, false],
    [empty, { ...snapshot, recent: ["another"] }, false],
    [empty, undefined, false],
  ]) {
    const event = result("id");
    current = before;
    shell.start("id", command, process.cwd());
    await run("/bin/bash", ["-c", command]);
    current = after;
    const change = await shell.result(event);
    assert.equal(change.isError, confirmed);
    assert.match(change.content[0].text, confirmed ? /Partial failure/ : /not independently confirmed/);
    assert.equal(event.content[0].text, "finished");
    assert.strictEqual(change.structuredContent, event.structuredContent);
    assert.equal(change.structuredContent.exit_code, 0);
    assert.equal(change.structuredContent.output, "original");
    assert.equal(await shell.result(event), undefined);
  }
});

test("identical concurrent command lines cannot claim each other's stderr", async (t) => {
  let current = empty;
  const shell = observeShell(() => current);
  t.after(() => shell.clear());
  const ids = ["first", "second"];
  for (const id of ids) shell.start(id, command, process.cwd());
  await Promise.all(ids.map(() => run("/bin/bash", ["-c", command])));
  current = snapshot;
  for (const id of ids) assert.equal(await shell.result(result(id)), undefined);
});
