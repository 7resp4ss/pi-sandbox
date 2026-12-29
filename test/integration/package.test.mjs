import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { dist, entries } from "../../dist/entrypoints.js";
import { repo } from "../support.mjs";

test("the npm package declares a discoverable Pi extension and ships all runtime modules", () => {
  // The test suite shares dist. Skip prepack so it cannot rebuild during a run.
  const [archive] = JSON.parse(execFileSync("npm", ["pack", "--offline", "--dry-run", "--ignore-scripts", "--json"], {
    cwd: repo, encoding: "utf8",
  }));
  const modes = new Map(archive.files.map(({ path, mode }) => [path, mode]));
  const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  assert.ok(manifest.keywords.includes("pi-package"));
  const extension = relative(repo, entries.extension);
  assert.ok(manifest.pi.extensions.includes("./" + extension));
  assert.ok(modes.has(extension));
  for (const file of readdirSync(dist, { recursive: true })) {
    if (file.endsWith(".js")) assert.ok(modes.has(join("dist", file)), file);
  }
  for (const entry of [entries.cli, entries.pi]) {
    assert.ok(modes.get(relative(repo, entry)) & 0o111, entry);
  }
});
