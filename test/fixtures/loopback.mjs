// Only the test's local CONNECT server can resolve the upstream. Any direct
// lookup in the launcher fails before leaving this machine.
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";

const lookup = dns.lookup;
dns.lookup = (host, ...args) => {
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) throw new Error("Unexpected DNS request " + host);
  return lookup(host, ...args);
};
syncBuiltinESMExports();
