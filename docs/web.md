# Alran web

A local web control center for the Alran agents on one machine: ACP sessions,
Ultra runs, [schedules](schedule.md), running processes, Git, usage and models.

## Use

```sh
alran web                      # start in the background and print the login address
alran web --port 4800          # another port
alran web --foreground         # stay in this terminal
alran web status | stop | restart | logs [-n 200] | url
alran web autostart on | off   # systemd user unit alran-web.service
```

The server listens on `127.0.0.1:4747`. Host and port come from, in this order:
`--host`/`--port`, `ALRAN_WEB_HOST`/`ALRAN_WEB_PORT`, the `web:` block of
`config.yaml`:

```yaml
web:
  host: 127.0.0.1
  port: 4747
```

If the port is taken, the next free one is used and the command says so. There is
one instance per user (`<data dir>/web.pid`). Closing the terminal stops nothing.

To reach it from another computer, forward the port:
`ssh -L 4747:127.0.0.1:4747 user@host`.

### Access

`alran web url` prints a link with the login token (`<data dir>/web/token`, mode
0600). Opening it sets the HttpOnly cookie `alran_web_session`. Every request and
event stream is checked for Host and Origin. `localhost` and `127.0.0.1` on the
same port count as one origin.

## Architecture

```
browser ──HTTP + SSE──▶ alran web ──ACP (stdio)──▶ alran acp ──▶ runtime
                            │
                            ├── Ultra run logs and the Ultra control functions
                            └── /proc, git, the alran CLI (providers, plugins)
```

- `packages/web/src/server` is the server, `packages/web/client` the React app.
  The CLI command is `packages/tui/src/cli/web-command.ts`.
- **Sessions come from ACP only.** The web never reads the session store. A
  session from the terminal or `alran exec` appears here and can be continued.
- **ACP** protocol version 1 (`@agentclientprotocol/sdk` 1.3.0). Added to
  `alran acp` for the web: `session/delete`, `alran/session/get`,
  `alran/session/usage`, `alran/session/search`, `alran/catalog/*`, status and
  time facts in `_meta`, and forking from a given message.
- **Ultra** runs are read from their logs and controlled with the same functions
  the `alran ultra` command uses.
- **Live updates** are Server-Sent Events with numbered ids. A reconnecting
  browser gets what it missed, or reads everything again.
- **Schedules** are those of [`alran schedule`](schedule.md), in
  `<data dir>/schedule/`. Its background scheduler starts them, not the web
  server, so they run while the browser is closed and the web server is off. The
  web server starts the scheduler when it starts and schedules are waiting.
  One-time runs that earlier versions kept in `meta.json` are moved there.
- **Web-only data** (pins, names, archive marks, prompts, settings) lives in
  `<data dir>/web/`.

## Large histories and slow disks

The design assumes tens of thousands of sessions and folders on network mounts.

- The newest sessions are read first. Older ones are read once in the
  background, and afterwards only what changed. The list is read in full again
  every six hours.
- The browser holds the newest 150 sessions plus pinned and busy ones. Search
  and the archive are answered by the server over all of them. "Show older
  sessions" loads more.
- Filesystem calls on user folders are asynchronous and give up after a few
  seconds. Network mounts (sshfs, NFS, SMB) are never scanned in the background.
- The transcript draws only what is visible; streamed text is drawn at most 25
  times a second.

Measured on a machine with 68,846 sessions: list and search requests take
7–40 ms, the first full read about one minute in the background, and both
processes use about 3 % of one core at idle.

## Limits

- The permission mode applies to all web sessions, not to one.
- Rename, pin and archive are kept by the web; the terminal does not show them.
- A turn running in another window (TUI, `exec`) is followed by reading the
  session again every few seconds, not token by token.
- Queued messages are kept by the web server and cannot carry attachments.
- Ultra runs in folders on a network mount are listed only while they are open
  and the folder answers.
- Finished Ultra runs are found in folders that appear in the session history.
- Usage counts the newest 300 sessions. Speed (tok/s) is measured only for turns
  started in the web.
- Sessions of subagents cannot be opened.
- Skills are listed but not switched. Providers are added with `alran provider`.
- Linux only for the process list and the autostart unit.

## Develop and test

```sh
pnpm build                     # builds the CLI and dist/web
node node_modules/vitest/vitest.mjs run -c vitest.oss.config.mjs packages/web/test/unit
pnpm exec playwright test -c packages/web/test/e2e/playwright.config.mjs
```

The browser tests use the built CLI, the real runtime and a mock model on
loopback. They never use port 4747. Set `ALRAN_TEST_CHROMIUM` to an installed
Chromium if Playwright's own is missing.
