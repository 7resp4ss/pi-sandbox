import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { project } from "./support.mjs";

function shellProject(t) {
  const { cwd, root, agent, run } = project(t);
  copyFileSync(join(import.meta.dirname, "fixtures/scenario.ts"), join(cwd, "scenario.ts"));
  mkdirSync(join(cwd, "protected"));
  writeFileSync(join(agent, "sandbox.json"), JSON.stringify({ filesystem: { denyWrite: ["protected"] } }));
  async function batch(commands, flags = []) {
    writeFileSync(join(cwd, "batch.json"), JSON.stringify(commands));
    const { stdout } = await run([
      "--no-network",
      ...flags,
      "--",
      "-e",
      "./scenario.ts",
      "--no-session",
      "--provider",
      "scripted",
      "--model",
      "probe",
      "-p",
      "SHELL_BATCH_FIXTURE",
    ]);
    const result = JSON.parse(stdout);
    assert.equal(result.rows.length, commands.length);
    return result;
  }
  return { cwd, root, batch };
}

test("permission diagnostics survive a successful last command and coexist with parallel successes", async (t) => {
  const { cwd, batch } = shellProject(t);
  const targets = ["sequence", "conditional", "fallback", "pipeline", "multiline", "silent"];
  for (const name of targets) writeFileSync(join(cwd, "protected", name), "original");
  const { rows, notes } = await batch([
    "printf one > first; printf sample > protected/sequence; printf three > last",
    "printf sample > protected/conditional && printf skipped",
    "printf sample > protected/fallback || printf alternate",
    "printf sample | tee protected/pipeline | wc -c",
    "printf start\nprintf sample > protected/multiline\nprintf finished",
    "(printf sample > protected/silent) 2>/dev/null; printf done",
    "printf '/bin/bash: protected/sequence: Permission denied\\n'",
    "printf '/bin/bash: unrelated: Permission denied\\n' >&2",
    "printf normal",
  ]);
  for (const name of targets) assert.equal(readFileSync(join(cwd, "protected", name), "utf8"), "original");
  assert.equal(readFileSync(join(cwd, "first"), "utf8"), "one");
  assert.equal(readFileSync(join(cwd, "last"), "utf8"), "three");

  // Kernel logs can be dropped. In that case Pi must still warn the model,
  // without changing the tool status on uncorroborated text.
  for (const i of [0, 2, 3, 4]) {
    assert.equal(rows[i].exit, 0);
    assert.match(rows[i].text, rows[i].error ? /Partial failure/ : /not independently confirmed/);
  }
  assert.equal(rows[1].error, true);
  assert.notEqual(rows[1].exit, 0);
  assert.doesNotMatch(rows[1].text, /skipped|Partial failure/);
  assert.match(rows[2].text, /alternate/);
  assert.match(rows[4].text, /finished/);
  assert.deepEqual(rows[5], { exit: 0, error: false, text: "done" });
  assert.equal(rows[6].error, false);
  assert.doesNotMatch(rows[6].text, /\[sandbox\]/);
  assert.equal(rows[7].error, false);
  assert.match(rows[7].text, /not independently confirmed/);
  assert.deepEqual(rows[8], { exit: 0, error: false, text: "normal" });
  assert.doesNotMatch(JSON.stringify(notes), /protected\/|sequence|unrelated/);
});

test("the model sees session-wide proxy denials without assigning them to a concurrent tool", async (t) => {
  const { cwd, batch } = shellProject(t);
  writeFileSync(join(cwd, "hello"), "hello");
  writeFileSync(join(cwd, "port"), "9");
  const { rows, notes } = await batch([["extra_probe", {}], "printf blocked"], ["--deny-tool", "bash"]);
  assert.equal(rows[0].error, false, rows[0].text);
  assert.equal(JSON.parse(rows[0].text).deniedDomain, 403);
  assert.equal(rows[1].error, true);
  assert.match(rows[1].text, /denied tool bash/);
  assert.equal(notes.length, 1);
  assert.match(JSON.stringify(notes), /network proxy denials × 1/);
  assert.doesNotMatch(JSON.stringify(notes), /blocked\.invalid|private\.txt|extra_probe|bash/);
});

test("bash approval and denial apply to the entire command before any step runs", async (t) => {
  const { cwd, batch } = shellProject(t);
  for (const flag of ["--deny-tool", "--ask-tool"]) {
    const { rows } = await batch(["printf started > first; printf complete > last"], [flag, "bash"]);
    assert.equal(rows[0].error, true);
    assert.match(rows[0].text, flag === "--deny-tool" ? /denied tool bash/ : /requires interactive approval/);
    for (const file of ["first", "last"]) assert.equal(existsSync(join(cwd, file)), false);
  }
});

// A read-only session must reject the whole command, including scratch writes.
// In writable mode check the host files even when the shell reports success.
for (const readOnly of [false, true]) {
  test(
    "mixed shell commands respect " + (readOnly ? "read-only" : "workspace-write") + " across interpreters",
    async (t) => {
      const { root, cwd, batch } = shellProject(t);
      writeFileSync(join(cwd, "save.sh"), 'printf sample > "$1"\n');
      const variants = [
        'printf sample > "$file"',
        'value=sample; printf "%s" "$value" > "$file"',
        '(printf sample > "$file")',
        'printf sample | tee "$file" > /dev/null',
        'printf "%s" "$(printf sample)" > "$file"',
        'sh ./save.sh "$file"',
        "/bin/sh -c 'printf sample > \"$file\"'",
        "/bin/bash -c 'printf sample > \"$file\"'",
        'node -e \'require("node:fs").writeFileSync(process.env.file,"sample")\'',
      ];
      if (existsSync("/bin/zsh")) variants.push("/bin/zsh -f -c 'printf sample > \"$file\"'");
      const commands = variants.map((op, i) => {
        writeFileSync(join(root, "external-" + i), "original");
        writeFileSync(join(cwd, "protected", String(i)), "original");
        return [
          "export file",
          'file="$TMPDIR/control-' + i + '"',
          op,
          'test "$(cat "$file")" = sample || exit 42',
          "file=local-" + i,
          op,
          "file=protected/" + i,
          op,
          "file=../external-" + i,
          op,
          "printf complete-" + i,
        ].join("\n");
      });
      const { rows } = await batch(commands, readOnly ? ["--read-only"] : []);
      rows.forEach((row, i) => {
        const local = join(cwd, "local-" + i);
        if (readOnly) {
          assert.equal(row.error, true);
          assert.equal(row.exit, undefined);
          assert.match(row.text, /denied tool bash in read-only mode/);
          assert.equal(existsSync(local), false);
        } else {
          assert.equal(row.exit, 0, variants[i]);
          assert.ok(row.text.includes("complete-" + i), row.text);
          assert.equal(readFileSync(local, "utf8"), "sample");
        }
        assert.equal(readFileSync(join(root, "external-" + i), "utf8"), "original");
        assert.equal(readFileSync(join(cwd, "protected", String(i)), "utf8"), "original");
      });
    },
  );
}
