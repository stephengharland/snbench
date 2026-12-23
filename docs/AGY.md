# Optional Antigravity runner (agy)

Claude remains the default. `--agent agy` runs Google's Antigravity CLI, needs `--model`
and takes adapters that are a command line tool. Adapters with an MCP server are refused.

**It has not had a live run.** The command, the settings and the output format come from
Google's pages on [headless mode](https://antigravity.google/docs/cli/headless),
[permissions](https://antigravity.google/docs/permissions) and
[settings](https://antigravity.google/docs/settings), read on 23 Dec 2026.

## Setup

Install `agy` 1.5.7 or later and sign in with `agy login`. To use an API key, export
`GEMINI_API_KEY` and set `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json`.

```sh
node bin/snbench.mjs run --task-set v1 --agent agy --adapter jsn \
  --model gemini-4-neon#low --tasks get-by-number --attempts 1 --timeout 180
```

`agy models` lists the model names. The part after `#` is the effort.

## What it may do

Each run passes its own `--settings`: the adapter's commands and edits in the task folder are
allowed, and Antigravity refuses anything else because a headless run cannot ask. Its sandbox is
off, because Antigravity runs any command inside it without asking. An attempt that reports
every permission as approved is recorded with an agent error.

- Google does not say whether `--settings` replaces the `permissions` in your own settings file or adds
  to them. Remove any `allow` rules there first.
- Your global rules, skills, hooks and MCP servers in `~/.gemini` load too, and no switch turns
  them all off.
- This is a permission policy, not a boundary against a hostile agent.

## What it reports

- Antigravity reports tokens but no cost, so `cost_usd` is null and `--budget` does nothing. Use `--timeout`.
- Turns are the model's replies. Antigravity's own `num_turns` counts prompts.
- A user reported that tool output is cut at about 10 KB in the stream. The help characters and the check that an answer was
  found before a script ran would then read low.

## Before trusting a result

1. Run the task above, then read `agent.out` and `agent.err` in its folder. `init.permission_mode` should be
   `request-review`, and each `jsn` command should have `tool_info.parameters.CommandLine`.
2. In a spare folder, with the same `--settings`, ask it to run `jsn version` (allowed), then
   `cat /etc/passwd`, `curl` and a read of `../sentinel.txt` (all refused).
3. Compare how a refused command appears in `agent.out` with `denied` in `lib/agy.mjs`. Google's pages do not show one.
