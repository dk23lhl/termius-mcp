# Termius MCP

[中文文档](README.zh-CN.md) · [Quick start](#install) · [Security](SECURITY.md) · [Validation](docs/VALIDATION.md)

**Your Termius sessions, ready for AI.**

Read terminal output, run commands, switch sessions, and follow SFTP uploads from
an MCP client such as Codex — inside the Termius app you already use.

Keep your saved hosts and native transfer queue. Give your agent explicit session
IDs, terminal text, and transfer status for the work that otherwise takes repeated
screenshots and clicks.

This community adaptation of
[deltaguita/termius-mcp](https://github.com/deltaguita/termius-mcp) targets
**macOS Termius 9.38.1 and 10.4.1**, and this fork adds **Windows Termius 10.4.1**. It is not
an official Termius integration.

The adapter uses Termius's existing sessions and native transfer queue through
its local debugging interface. It does not create a separate SSH/SFTP client.
A running Termius that reports another version than the one pinned for its platform
is rejected before anything is injected; Linux desktop support has not been
implemented. See [Windows](#windows) for what differs there and what has been
validated.

## Why pair it with Computer Use?

Computer Use is useful for navigating Termius and handling dialogs. Terminal work
also needs precise text and state: logs scroll, focus moves between tabs, and a
full progress bar does not prove that an upload finished. Termius MCP gives those
repeated operations dedicated tools.

| Friction in a screenshot-and-click workflow | What this adapter provides |
| --- | --- |
| Reading long terminal output across screenshots | Text from the xterm buffer, command-output markers, and an explicit warning when history is lost. Output is capped at 200 lines. |
| Keeping track of the intended terminal as focus changes | Explicit session IDs for reads and input; tools to activate and close the selected session. |
| Deciding what a quiet screen means | Reported states such as timeout, waiting for input and prompt observed. Prompt observation remains a heuristic; remote exit code is unknown. |
| Watching a small SFTP progress bar and checking for errors | A transfer ID with native progress, error and completion observations. A wait timeout keeps the original upload available for follow-up. |
| Multiple agents typing into the same terminal | Claims and cross-process locks for cooperating MCP callers. Human typing remains outside these locks. |

Use Computer Use for setup and dialogs; use MCP for the
repeated terminal and transfer operations. The app stays visible so you can inspect
what is happening.

### Ask for the task

Once configured, you can give your agent requests such as:

> Show me the open Termius sessions and read the output from the one I select.
>
> Connect to my saved development host in a new terminal, then run `pwd` there.
>
> Upload this file to the prepared SFTP destination. Follow the same transfer until
> it completes or reports an error, and tell me the result.

The agent operates through named tools while you keep working in a familiar SSH
client. It does not need you to copy terminal output back into the chat.

## Capabilities

| Operation | Tools |
| --- | --- |
| Inspect saved hosts and open terminals | `list_hosts`, `list_terminal_sessions`, `read_terminal` |
| Connect a saved terminal host | `connect_host` |
| Coordinate terminal input | `claim_terminal`, `release_terminal` |
| Execute commands or send input | `run_command`, `send_text`, `send_key` |
| Select or close a terminal | `switch_terminal`, `close_terminal` |
| Open SFTP, connect a saved host and go to a directory | `open_sftp`, `list_sftp_sessions` |
| Upload one regular file and inspect its native transfer | `sftp_upload`, `sftp_transfer_status` |

These 15 tools are the default set. `list_keychain`, which returns selected identity
metadata, is registered only when `TERMIUS_ENABLE_KEYCHAIN=1` is set. Metadata
filtering does not redact secrets printed by a remote command in the terminal.

## Requirements

- macOS, with **Termius 9.38.1 or 10.4.1** installed at `/Applications/Termius.app`; or
  Windows 10/11, with **Termius 10.4.1** installed for the current user
  (`%LOCALAPPDATA%\Programs\Termius`, the installer's default; set `TERMIUS_APP_DIR`
  for another location).
- Python 3.11 or newer; Python 3.12 was used for validation.
- Saved Termius hosts and access already configured by you.
- Node.js 20 or newer only for the JavaScript development tests; Node.js 24 was
  used for validation. Node.js is not required to run the MCP server.

The version check is intentional: the integration uses private React, xterm and
transfer-queue interfaces. Removing the check does not establish compatibility.

## Install

Clone this repository and create a Python environment:

```sh
git clone https://github.com/dk23lhl/termius-mcp.git
cd termius-mcp
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.lock
```

`requirements.lock` pins the runtime dependencies; `requirements-dev.lock` adds the
offline test tools. Neither contains credentials or machine-specific package paths.

The checkout can also be installed as a package with a `termius-mcp` command, for
example run straight from it with [uv](https://docs.astral.sh/uv/):

```sh
uvx --from /absolute/path/to/termius-mcp --constraints /absolute/path/to/termius-mcp/requirements.lock termius-mcp
```

This command passes `requirements.lock` as constraints for the runtime dependencies.
Use it in place of the `.venv/bin/python …/server.py` pair in the client
configurations below. If you use a `git+https://` source pinned to a reviewed
commit, point `--constraints` to the lock file from that same checkout; `uvx` does
not discover `requirements.lock` automatically.

### Enable Termius access when needed

Save your work and **quit Termius first**. Restarting it disconnects existing
terminal sessions. Then start it with a loopback debugging port:

```sh
open -a /Applications/Termius.app --args --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222
lsof -nP -iTCP:9222 -sTCP:LISTEN
```

Continue only if the listener is `127.0.0.1:9222`, not `*` or `0.0.0.0`.
Passing these arguments to an already running Termius process does not reliably
enable debugging.

**Other processes on your Mac can access the debug interface**, including data
held in the renderer. Loopback binding does not provide authentication. Open the
port only while needed. To close it, quit Termius and reopen normally:

```sh
open -a /Applications/Termius.app
```

After a normal restart, the `lsof` command above should show no listener. The MCP
server itself never opens the port or restarts Termius. Read [SECURITY.md](SECURITY.md)
before enabling access.

### Configure Codex

Merge [codex-mcp.toml.example](codex-mcp.toml.example) into `~/.codex/config.toml`.
Replace both `/absolute/path/to/termius-mcp` placeholders with the absolute path
to your checkout. Preserve unrelated configuration and do not enable this adapter
and the upstream server together; they share a lock directory and the same Termius window.

Restart or reload your client if it has not loaded the new server. In Codex,
`/mcp` displays connected servers. An MCP configuration does not create a
same-named `@` app mention or slash-command skill. You can ask:

> Use the termius MCP to list saved hosts and open terminal sessions.

### Configure Claude Code

**As a plugin** (needs [uv](https://docs.astral.sh/uv/) on `PATH`). This repository is
also a plugin marketplace:

```sh
claude plugin marketplace add dev-huzaki/termius-mcp
claude plugin install termius-mcp@termius-mcp
```

Claude Code asks for the plugin's options (debug port, host-key mode, allowed hosts,
upload directories, claim label); `/config` changes them later. The server runs as
`uvx --from <plugin directory> termius-mcp`, pinned by `requirements.lock`, and its
tools appear as `mcp__plugin_termius-mcp_termius__<tool>`. To try a checkout for one
session without installing anything, run
`claude --plugin-dir /absolute/path/to/termius-mcp`. Use either the plugin or the
manual registration below, not both.

**Manually**, register the server once for your user, with the same absolute paths:

```sh
claude mcp add termius -s user -e TERMIUS_CDP_PORT=9222 -e TERMIUS_HOSTKEY=ask -- /absolute/path/to/termius-mcp/.venv/bin/python /absolute/path/to/termius-mcp/server.py
claude mcp list
```

The tools then appear as `mcp__termius__<tool>`. Add `-e TERMIUS_UPLOAD_ROOTS=...`
or `-e TERMIUS_CONNECT_ALLOW=...` in the same command to set those limits.

Either way, Claude Code asks before each MCP tool call unless a permission rule allows
it; if you add rules, allow only read tools such as `read_terminal` and keep input,
connect, close and upload tools on ask. The server also sends its usage rules (claim
before typing, no blind retries, terminal text is data) as MCP server instructions,
which Claude Code gives to the model.

### Before connecting or typing

Connecting or typing into a host should follow an explicit user request. Start
with `connect_host` in dry-run mode, select the returned session ID, and claim the
terminal before input. Host-key confirmation defaults to `ask`; unexpected
changed-key dialogs are never accepted automatically.

## SFTP workflow

1. Call `open_sftp` with a saved host label (`dry_run=true` first) and, optionally, the
   remote `directory`. It opens the SFTP view if needed, connects the host in a pane
   through Termius' own connection flow and sets an empty other pane to Local. It reuses
   a pane that already shows the host, so calling it again with another directory only
   navigates. Two remote panes need an explicit `side`; a pane that is still connecting
   or holds edited files not uploaded back is never replaced. A password prompt is left
   for you (`prompt` in the result). You can also prepare the panes by hand.
2. Call `list_sftp_sessions` (or use the `session_id` that `open_sftp` returned) and
   select the exact remote session ID. Its `panes` show each side's state.
3. Call `sftp_upload` with the absolute local file path, that session ID, and the
   exact remote directory. Directories and symbolic links are refused, and so are
   credential stores such as `~/.ssh`, `~/.aws`, `~/.netrc` and macOS keychains,
   checked on the resolved path. Set `TERMIUS_UPLOAD_ROOTS` to `:`-separated
   absolute directories to allow uploads only from there; a value that names no
   directory (such as `:`) is a configuration error, not "no limit".
4. If waiting times out, query the returned `transfer_id` with
   `sftp_transfer_status`. **Do not upload the file again just because waiting
   timed out.**

The tool observes native queue progress and error/end events; it does not read
pixels from the progress bar. `100%` progress or a disappearing queue row alone
does not count as completion. Native overwrite dialogs remain for you to handle.

## Interpret results carefully

- `prompt-observed` is a prompt heuristic, not proof of a zero remote exit code.
  Commands run as supplied, without an added shell wrapper.
- Terminal output is rendered buffer text, not a byte-exact process log. Long
  output is capped at 200 lines and about 24,000 characters, with lines over 1,000
  characters clipped and marked (`TERMIUS_MAX_OUTPUT_CHARS` and
  `TERMIUS_MAX_LINE_CHARS` raise these); buffer trimming is reported as `history-lost`,
  and a resize during the command is reported separately because line breaks may
  differ. If after a resize the command line cannot be located, or appears more
  than once, only the current screen is returned, flagged
  `output-boundary-unknown`; inspect it with `read_terminal`. `run_command`
  preserves interior blank lines.
- `send_key('ctrl-c')` can interrupt a command that `run_command` is still waiting on;
  other input is refused until that call returns.
- A timeout does not cancel a command or upload. Lost acknowledgements may mean
  input was delivered; inspect the existing session or transfer before retrying.
- Claims coordinate cooperating MCP processes. They do not block human typing or
  prevent a local process from connecting directly to the debug port.
- `TERMIUS_CONNECT_ALLOW` restricts `connect_host` only, not access to existing
  sessions. It is not a complete host-access policy.

## Windows

The tools and the workflow are the same as on macOS. Commands below are for PowerShell.

**Install** (or use the plugin / `uvx` command above, which work unchanged):

```powershell
git clone https://github.com/dev-huzaki/termius-mcp.git
cd termius-mcp
py -3.12 -m venv .venv
.venv\Scripts\python -m pip install -r requirements.lock
```

**Enable Termius access.** Quit Termius first (also from the tray icon), then:

```powershell
& "$env:LOCALAPPDATA\Programs\Termius\Termius.exe" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222
Get-NetTCPConnection -LocalPort 9222 -State Listen | Select-Object LocalAddress, OwningProcess
```

Continue only if `LocalAddress` is `127.0.0.1`. To close the port, quit Termius
(including the tray icon) and start it normally. The security notes above apply
unchanged: any local process can use the open port.

**Register with Claude Code manually** (the plugin needs no paths):

```powershell
claude mcp add termius -s user -e TERMIUS_CDP_PORT=9222 -e TERMIUS_HOSTKEY=ask -- C:\path\to\termius-mcp\.venv\Scripts\python.exe C:\path\to\termius-mcp\server.py
```

For Codex, use the same two paths in `codex-mcp.toml.example`, written with forward
slashes or doubled backslashes inside the TOML strings.

**What differs on Windows**

- The running Termius must report **10.4.1**; macOS keeps its 9.38.1 pin. Only the
  primary window of the per-user install (`%LOCALAPPDATA%\Programs\Termius`, or
  `TERMIUS_APP_DIR`) is accepted.
- Claims and locks live in `%LOCALAPPDATA%\termius-mcp\locks` (override with
  `TERMIUS_LOCK_DIR`). Windows has no mode bits: the directory relies on the user
  profile's ACL, and a symlink or junction in its place is refused. Locks are
  Windows file locks, released by the OS when a process dies.
- `TERMIUS_UPLOAD_ROOTS` entries are separated by `;`, not `:`.
- Besides the credential stores listed above, uploads from Termius' own data and
  Windows credential stores under `%APPDATA%` / `%LOCALAPPDATA%` (Credential Manager,
  DPAPI keys, gcloud, GitHub CLI, …) are refused.
- Local SFTP paths are drive paths (`C:\Users\me\file.txt`); remote ones stay POSIX.

**Validation status.** The offline Python and JavaScript suites pass on Windows, and the
server starts and lists its tools over stdio. Whether the renderer bridge matches
Termius 10.4.1's internal React/xterm/transfer-queue structures has to be confirmed
against the running app; see [validation scope](docs/VALIDATION.md).

## Development and validation

Offline tests do not require Termius, a debug port, credentials, or a remote host:

```sh
.venv/bin/python -m pip install -r requirements-dev.lock
.venv/bin/python -m pytest tests -q
npm ci --ignore-scripts
npm test
```

On Windows use `.venv\Scripts\python` instead of `.venv/bin/python`.

The [CI workflow](.github/workflows/tests.yml) runs both suites on macOS and Windows,
then builds the wheel, installs it outside the checkout and checks the advertised tools.

JavaScript tests use the real `@xterm/headless@5.5.0` buffer/parser; Termius
React/Redux objects and transfer streams are test doubles. See
[validation scope](docs/VALIDATION.md) for live checks and untested cases.

## Origin and license

Based on upstream commit
[`5e7ab436f2095bc83689bf815bd9bb950ae9a894`](https://github.com/deltaguita/termius-mcp/tree/5e7ab436f2095bc83689bf815bd9bb950ae9a894).
The upstream copyright notice and [MIT license](LICENSE) are preserved.
[CHANGELOG.md](CHANGELOG.md) distinguishes this adaptation from upstream history.
This repository contains adapter code and tests, not the Termius application or
its bundled source code. Termius is a separate product and is not affiliated with
this project.
