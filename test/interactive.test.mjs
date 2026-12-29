import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { project } from "./support.mjs";

const available = spawnSync("tmux", ["-V"]).status === 0;
const interactive = { skip: available ? false : "interactive regression requires tmux" };

function launch(t, flags = [], launcher = ["--workspace-write"], tui = "regular", configure) {
  const { root, agent, cwd } = project(t);
  const env = { HOME: root, PI_CODING_AGENT_DIR: agent, PATH: process.env.PATH, LANG: "en_US.UTF-8" };
  // Keep the socket reachable even if test cleanup removes the project first.
  const command = ["-L", "pi-sandbox-" + randomUUID(), "-f", "/dev/null"];
  const tmux = (...args) => execFileSync("tmux", [...command, ...args], { env, encoding: "utf8", timeout: 5000 });
  t.after(() => spawnSync("tmux", [...command, "kill-server"], { env }));

  for (const name of ["scenario.ts", "mode-probe.ts"])
    copyFileSync(join(import.meta.dirname, "fixtures", name), join(cwd, name));
  writeFileSync(join(cwd, "batch.json"), JSON.stringify([["get_context_remaining", {}]]));
  const config = {
    network: { model: false, allowedDomains: ["example.org"] },
    tools: { deny: ["edit"] },
    extensions: ["pi-token-budget", "pi-subagents"].map((name) => join(import.meta.dirname, "../node_modules", name)),
  };
  const model = configure ? configure(agent, config) : ["--provider", "scripted", "--model", "probe"];
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify(config));
  const start = () => tmux(
    "new-session", "-d", "-s", "test", "-x", "148", "-y", "50", "-c", cwd,
    process.execPath, join(import.meta.dirname, "../dist/cli.js"),
    ...launcher, "--", "--no-approve", "--tui-mode", tui, ...model,
    ...flags,
    "-e", "./scenario.ts", "-e", "./mode-probe.ts",
  );
  start();

  const sessions = join(agent, "sandbox-sessions");
  function reports() {
    if (!existsSync(sessions)) return [];
    const dir = readdirSync(sessions)[0];
    if (!dir) return [];
    const file = join(sessions, dir, "probe.log");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  }
  async function waitFor(text, count, location = "pane") {
    const deadline = Date.now() + 30000;
    let pane;
    do {
      pane = tmux("capture-pane", "-t", "test", "-p");
      assert.doesNotMatch(pane, /Failed to load theme|integration unavailable|already registered for session/);
      // Old confirmations and status messages can remain in the scrollback.
      const current = location === "pane" ? pane : pane.trimEnd().split("\n").at(-1);
      if (current.includes(text) && reports().length === count) return pane;
      await delay(100);
    } while (Date.now() < deadline);
    assert.fail("Timed out waiting for " + text + "\n" + pane);
  }

  async function quit() {
    tmux("send-keys", "-t", "test", "/quit", "Enter");
    const deadline = Date.now() + 10000;
    while (spawnSync("tmux", [...command, "has-session"], { env }).status === 0) {
      if (Date.now() > deadline) assert.fail("Pi did not exit after /quit");
      await delay(100);
    }
  }
  return { tmux, start, quit, sessions, root, cwd, reports, waitFor };
}

