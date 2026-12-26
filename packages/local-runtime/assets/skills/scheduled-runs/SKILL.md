---
name: scheduled-runs
description:
  Create and manage scheduled autonomous runs with `alran schedule`, so that work
  starts by itself later or again and again (an Ultra goal or one headless
  prompt, once, at an interval or by cron). Use when the user asks to schedule
  something, to run something every night, daily, weekly or at a certain time,
  to automate a recurring task, or to list, pause, change or delete schedules.
  Do not use for work the user wants done now, and never on your own initiative.
---

# Scheduled runs

A schedule starts autonomous work when nobody is watching. It costs the user
money and acts on their project, so create one only because the user asked for
it.

## Before you create one

Settle these, from the conversation or by asking once for what is missing:

1. **What runs.** `--prompt "<text>"` for one headless turn, `--ultra "<goal>"`
   for work that has to be proven finished (needs a git repository with a
   commit). The run starts with no memory of this conversation: write the text
   so that it stands on its own, with the files, commands and what "done" means.
2. **When.** Exactly one of `--at "2026-12-27 09:00"` (or `+2h`), `--every 1d`
   (at least 1m), or `--cron "0 3 * * 1-5"`. Add `--timezone` when the user means
   another zone than this machine's. Do not guess a time of day: ask.
3. **Limits.** A prompt needs `--time-limit` (for example `20m`). Ultra takes
   `--budget <dollars>`, a time limit, or both. Say which limit you chose.
4. **Permission** (prompts only). Leave it at the default `smart`, which refuses
   what would need a person. Use `--permission full` only when the user asked for
   full access in so many words.

## Create and check

```sh
alran schedule add --name "Nightly tests" \
  --prompt "Run the tests in this repository; if one fails, find the cause and fix it." \
  --cron "0 3 * * *" --time-limit 30m
```

The folder is the current one unless `--cwd` says otherwise. Then tell the user
the name, the id, when it runs next, the limit and the permission mode, as the
command printed them, and how to stop it (`alran schedule pause <name>`).

A background scheduler starts by itself. After a restart of the machine it needs
`alran schedule autostart on`; mention that for anything recurring, and do not
switch it on unasked.

## Look and change

```sh
alran schedule list
alran schedule show <name>
alran schedule history [name]
alran schedule log <run>
alran schedule edit <name> --cron "0 4 * * *"
alran schedule pause <name>    # or: enable <name>
alran schedule run <name>      # start one run now
alran schedule delete <name>
```

Delete or change only what the user named. If `alran schedule` is an unknown
command, the installed Alran is too old: say so instead of using cron or systemd.

## Never

- Never create or enable a schedule that the user did not ask for.
- Never schedule from within a scheduled run; the command refuses it.
- Never put keys, tokens or passwords into the text of a schedule.
