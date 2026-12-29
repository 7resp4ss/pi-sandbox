import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { workspacePreferences } from "../../dist/launcher/preferences.js";
import { readProfile } from "../../dist/launcher/model.js";
import { project } from "../support.mjs";

const policy = { modelHosts: { one: "one.invalid", two: "two.invalid" }, distribution: "custom" };
const read = path => JSON.parse(readFileSync(path, "utf8"));
const save = (path, data) => writeFileSync(path, JSON.stringify(data));

test("only changed model and display preferences survive in the same sandbox workspace", t => {
  const { root, agent, cwd } = project(t);
  const hostPath = join(agent, "settings.json");
  const temp = join(cwd, "settings.json");
  const local = join(root, "sandbox-preferences.json");
  const host = {
    defaultProvider: "one", defaultModel: "m", theme: "dark", enabledModels: ["one/*"],
    modelThinkingLevels: { "one/m": "medium" }, shellCommandPrefix: "private", defaultProjectTrust: "always",
  };
  save(hostPath, host);
  const { settings } = readProfile(agent, [], false);
  assert.deepEqual(settings.enabledModels, host.enabledModels);
  assert.deepEqual(settings.modelThinkingLevels, host.modelThinkingLevels);
  assert.equal(settings.shellCommandPrefix, undefined);
  save(temp, settings);
  const commit = workspacePreferences(cwd, root, policy);
  commit();
  assert.ok(!existsSync(local));
  save(temp, {
    ...settings, defaultProvider: "two", enabledModels: undefined, theme: "cc-light",
    defaultThinkingLevel: "high", modelThinkingLevels: { "two/m": "high" }, hideThinkingBlock: true,
    extensions: ["untrusted"], shellPath: "untrusted", apiKey: "untrusted",
  });
  commit();
  assert.deepEqual(read(local), {
    defaultProvider: "two", defaultModel: "m", theme: "cc-light", enabledModels: [],
    defaultThinkingLevel: "high", modelThinkingLevels: { "two/m": "high" }, hideThinkingBlock: true,
  });
  save(temp, { ...settings, subagents: { defaultModel: "one/m" } });
  workspacePreferences(cwd, root, policy);
  assert.deepEqual(read(temp), { ...read(local), subagents: { defaultModel: "one/m" } });
  assert.deepEqual(read(hostPath), host);
});

test("workspace preferences cannot install extensions, grant trust or revive a disabled provider", t => {
  const { root, cwd } = project(t);
  const temp = join(cwd, "settings.json");
  const original = { defaultProvider: "one", defaultModel: "m", theme: "dark" };
  save(temp, original);
  save(join(root, "sandbox-preferences.json"), {
    defaultProvider: "missing", defaultModel: "secret", defaultProjectTrust: "always", extensions: ["untrusted"],
    shellPath: "/tmp/untrusted", subagents: { worktreeSetupHook: "untrusted" }, httpProxy: "untrusted",
  });
  workspacePreferences(cwd, root, policy);
  assert.deepEqual(read(temp), original);
  const local = join(root, "sandbox-preferences.json");
  writeFileSync(local, "{");
  const commit = workspacePreferences(cwd, root, policy);
  save(temp, { ...original, theme: "light" });
  commit();
  assert.deepEqual(read(local), { theme: "light" });
});