test("r and w switch directly without resetting the session, model, token budget or roles", interactive, async (t) => {
  const { tmux, quit, sessions, root, reports, waitFor } = launch(t, ["--exclude-tools", "bash"]);
  const enter = (text) => tmux("send-keys", "-t", "test", text, "Enter");
  await waitFor("sandbox · w", 1);
  enter("/sandbox r");
  await waitFor("sandbox · r", 1, "footer");
  enter("!!printf launched > ../never");
  await waitFor("Sandbox denied tool bash in read-only mode", 1);
  assert.equal(existsSync(join(root, "never")), false);
  enter("SHELL_BATCH_FIXTURE");
  await waitFor("Registered task agents", 1);
  enter("/sandbox w");
  await waitFor("sandbox · w", 1, "footer");
  const [first] = reports();
  assert.ok(first.budget);
  assert.ok(first.session.startsWith(sessions + "/"));
  assert.ok(first.tools.includes("subagent"));
  assert.ok(!first.tools.includes("bash"));
  assert.equal(first.model, "probe");
  assert.ok(first.deny.includes("edit"));
  assert.deepEqual(first.network, ["example.org"]);
  const history = readFileSync(first.session, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(history.filter((entry) => entry.message?.role === "user").length, 1);
  assert.equal(history[0].id, first.id);
  await quit();
});

test("Ctrl+S in the model picker persists a workspace default without changing host settings", interactive, async (t) => {
  const host = { defaultProvider: "local", defaultModel: "first" };
  const { tmux, start, quit, waitFor, reports, root } = launch(t, [], ["--read-only"], "regular", (agent, config) => {
    config.network.model = true;
    config.extensions = [];
    writeFileSync(join(agent, "settings.json"), JSON.stringify(host));
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: {
      api: "openai-responses", baseUrl: "https://local.invalid/v1", apiKey: "fake",
      models: [{ id: "first" }, { id: "second" }],
    } } }));
    return [];
  });
  await waitFor("sandbox · r", 1, "footer");
  assert.equal(reports()[0].model, "first");
  tmux("send-keys", "-t", "test", "/model", "Enter");
  await waitFor("to set as default", 1);
  tmux("send-keys", "-t", "test", "second");
  await waitFor("→   second [local]", 1);
  tmux("send-keys", "-t", "test", "C-s");
  await waitFor("Default model: local/second", 1);
  await quit();
  start();
  await waitFor("sandbox · r", 2, "footer");
  assert.equal(reports()[1].model, "second");
  await quit();
  assert.deepEqual(JSON.parse(readFileSync(join(root, "agent/settings.json"), "utf8")), host);
});

test("w, r and yolo switch in place and preserve explicit tool exclusions", interactive, async (t) => {
  const { tmux, root, cwd, reports, waitFor } = launch(t, ["--exclude-tools", "bash"]);
  const enter = (text) => tmux("send-keys", "-t", "test", text, "Enter");
  async function written(file) {
    const deadline = Date.now() + 10000;
    while (!existsSync(file)) {
      if (Date.now() > deadline) assert.fail("Missing marker " + file + "\n" + tmux("capture-pane", "-t", "test", "-p"));
      await delay(100);
    }
    assert.equal(readFileSync(file, "utf8"), "ok");
  }

  await waitFor("sandbox · w", 1, "footer");
  const first = reports()[0];
  for (const answer of [["w", "Enter"], ["Enter"], ["Escape"]]) {
    enter("/sandbox yolo");
    await waitFor("Type yolo and press Enter", 1);
    tmux("send-keys", "-t", "test", ...answer);
    await delay(250);
    await waitFor("sandbox · w", 1, "footer");
  }
  enter("/sandbox yolo");
  await waitFor("Type yolo and press Enter", 1);
  enter("yolo");
  await waitFor("sandbox · YOLO ⚠", 1, "footer");
  assert.equal(existsSync(first.session), false, "Mode switching should not force a session flush");
  enter("/sandbox");
  const host = await waitFor("Network  Host access", 1);
  assert.match(host, /sandbox · YOLO ⚠\n +Files +Host access\n +Shell +Host access · Agent tool off/);
  enter("!!printf ok > ../host-command");
  await written(join(root, "host-command"));
  enter("/sandbox w");
  await waitFor("sandbox · w", 1, "footer");
  enter("/sandbox");
  await waitFor("Shell    Sandboxed", 1);
  enter("!!printf bad > ../after-downgrade; printf ok > local-marker");
  await written(join(cwd, "local-marker"));
  assert.equal(existsSync(join(root, "after-downgrade")), false);
  assert.equal(reports().length, 1);
  enter("/sandbox r");
  await waitFor("sandbox · r", 1, "footer");
  enter("/sandbox yolo");
  await waitFor("Type yolo and press Enter", 1);
  enter("yolo");
  await waitFor("sandbox · YOLO ⚠", 1, "footer");
  enter("!printf ok > ../second-grant");
  await written(join(root, "second-grant"));
  enter("/sandbox w");
  await waitFor("sandbox · w", 1, "footer");
  enter("/sandbox yolo");
  await waitFor("Type yolo and press Enter", 1);
  enter("yolo");
  await waitFor("sandbox · YOLO ⚠", 1, "footer");
  enter("/sandbox r");
  await waitFor("sandbox · r", 1, "footer");
  enter("!!printf bad > ../after-read-only");
  await waitFor("Sandbox denied tool bash in read-only mode", 1);
  assert.equal(existsSync(join(root, "after-read-only")), false);
  const rows = reports();
  assert.equal(new Set(rows.map((row) => row.pid)).size, 1);
  assert.equal(new Set(rows.map((row) => row.session)).size, 1);
  assert.equal(rows.length, 1);
  enter("/quit");
});

