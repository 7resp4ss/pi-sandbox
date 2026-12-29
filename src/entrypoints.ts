import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Launchers, worker mounts and Pi's source checks must agree on the same
// installed files, even when Pi starts in an unrelated workspace.
export const dist = dirname(fileURLToPath(import.meta.url));
export const entries = {
  cli: join(dist, "cli.js"),
  extension: join(dist, "extension.js"),
  pi: join(dist, "pi/main.js"),
  guard: join(dist, "pi/guard.js"),
  childExtensions: join(dist, "pi/child-extensions.js"),
  worker: join(dist, "runtime/worker.js"),
};
