# Example plugin with a subagent

A minimal, valid Alran plugin package that contributes one **Plugin Agent**
(`agents/reviewer.md`) so callers can delegate a bounded review pass to it
through the normal `task` / `task_spawn` tools.

## Layout

```
.alran-plugin/plugin.json   manifest: declares the agent + the skill it uses
agents/reviewer.md          the Plugin Agent definition (frontmatter + body)
skills/review/SKILL.md      the skill the agent is allowed to load
icon.svg                    placeholder icon referenced by the manifest
```

## How it runs

At install time the runtime validates every declared agent file (identity,
tool lists, referenced skills) and registers it as
`<plugin-name>:<agent-name>`. A caller then delegates with
`agent_name: "example-plugin:reviewer"`; the parent supplies the objective,
scope and acceptance criteria in the prompt.

## Validate it

```
node tools/plugins/validate-plugin.mjs examples/example-plugin
```