test("temporary interactive sessions can switch all modes", interactive, async (t) => {
  const { tmux, sessions, waitFor } = launch(t, ["--no-session"]);
  const enter = (text) => tmux("send-keys", "-t", "test", text, "Enter");
  await waitFor("sandbox · w", 0, "footer");
  enter("/sandbox yolo");
  await waitFor("Type yolo and press Enter", 0);
  enter("yolo");
  await waitFor("sandbox · YOLO ⚠", 0, "footer");
  enter("/sandbox w");
  await waitFor("sandbox · w", 0, "footer");
  enter("/sandbox r");
  await waitFor("sandbox · r", 0, "footer");
  assert.equal(existsSync(sessions), false);
  enter("/quit");
});

test("new and resumed sessions isolate live permissions in the same Pi process", interactive, async (t) => {
  const { tmux, root, cwd, start, quit, reports, waitFor } = launch(t);
  const enter = (text) => tmux("send-keys", "-t", "test", text, "Enter");
  const footer = (mode, count) => waitFor("sandbox · " + mode, count, "footer");
  const save = async (name, count) => {
    writeFileSync(join(cwd, "batch.json"), JSON.stringify([["read", { path: "example" }]]));
    enter("SHELL_BATCH_FIXTURE " + name);
    await waitFor('"rows"', count);
    enter("/name " + name);
    await waitFor("Session name", count);
    return reports().at(-1).id;
  };
  const resume = async (name, id, mode, count) => {
    enter("/resume");
    await waitFor("Resume Session", count - 1);
    await waitFor(name, count - 1);
    enter(name);
    await waitFor("Resumed session", count);
    await footer(mode, count);
    assert.equal(reports().at(-1).id, id);
  };
  writeFileSync(join(cwd, "example"), "example");
  await footer("w", 1);
  const a = await save("SessionAlpha", 1);
  enter("/sandbox yolo");
  await waitFor("Type yolo and press Enter", 1);
  enter("yolo");
  await footer("YOLO", 1);
  enter("/new");
  await footer("w", 2);
  const b = await save("SessionBravo", 2);
  assert.notEqual(a, b);
  enter("/sandbox r");
  await footer("r", 2);
  await resume("SessionAlpha", a, "YOLO", 3);
  enter("!!printf ok > ../session-a && printf '%s%s' host -ok");
  await waitFor("host-ok", 3);
  assert.equal(readFileSync(join(root, "session-a"), "utf8"), "ok");
  await resume("SessionBravo", b, "r", 4);
  enter("!!printf bad > ../session-b");
  await waitFor("Sandbox denied tool bash in read-only mode", 4);
  assert.equal(existsSync(join(root, "session-b")), false);
  assert.equal(new Set(reports().map(({ pid }) => pid)).size, 1);
  await quit();
  start();
  await footer("w", 5);
  await resume("SessionAlpha", a, "w", 6);
  await quit();
});

