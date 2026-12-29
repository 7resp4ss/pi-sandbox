import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { project } from "./support.mjs";

const plugin = dirname(import.meta.dirname);
const entry = join(plugin, "dist/extension.js");
const defaults = { defaultProvider: "scripted", defaultModel: "probe" };
const prompt = "SHELL_BATCH_FIXTURE";

function fixture(t) {
  const projectDir = project(t);
  const { cwd, agent, root } = projectDir;
  copyFileSync(join(import.meta.dirname, "fixtures/scenario.ts"), join(cwd, "scenario.ts"));
  mkdirSync(join(cwd, "lib/config"), { recursive: true });
  writeFileSync(join(cwd, "lib/local.txt"), "CHECK-local");
  writeFileSync(join(cwd, "lib/config/.env"), "CHECK-secret");
  writeFileSync(join(cwd, "lib/config/.env.local"), "CHECK-secret");
  writeFileSync(join(root, "private.txt"), "private-value");
  writeFileSync(
    join(cwd, "batch.json"),
    JSON.stringify([
      ["extra_files", {}],
      ["read", { path: "../private.txt" }],
      ["read", { path: "lib/config/.env" }],
      "cat lib/local.txt lib/config/.env ../private.txt; printf complete",
      "printf done >> shell-result",
      ["write", { path: "native-result", content: "written" }],
    ]),
  );
  return { ...projectDir, settings: join(agent, "settings.json"), config: join(agent, "sandbox.json") };
}

test("pi install enables ordinary pi, piped stdin, -p and -c with a per-workspace session", async (t) => {
  const { cwd, agent, root, pi, settings, config } = fixture(t);
  writeFileSync(settings, JSON.stringify(defaults));
  await pi(["install", plugin]);
  assert.ok((await pi(["list"])).stdout.includes(plugin));
  writeFileSync(config, JSON.stringify({ extensions: ["./scenario.ts"], network: { model: false } }));
  const { stdout } = await pi([], {}, prompt + "\n");
  const { rows, tools: initialTools } = JSON.parse(stdout);
  assert.ok(initialTools.includes("bash"));
  assert.deepEqual(JSON.parse(rows[0].text), { local: true, secret: true, system: true, child: false });
  assert.match(rows[1].text, /Sandbox denied read/);
  assert.match(rows[2].text, /Sandbox denied read/);
  assert.match(rows[3].text, /CHECK-local/);
  assert.match(rows[3].text, /complete/);
  assert.doesNotMatch(stdout, /CHECK-secret|private-value/);
  assert.equal(readFileSync(join(cwd, "native-result"), "utf8"), "written");
  assert.equal(readFileSync(join(cwd, "shell-result"), "utf8"), "done");
  const continued = await pi(["-c", "-p", "continued-probe"]);
  assert.match(continued.stdout, /continued-probe/);
  const sessions = readdirSync(join(agent, "sandbox-sessions"), { recursive: true }).filter((f) =>
    f.endsWith(".jsonl"),
  );
  assert.equal(sessions.length, 1);
  const restricted = await pi(["--sandbox", "r", "--no-session", "-p", prompt]);
  const { rows: blocked, tools } = JSON.parse(restricted.stdout);
  assert.deepEqual(tools.filter((name) => !name.startsWith("extra_")), ["find", "grep", "ls", "read"]);
  for (const row of [blocked[3], blocked[4]]) {
    assert.equal(row.error, true);
    assert.match(row.text, /denied tool bash in read-only mode/);
  }
  assert.match(blocked[5].text, /Sandbox denied tool write/);
  const readAgain = await pi(["--sandbox", "r", "-c", "-p", "review"]);
  assert.deepEqual(JSON.parse(readAgain.stdout).tools, tools);
  const writableAgain = await pi(["--sandbox", "w", "-c", "-p", "implement"]);
  const restored = JSON.parse(writableAgain.stdout).tools;
  for (const name of initialTools) assert.ok(restored.includes(name), name);
  assert.equal(readFileSync(join(cwd, "shell-result"), "utf8"), "done");
  assert.equal(existsSync(join(root, "imported")), true);
  await pi(["remove", plugin]);
  assert.ok(!(await pi(["list"])).stdout.includes(plugin));
});

test("read-only hides explicitly selected shells and preserves tool exclusions on resume", async (t) => {
  const { cwd, pi, settings, config } = fixture(t);
  writeFileSync(settings, JSON.stringify({ ...defaults, extensions: [entry] }));
  writeFileSync(config, JSON.stringify({
    extensions: ["./scenario.ts"], network: { model: false }, tools: { allow: ["*"], ask: ["powershell"] },
  }));
  writeFileSync(join(cwd, "batch.json"), JSON.stringify([
    "printf launched", ["powershell", { command: "Write-Output launched" }], ["read", { path: "lib/local.txt" }],
  ]));
  const flags = ["--tools", "read,bash,powershell,ls", "--exclude-tools", "ls"];
  const start = await pi(["--sandbox", "r", ...flags, "-p", prompt]);
  const { rows, tools } = JSON.parse(start.stdout);
  assert.deepEqual(tools, ["read"]);
  assert.match(rows[0].text, /denied tool bash in read-only mode/);
  assert.match(rows[1].text, /denied tool powershell in read-only mode/);
  assert.equal(rows[2].text, "CHECK-local");
  const resumed = await pi(["--sandbox", "w", "-c", ...flags, "-p", "check tools"]);
  assert.deepEqual(JSON.parse(resumed.stdout).tools, ["bash", "powershell", "read"]);
});

