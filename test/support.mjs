import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

export const repo = dirname(import.meta.dirname);
export const fixtures = join(import.meta.dirname, "fixtures");
export const cli = join(repo, "dist/cli.js");

export function project(t) {
  // Sibling paths in these tests must be outside both grants, including on Linux.
  const tmp = realpathSync(tmpdir());
  const shared = realpathSync("/tmp");
  const base = tmp === shared || tmp.startsWith(shared + "/") ? homedir() : tmp;
  const root = realpathSync(mkdtempSync(join(base, "pi-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "my project [test]");
  const agent = join(root, "agent");
  mkdirSync(cwd);
  mkdirSync(agent);
  const runner =
    (script) =>
    (args, env = {}, input) => {
      const result = promisify(execFile)(
        process.execPath,
        [script, ...args],
        {
          cwd,
          timeout: 30000,
          env: {
            HOME: root,
            PATH: process.env.PATH,
            PI_CODING_AGENT_DIR: agent,
            PI_OFFLINE: "1",
            HOST_TEST_SECRET: "not-forwarded",
            LANG: "C",
            ...env,
          },
        },
      );
      result.child.stdin.end(input);
      return result;
    };
  return {
    root, cwd, agent,
    run: runner(cli),
    pi: runner(join(repo, "node_modules/.bin/pi")),
    profile: runner(join(fixtures, "profile.mjs")),
  };
}

export async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server.address().port;
}