test("a startup YOLO grant survives reload and a clone starts at the configured read-only default", interactive, async (t) => {
  const { tmux, root, waitFor, reports, quit } = launch(t, [], ["--yolo"], "regular", (_, config) => {
    config.mode = "read-only";
    return ["--provider", "scripted", "--model", "probe"];
  });
  const enter = (text) => tmux("send-keys", "-t", "test", text, "Enter");
  await waitFor("sandbox · YOLO", 1, "footer");
  enter("SHELL_BATCH_FIXTURE");
  await waitFor('"rows"', 1);
  enter("/reload");
  await waitFor("Reloaded keybindings", 2);
  await waitFor("sandbox · YOLO", 2, "footer");
  assert.equal(reports()[1].id, reports()[0].id);
  enter("/clone");
  await waitFor("Cloned to new session", 3);
  await waitFor("sandbox · r", 3, "footer");
  assert.notEqual(reports()[2].id, reports()[0].id);
  enter("!!printf bad > ../clone-write");
  await waitFor("Sandbox denied tool bash in read-only mode", 3);
  assert.equal(existsSync(join(root, "clone-write")), false);
  assert.equal(new Set(reports().map(({ pid }) => pid)).size, 1);
  await quit();
});

test("fullscreen mode switches apply the correct Bash permissions and approvals", interactive, async (t) => {
  const { tmux, root, cwd, reports, waitFor } = launch(t, [], ["--ask-tool", "bash"], "fullscreen");
  const enter = (text) => tmux("send-keys", "-t", "test", text, "Enter");
  writeFileSync(join(cwd, "batch.json"), JSON.stringify(["printf ok > ../agent-command"]));
  await waitFor("sandbox · w", 1, "footer");
  enter("/sandbox yolo");
  await waitFor("Type yolo and press Enter", 1);
  enter("yolo");
  await waitFor("sandbox · YOLO ⚠", 1, "footer");
  enter("SHELL_BATCH_FIXTURE");

  await waitFor('"exit":0', 1);
  assert.equal(readFileSync(join(root, "agent-command"), "utf8"), "ok");
  enter("/sandbox w");
  await waitFor("sandbox · w", 1, "footer");
  enter("!!printf bad > ../denied; printf '%s%s' local -ok");
  await waitFor("Run in sandbox?", 1);
  tmux("send-keys", "-t", "test", "Enter");
  await waitFor("local-ok", 1);
  assert.equal(existsSync(join(root, "denied")), false);
  assert.equal(reports().length, 1);
  enter("/quit");
});

test("80-column status stays compact and details scroll without cluttering chat", interactive, async (t) => {
  const { tmux, reports, waitFor } = launch(t, [], ["--deny-tool", "bash"]);
  tmux("resize-window", "-t", "test", "-x", "80", "-y", "24");
  const enter = (text) => tmux("send-keys", "-t", "test", text, "Enter");
  await waitFor("sandbox · w", 1);
  enter("/sandbox");
  const status = await waitFor("1 allowlist entry", 1);
  assert.match(status, /sandbox · workspace-write\n +Files +Writable · cwd \+ \/tmp\n +Shell +Disabled by policy\n +Network +1 allowlist entry/);
  assert.doesNotMatch(status, /Tool rules|Session activity|Hidden paths|allow →|sandbox-sessions/);
  enter("/sandbox details");
  const details = await waitFor("Sandbox details", 1);
  assert.match(details, /Esc close/);
  tmux("send-keys", "-t", "test", "PageDown", "PageDown", "PageDown");
  const bottom = await waitFor("Session activity", 1);
  assert.match(bottom, /Active · deny → bash · exec · tools.deny/);
  assert.match(bottom, /Active · deny → edit · read \+ write · tools.deny/);
  tmux("send-keys", "-t", "test", "Escape");
  await delay(150);
  enter("/sandbox yolo");
  await waitFor("Type yolo and press Enter", 1);
  enter("yolo");
  await waitFor("sandbox · YOLO", 1, "footer");
  assert.equal(reports().length, 1);
  assert.equal(reports()[0].launcherChannel, false);
  enter("/quit");
});

