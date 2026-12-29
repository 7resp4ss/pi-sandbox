# pi-sandbox

**pi-sandbox** lets you change tool permissions while [Pi](https://github.com/earendil-works/pi) is working. Start with a read-only review, switch to workspace access for edits and tests, then grant host access if needed. Pi keeps the same session and model throughout.

## Modes

Switch modes in Pi’s main terminal. The main agent and native Pi subagents share the current mode.

| Command | Built-in file tools | Shell | MCP and extension tools |
| --- | --- | --- | --- |
| `/sandbox r` | Read the project and `/tmp` | Disabled | Read-only tools and guarded subagents |
| `/sandbox w` (default) | Read and write the project and `/tmp` | Sandboxed | Apply capabilities and tool rules |
| `/sandbox yolo` | Host user access | Host user access | Bypass tool rules |

The footer shows the active mode. Use `/sandbox` for a summary or `/sandbox details` to see paths, providers and why each active tool is allowed, requires approval or is blocked.

**Changes apply to the next tool call.** Running commands and background processes keep the permissions they started with. The shell setting also covers `!`, `!!` and RPC Bash.

**To enter YOLO**, type `yolo` when prompted. Every tool enabled for the current role can use your account’s file and network permissions, including access to credentials. Switch back with `/sandbox w` or `/sandbox r`.

**Pi remembers each session’s mode until you exit.** Use `/resume` to restore it. New sessions and forks use the `r` or `w` mode you started Pi with. If you start with `--sandbox yolo`, new sessions and forks use your configured default.

> **What the sandbox covers**
>
> In `r` and `w`, [Anthropic Sandbox Runtime](https://github.com/anthropics/sandbox-runtime) isolates Pi’s built-in file and shell tools. Pi checks the MCP and extension calls it dispatches. Load only trusted extensions and MCP servers. Extensions and local servers run on the host and can access files, processes and the network directly, even in `r`.

## Quick start

Use Pi’s Node.js CLI with Node.js 22.21 or later in the 22.x series, or Node.js 24.5+. Install `fd`, `ripgrep` and Git for search and repository tools.

- **macOS** uses the built-in `sandbox-exec`.
- **Linux** requires `bubblewrap`, `socat`, unprivileged user namespaces and seccomp.

Install [@7resp4ss/pi-sandbox](https://pi.dev/packages/@7resp4ss/pi-sandbox) from npm and start Pi in your project.

```bash
pi install npm:@7resp4ss/pi-sandbox
cd /path/to/project
pi --sandbox-doctor
pi
```

**Upgrading from 0.1.x** — Review your permissions before starting a session. Version 0.4 reads `~/.pi/agent/sandbox.json` and uses the [configuration](#configuration) below. Recreate any restrictions you used in `~/.pi/agent/extensions/sandbox.json` or `.pi/sandbox.json`. Pi starts in workspace-write mode by default.

<details>
<summary>Install from a local checkout</summary>

From the repository root, build and register the extension. Keep the checkout in place so Pi can load it.

```bash
npm ci --ignore-scripts
npm run build
pi install "$PWD"
```

</details>

Look for `Sandbox self-check passed` and your project path. Pi starts in `w` by default. To choose a mode at launch, put `--sandbox` before other Pi arguments.

| Task | Command |
| --- | --- |
| Run a read-only review | `pi --sandbox r -p "Review the authentication flow"` |
| Continue the last session with write access | `pi --sandbox w -c` |
| Authorize host access for the opening session | `pi --sandbox yolo` |

Use `/model` to switch between configured providers. Press Ctrl+S in the model picker to save a default for this project.

## Configuration

Customize the defaults in `~/.pi/agent/sandbox.json` or select a policy with `pi --sandbox-config /path/to/policy.json`. Set `mode` to `read-only` or `workspace-write`. YOLO requires an explicit grant at launch or in the terminal.

Pi loads the policy at startup. Declare capabilities once and change modes during the session. This example lets both restricted modes read GitHub issues. In `w`, Pi can also create an issue after confirmation. Repository deletion stays blocked.

```json
{
  "mode": "workspace-write",
  "filesystem": {
    "denyRead": ["secrets"],
    "denyWrite": ["package-lock.json"]
  },
  "network": {
    "allowedDomains": ["api.github.com:443"],
    "allowedTools": ["mcp:github"]
  },
  "tools": {
    "capabilities": {
      "mcp:github": ["network"],
      "mcp__github__get_issue": ["read"],
      "mcp__github__create_issue": ["remoteWrite"],
      "mcp__github__delete_repository": ["remoteWrite", "destructive"]
    },
    "deny": ["mcp__github__delete_repository"]
  }
}
```

### Files and network

- The project is the directory where you start Pi. `/tmp` is the shared system directory, also available as `/private/tmp` on macOS.
- Use `filesystem.allowRead` and `filesystem.allowWrite` to grant access to additional existing paths. Write grants include read access and apply in `w`. Relative paths resolve inside the project.
- In `r` and `w`, file tools hide `.env` and `.env.*` and protect `.git` and `.pi` from writes. Linux shell protections use paths discovered at startup. Restart Pi after adding sensitive files. Use explicit rules for sensitive paths under `/tmp`.
- `network.allowedDomains` grants destinations to sandboxed tools and clients using the sandbox proxy. Add hosts or host-port pairs. Entries in `network.deniedDomains` take priority.
- `network.allowedTools` authorizes Pi to call trusted MCP and extension tools marked `network`. Use the same selectors as tool rules. This grant leaves the proxy allowlist unchanged. A plugin connecting directly from the host controls its own destinations.
- `network.model` controls model access independently.

### Tool capabilities

Pi reads MCP servers from your profile’s `mcp.json`. Use `--no-mcp` to skip Pi’s built-in MCP connections or `--no-approve` to skip project-local resources. List trusted extensions in `sandbox.json` under `extensions` using paths or installed packages such as `npm:pi-subagents`.

All matching entries in `tools.capabilities` add up. For example, `get_issue` above needs both `read` and `network`. Each capability must pass the current mode’s checks.

| Capability | `r` | `w` with default rules |
| --- | --- | --- |
| `read` | Allow | Allow |
| `write` | Block | Allow |
| `exec` | Block | Allow sandboxed shells, ask for host tools |
| `network` | Require a read-only operation and a network grant | Require a network grant |
| `remoteWrite` | Block | Ask |
| `destructive` | Block | Ask |

Pi recognizes its built-in tools, supported integration queries and guarded subagents. The selected `pi-web-access` adapter uses the proxy domain grant for web queries. For other network tools, declare `network` alongside the operation they perform.

`readOnlyHint: true` and the existing `tools.readOnly` list supply `read`. A tool marked `readOnlyHint: false` stays blocked in `r`. A `destructiveHint: true` annotation adds `destructive`. Unclassified tools are blocked in `r` and follow tool rules in `w`.

### Tool rules

Within the mode and network limits, Pi checks `tools.deny`, `tools.ask`, `tools.allow` and `tools.default` in order. The default is `allow`. To automate issue creation in `w`, add `"allow": ["mcp__github__create_issue"]` under `tools`. A matching `ask` or `deny` takes priority.

Each approval covers one call, including the full command for Bash. Calls that require approval are blocked when no interactive UI is available.

| Rule | Matches |
| --- | --- |
| `bash` | Pi’s Bash tool and interactive shell commands |
| `mcp:dev-lab` | Tools and resources from the `dev-lab` server |
| `mcp__git__*` | Tool names starting with `mcp__git__` |
| `mcp:*` | All MCP tools and resources |
| `plugin:deploy` | Tools from `deploy.ts` or `deploy/index.js` |
| `plugin:*` | All third-party extension tools |

See the example policies for [read-only access](examples/read-only.json), [workspace writes](examples/workspace-write.json) and [subagents](examples/subagents.json).

## License

[MIT](LICENSE)
