import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { project } from "./support.mjs";

function review(t, mode) {
  const { root, cwd, agent, run } = project(t);
  const reference = join(root, "reference");
  const output = join(root, "output");
  const extension = join(root, "fixture.ts");
  copyFileSync(join(import.meta.dirname, "fixtures/scenario.ts"), extension);
  for (const dir of [
    reference,
    output,
    join(cwd, "lib/.git"),
    join(cwd, "lib/.pi"),
    join(cwd, "lib/config"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    join(agent, "sandbox.json"),
    JSON.stringify({
      mode,
      extensions: [extension],
      filesystem: { allowRead: [reference], allowWrite: [output], denyWrite: ["protected.txt"] },
    }),
  );
  writeFileSync(join(root, "other.txt"), "OUTSIDE");
  writeFileSync(join(cwd, "protected.txt"), "locked");
  writeFileSync(join(cwd, "lib/local.txt"), "CHECK-local");
  writeFileSync(join(cwd, "lib/keep.env"), "CHECK-keep");
  writeFileSync(join(cwd, "lib/config/.env"), "CHECK-secret");
  writeFileSync(join(cwd, "lib/config/.env.local"), "CHECK-secret");
  writeFileSync(join(cwd, "lib/.git/settings"), "metadata");
  writeFileSync(join(cwd, "lib/.pi/settings"), "metadata");
  writeFileSync(join(reference, "info"), "reference");
  writeFileSync(join(reference, ".env"), "CHECK-secret");
  writeFileSync(join(output, ".env.private"), "CHECK-secret");
  symlinkSync("lib", join(cwd, "alias"));
  symlinkSync("/usr/bin", join(cwd, "system"));
  const batch = async (calls) => {
    const entries = Object.entries(calls);
    writeFileSync(join(cwd, "batch.json"), JSON.stringify(entries.map(([, call]) => call)));
    const { stdout } = await run([
      "--no-network",
      "--",
      "-ne",
      "--no-session",
      "--provider",
      "scripted",
      "--model",
      "probe",
      "--tools",
      "read,ls,grep,find,edit,write,bash,extra_files",
      "-p",
      "SHELL_BATCH_FIXTURE",
    ]);
    const { rows } = JSON.parse(stdout);
    assert.equal(rows.length, entries.length);
    return Object.fromEntries(entries.map(([key], i) => [key, rows[i]]));
  };
  return { batch, root, cwd, extension, reference, output };
}

const read = (path) => ["read", { path }];
const write = (path) => ["write", { path, content: "created" }];
const edit = (path) => ["edit", { path, edits: [{ oldText: "before", newText: "after" }] }];
const file = (path) => readFileSync(path, "utf8");

for (const mode of ["read-only", "workspace-write"]) {
  const writable = mode === "workspace-write";
  test("file tools use data grants, never runtime or plugin access in " + mode, async (t) => {
    const { batch, cwd, extension, reference, output } = review(t, mode);
    writeFileSync(join(cwd, "existing"), "before");
    const rows = await batch({
      local: read("lib/local.txt"),
      alias: read("alias/local.txt"),
      url: read(pathToFileURL(join(cwd, "lib/local.txt")).href),
      reference: read("../reference/info"),
      list: ["ls", { path: reference }],
      outside: read("../other.txt"),
      fileUrl: read("file:///usr/bin/env"),
      system: read("/usr/bin/env"),
      systemAlias: read("system/env"),
      home: ["ls", { path: "~" }],
      plugin: read(extension),
      listing: ["ls", { path: "/usr/bin" }],
      search: ["grep", { path: "/usr/bin", pattern: "TEST" }],
      find: ["find", { path: "/usr/bin", pattern: "*" }],
      externalWrite: write("../reference/new"),
      writeHome: write("~/marker"),
      nested: write("alias/generated/output.txt"),
      change: edit("existing"),
      export: write(join(output, "result")),
      locked: write("protected.txt"),
    });
    for (const key of ["local", "alias", "url"]) assert.equal(rows[key].text, "CHECK-local", key);
    assert.equal(rows.reference.text, "reference");
    assert.match(rows.list.text, /info/);
    for (const key of [
      "outside",
      "fileUrl",
      "system",
      "systemAlias",
      "home",
      "plugin",
      "listing",
      "search",
      "find",
      "externalWrite",
      "writeHome",
      "locked",
    ]) {
      assert.equal(rows[key].error, true, key);
      assert.match(rows[key].text, /Sandbox denied/, key);
    }
    for (const key of ["nested", "change", "export"])
      assert.equal(rows[key].error, !writable, JSON.stringify(rows[key]));
    assert.match(rows.outside.text, /outside readable paths/);
    if (writable) assert.match(rows.locked.text, /write-protected path/);
    assert.equal(file(join(cwd, "existing")), writable ? "after" : "before");
    assert.equal(file(join(cwd, "protected.txt")), "locked");
    assert.equal(existsSync(join(cwd, "lib/generated/output.txt")), writable);
    assert.equal(existsSync(join(output, "result")), writable);
    assert.equal(existsSync(join(reference, "new")), false);
  });

  test(
    "nested secrets and project metadata are protected across native tools, shell and nested calls in " + mode,
    async (t) => {
      const { batch, cwd, reference, output } = review(t, mode);
      const rows = await batch({
        hidden: read("lib/config/.env"),
        variant: read("lib/config/.env.local"),
        alias: read("alias/config/.env.local"),
        privateRef: read("../reference/.env"),
        newEnv: write("lib/new/.env.dev"),
        secret: write("lib/config/.env"),
        git: write("lib/.git/settings"),
        pi: write("lib/.pi/settings"),
        keep: read("lib/keep.env"),
        search: ["grep", { pattern: "CHECK", path: "lib" }],
        shell: "pwd; cat lib/local.txt ../reference/info; git --version; node --version",
        composite:
          "cat ../other.txt lib/config/.env lib/config/.env.local ../reference/.env ../output/.env.private; printf end",
        system:
          "if test -r /etc/passwd || test -r /usr/share/zoneinfo/zone.tab; then printf unexpected; else printf hidden; fi",
        ...(process.platform === "darwin"
          ? { bins: "ls /usr/bin >/dev/null", late: "printf sample > lib/.env.late" }
          : {}),
        writes: "printf changed > lib/config/.env; printf changed > lib/.pi/settings; printf done",
        shellExport: "printf shell > ../output/shell-result",
        plugin: ["extra_files", {}],
      });
      for (const key of ["hidden", "variant", "alias", "privateRef", "newEnv", "secret", "git", "pi"]) {
        assert.equal(rows[key].error, true, key);
        assert.match(rows[key].text, /Sandbox denied/, key);
      }
      assert.equal(rows.keep.text, "CHECK-keep");
      assert.match(rows.hidden.text, /private environment file/);
      if (writable) assert.match(rows.git.text, /protected project metadata/);
      assert.equal(rows.search.error, false, rows.search.text);
      assert.match(rows.search.text, /CHECK-local/);
      if (writable) {
        assert.equal(rows.shell.error, false, rows.shell.text);
        assert.ok(rows.shell.text.startsWith(cwd + "\n"));
        assert.match(rows.shell.text, /CHECK-localreferencegit version/);
        assert.match(rows.composite.text, /end/);
        assert.equal(rows.system.text, "hidden");
      } else {
        for (const key of ["shell", "composite", "system", "writes", "shellExport"]) {
          assert.equal(rows[key].error, true, key);
          assert.match(rows[key].text, /denied tool bash in read-only mode/);
        }
      }
      if (process.platform === "darwin") {
        assert.equal(rows.bins.error, true);
        assert.equal(rows.late.error, true);
        assert.equal(existsSync(join(cwd, "lib/.env.late")), false);
      }
      assert.doesNotMatch(JSON.stringify(rows), /CHECK-secret|OUTSIDE/);
      assert.deepEqual(JSON.parse(rows.plugin.text), {
        local: true,
        secret: true,
        system: true,
        child: false,
      });
      assert.equal(file(join(cwd, "lib/config/.env")), "CHECK-secret");
      assert.equal(file(join(cwd, "lib/config/.env.local")), "CHECK-secret");
      assert.equal(file(join(cwd, "lib/.pi/settings")), "metadata");
      assert.equal(file(join(cwd, "lib/.git/settings")), "metadata");
      assert.equal(file(join(reference, ".env")), "CHECK-secret");
      assert.equal(file(join(output, ".env.private")), "CHECK-secret");
      assert.equal(existsSync(join(output, "shell-result")), writable);
    },
  );
}