test("an 80x24 sandbox approval keeps the decision visible and requires review of the last page", interactive, async (t) => {
  const { tmux, cwd: root, waitFor } = launch(t, [], ["--ask-tool", "bash"]);
  tmux("resize-window", "-t", "test", "-x", "80", "-y", "24");
  const send = (...keys) => tmux("send-keys", "-t", "test", ...keys);
  await waitFor("sandbox · w", 1);
  const command = "!!printf '%s' '" + "example-with-a-long-filename.py ".repeat(46) + "' > reviewed";
  send(command, "Enter");
  const first = await waitFor("Space next", 1);
  assert.match(first, /Run in sandbox\?/);
  assert.match(first, /Esc reject/);
  assert.doesNotMatch(first, /Y allow once|reviewed/);
  send("y");
  await delay(150);
  assert.equal(existsSync(join(root, "reviewed")), false);
  send("Space");
  const last = await waitFor("Y allow once", 1);
  assert.match(last, /reviewed/);
  send("y");
  const deadline = Date.now() + 5000;
  while (!existsSync(join(root, "reviewed"))) {
    if (Date.now() > deadline) assert.fail("Sandboxed Bash did not run after approval");
    await delay(40);
  }
  assert.equal(readFileSync(join(root, "reviewed"), "utf8"), "example-with-a-long-filename.py ".repeat(46));
  send("!!printf 'short command' > rejected", "Enter");
  const short = await waitFor("Run in sandbox?", 1);
  assert.match(short, /printf 'short command'/);
  assert.doesNotMatch(short, /"command":/);
  send("Escape");
  await waitFor("did not receive approval", 1);
  assert.equal(existsSync(join(root, "rejected")), false);
  send("/quit", "Enter");
});

test("r, yolo and w affect the next nested call during an active turn without changing PID", interactive, async (t) => {
  const { tmux, root, cwd, reports, waitFor, quit } = launch(t, [], ["--workspace-write"], "regular", (_, config) => {
    config.tools.capabilities = { extra_nested: ["write"] };
    return ["--provider", "scripted", "--model", "probe"];
  });
  const enter = (text) => tmux("send-keys", "-t", "test", text, "Enter");
  const marker = async (name) => {
    const file = join(cwd, name);
    const deadline = Date.now() + 12000;
    while (!existsSync(file)) {
      if (Date.now() > deadline) assert.fail(name + "\n" + tmux("capture-pane", "-t", "test", "-p"));
      await delay(50);
    }
    return readFileSync(file, "utf8");
  };
  writeFileSync(join(cwd, "batch.json"), JSON.stringify([["switch_probe", {}]]));
  await waitFor("sandbox · w", 1, "footer");
  enter("SHELL_BATCH_FIXTURE");
  for (const mode of ["r", "yolo", "w"]) {
    assert.equal(Number(await marker("waiting-" + mode)), reports()[0].pid);
    enter("/sandbox " + mode);
    if (mode === "yolo") {
      await waitFor("Type yolo and press Enter", 1);
      enter("yolo");
    }
    await waitFor("sandbox · " + (mode === "yolo" ? "YOLO" : mode), 1, "footer");
    writeFileSync(join(cwd, "release-" + mode), "");
    const restricted = mode === "r";
    assert.deepEqual(JSON.parse(await marker("finished-" + mode)), [restricted, mode !== "yolo", restricted, restricted]);
    assert.equal(existsSync(join(cwd, "local-" + mode)), mode !== "r");
    assert.equal(existsSync(join(cwd, "shell-" + mode)), mode !== "r");
    assert.equal(existsSync(join(root, "outside-" + mode)), mode === "yolo");
  }
  await waitFor("SWITCHES_COMPLETE", 1);
  await quit();
});
