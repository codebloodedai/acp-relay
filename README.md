# ACP Relay

Preview a Markdown handoff for an Agent Client Protocol (ACP) agent. Relay combines a goal, a next step, Git statistics and optional [ACP Pulse](https://github.com/codebloodedai/acp-pulse) metadata.

## Preview a handoff locally

Run this in a checkout with Node.js 20 or newer. The command prints Markdown to the terminal and starts no agent. Review the goal, next step and branch name before sharing the result.

```sh
node relay.cjs --goal "Document the import format" --next "Add a sample CSV"
```

Use `--pulse note.md` to include selected fields from a Pulse note. Sending requires the explicit `--send` option and an executable.

**Experimental** · Tested with simulated ACP agents on Windows with Node 26.15. Live agent compatibility is unverified.

## Local setup

With Node.js 20 or newer, run these commands in a terminal.

~~~sh
git clone https://github.com/codebloodedai/acp-relay.git
cd acp-relay
npm test
npm link
~~~

## Usage

```sh
# Preview only (prints Markdown, sends nothing)
acp-relay --goal "Finish auth refactor" --next "write tests for token refresh" --pulse notes/agent-a.md

# Send the preview to an agent and stream its reply
acp-relay --goal "..." --pulse notes/agent-a.md --timeout 300000 --send -- my-agent --acp
```

| option | meaning |
|---|---|
| `--goal TEXT` | required |
| `--next TEXT` | optional next step |
| `--pulse PATH` | Pulse note; only allowlisted `- key: value` fields are read |
| `--cwd DIR` | repo to inspect and the `cwd` for `session/new` (default: current dir) |
| `--timeout MS` | send timeout, default 120000 |
| `--send -- exe args...` | launch the agent and send the preview |

## What gets read

- **Pulse:** only the status/count fields. Other lines are ignored and values are sanitised.
- **Git:** `git status --porcelain` counts (staged, modified, untracked, conflicted), the branch name, and `git diff --shortstat` (unstaged and staged). File names and diff contents are never included.

## Send mode

Relay runs `initialize` (protocol v1, with no fs/terminal capabilities), then `session/new`, then `session/prompt` with the preview. Agent message chunks stream to stdout.

- **Permission requests are always denied** (`reject_once` first, then `reject_always`, or `cancelled` when neither exists).
- Any other request from the agent gets a `-32601` error.
- When the prompt finishes, Relay closes the agent's stdin and kills it if it hasn't exited within 1.5 s.
- On timeout, Relay sends `session/cancel`, stops the agent and exits with 124.

Exit codes: `0` ok · `1` agent error or early exit · `2` usage · `124` timeout · `127` agent couldn't start.

To get a live note of the receiving agent as well, chain it through Pulse:

```sh
acp-relay --goal "..." --send -- node ../acp-pulse/pulse.cjs --out notes/b.md -- my-agent --acp
```

## Test

```sh
node --test test.cjs   # fake agent + temp git fixtures only
```

MIT © CodeBloodedAI