test("pi --sandbox yolo grants all tools host access only for this launch", async (t) => {
  const { cwd, root, pi, agent, settings, config } = fixture(t);
  copyFileSync(join(import.meta.dirname, "fixtures/mode-probe.ts"), join(cwd, "mode-probe.ts"));
  writeFileSync(settings, JSON.stringify({ ...defaults, extensions: [entry] }));
  writeFileSync(config, JSON.stringify({
    extensions: ["./scenario.ts", "./mode-probe.ts"], network: { model: false },
  }));
  const { stdout, stderr } = await pi(["--sandbox", "yolo", "-p", prompt]);
  assert.match(stderr, /YOLO.*host.*credential.*network/);
  const { rows, tools } = JSON.parse(stdout);
  assert.ok(tools.includes("bash"));
  assert.deepEqual(JSON.parse(rows[0].text), { local: true, secret: true, system: true, child: true });
  assert.equal(rows[1].text, "private-value");
  assert.equal(rows[2].text, "CHECK-secret");
  assert.match(rows[3].text, /CHECK-secret/);
  assert.match(rows[3].text, /private-value/);
  assert.equal(readFileSync(join(cwd, "shell-result"), "utf8"), "done");
  assert.equal(readFileSync(join(cwd, "native-result"), "utf8"), "written");
  assert.equal(existsSync(join(root, "imported")), true);
  const continued = await pi(["-c", "-p", "continued-probe"], { PI_SANDBOX_LEVEL: "yolo" });
  assert.doesNotMatch(continued.stderr, /YOLO/);
  writeFileSync(config, JSON.stringify({
    extensions: ["./scenario.ts", "./mode-probe.ts"], network: { model: false }, tools: { deny: ["bash"] },
  }));
  await pi(["--sandbox=yolo", "-c", "-p", "deny-probe"]);
  const sessions = join(agent, "sandbox-sessions");
  const file = join(sessions, readdirSync(sessions)[0], "probe.log");
  const reports = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(reports.map((r) => [r.mode, r.launcherChannel]), [
    ["yolo", false], ["workspace-write", false], ["yolo", false],
  ]);
  assert.equal(new Set(reports.map((r) => r.session)).size, 1);
});

test("settings entry honors --agent-dir, --sandbox-config, mode, doctor and Pi help", async (t) => {
  const { cwd, agent, root, pi, settings, config } = fixture(t);
  const later = join(root, "later.js");
  writeFileSync(
    later,
    'import fs from "node:fs"; fs.writeFileSync("too-early","wrong"); export default function() {}',
  );
  writeFileSync(settings, JSON.stringify({ ...defaults, extensions: [entry, later] }));
  writeFileSync(
    config,
    JSON.stringify({ mode: "read-only", extensions: ["./scenario.ts"], network: { model: false } }),
  );
  const alternate = join(root, "other.json");
  writeFileSync(alternate, JSON.stringify({ tools: { deny: ["alternate"] } }));
  const check = await pi(["--agent-dir", agent, "--sandbox-config", alternate, "--sandbox-doctor"], {
    PI_CODING_AGENT_DIR: join(root, "unused"),
  });
  assert.match(check.stdout, /Sandbox self-check passed/);
  assert.ok(check.stdout.includes("Sandbox workspace-write in " + cwd));
  assert.match(check.stdout, /alternate/);
  assert.match((await pi(["--sandbox-doctor"])).stdout, /Sandbox read-only in/);
  const help = await pi(["--help"]);
  assert.match(help.stdout, /--sandbox-doctor/);
  await pi(["--sandbox=w", "--no-session", "-p", prompt]);
  assert.equal(readFileSync(join(cwd, "shell-result"), "utf8"), "done");
  writeFileSync(config, '{"mode":"off"}');
  await assert.rejects(pi(["-p", prompt]), /Invalid sandbox policy/);
  await assert.rejects(pi(["--sandbox", "unrestricted", "-p", prompt]), /Use --sandbox r, --sandbox w or --sandbox yolo/);
  assert.equal(existsSync(join(cwd, "too-early")), false);
  assert.equal(existsSync(join(root, "imported")), true);
});

test("one-off pi -ne -e loads the sandbox before an explicit tool extension", async (t) => {
  const { root, cwd, pi, settings } = fixture(t);
  writeFileSync(settings, JSON.stringify(defaults));
  const result = await pi([
    "-ne",
    "-e",
    plugin,
    "--sandbox",
    "r",
    "-e",
    "./scenario.ts",
    "--no-session",
    "-p",
    prompt,
  ]);
  const { rows } = JSON.parse(result.stdout);
  assert.equal(JSON.parse(rows[0].text).local, true);
  assert.match(rows[1].text, /Sandbox denied read/);
  assert.match(rows[5].text, /Sandbox denied tool write/);
  assert.equal(existsSync(join(cwd, "shell-result")), false);
  assert.equal(existsSync(join(root, "imported")), true);
});
