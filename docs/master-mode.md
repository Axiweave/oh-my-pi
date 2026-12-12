# Master mode

Master mode makes the top-level interactive session a central orchestrator. The main agent never waits on delegated work. It starts subagents and background jobs, ends its turn, and reacts to each result when it arrives. The only tool that can wait is `ask`, which waits for the user.

A guard refuses calls at run time. The guard is not a security boundary (see [The limit](#the-limit)). The mode changes the active tool set in one way only: inside zmx, it adds `spawn_session` (see [Spawned sessions](#spawned-sessions)). Exit removes it again.

## Enabling and disabling

Toggle it with the `/master` slash command, or start with `--master`:

```text
/master               # enter master mode
/master               # run again to exit
omp --master          # start in master mode (interactive only)
```

- Entering shows `Master mode on: …` and a `Master` indicator in the status line.
- Exiting shows `Master mode off.` The guard stops from the next tool call. A running turn continues. The per-turn message is removed from the context.
- `/new`, `/clear`, and `/delete` keep the mode on. The new session saves it. With `plan.defaultOnStartup` on, plan mode stays off and shows `Exit master mode first.` In a spec-kit project with `speckitAuto.defaultOnStartup` on, speckit-auto stays off and shows `Speckit-auto mode stays off: master mode is on.`
- Entering needs a background job manager. If the session has none, `/master` shows `Master mode needs background work. This session has no background job manager.`

## Exclusion with other modes

Master mode is mutually exclusive with vibe mode and plan mode (active or paused). Each command refuses with a short message. Master mode takes precedence over speckit-auto mode:

| Command | Result |
| --- | --- |
| `/master` while speckit-auto is on | Speckit-auto turns off: `Speckit-auto mode off: master mode takes precedence.` |
| `/master` while plan mode is on | `Exit plan mode first.` |
| `/master` while plan mode is paused | `Plan mode is paused — run /plan again to fully exit.` |
| `/master` while vibe mode is on | `Exit vibe mode first.` |
| `/vibe`, `/plan`, `/speckit-auto-mode` while master is on | `Exit master mode first.` |

Goal mode and loop mode work with master mode. `/goal`, `/loop`, `/guided-goal`, and `/guided-loop` stay allowed. A `/loop` with a reset is refused: `Exit master mode before using reset loops. Loop mode disabled.`

## Enforced rules

While the mode is on, the guard runs before every main-agent tool call. A refused call returns an error result. The tool does not run.

| Call | Result |
| --- | --- |
| `task` | Allowed. `TaskTool` refuses a call that would run in the foreground. |
| `bash` with a background command such as `bun test &`, no `name`, and no PTY | Allowed. |
| A foreground `bash` command or a `bash` call with `pty: true` | Refused. |
| `bash` with a non-blank `name` | Refused (`service-bash`). |
| `read`, `grep`, `glob`, `find`, `todo`, `ask`, `goal`, `loop`, `spawn_session`, `session_inbox` | Allowed. |
| `write` to `agent://`, `out://`, `local://`, or `proc://<id>/kill` | Allowed. |
| `write` to any other target | Refused (`file-change`). |
| `edit`, `ast_edit` | Refused (`file-change`). |
| `wait` | Refused (`wait`). |
| Any other tool, MCP tool, or extension tool | Refused (`other`). |

While the mode is on, the `bash` and `task` descriptions and the background-job notices do not tell the model to use `wait`. A `/master` toggle rebuilds the system prompt so that the descriptions match the mode.

`TaskTool` refuses with the `foreground-task` text when any of these is true:

- The session has no async job manager.
- An agent type of the call has `blocking: true`.

A subagent that master mode starts keeps its normal tools. Its own `task`, `bash`, and edit calls are not refused.

## Spawned sessions

Inside zmx (`ZMX_SESSION` is set), `spawn_session` stays active while the mode is on, so the model can start a new top-level session by itself, without `/spawn`. The per-turn message tells it when:

- Bounded work, such as a fix, a check, or a slice with clear acceptance, goes to `task`.
- A new feature that needs its own branch and your steering along the way goes to `spawn_session`, with `mode: "fresh"`, `new_worktree: true`, and a `branch`.
- `speckit: true` (the spawned session starts with `/speckit.specify`) only when you ask for spec-kit, or for a non-trivial feature in a project that already uses spec-kit (the session directory or a parent has `.specify/`). A global `/speckit.specify` command alone does not count. Fixes, investigations, and small work never get it.

You talk to the spawned session directly. The master can also steer a child that it spawned: it sends a message with `session_inbox`, which opens a thread, and the child answers in that thread. When the child does not reply in its turn, its last answer arrives in the master session by itself (see [Session inbox](./session-inbox.md)). `spawn.confirm` asks yes/no before each spawn, as it does for `/spawn`. Outside zmx, the tool is not active, and `/spawn` fails with `spawn needs a zmx session`.

A spawned session is a normal session, not a second master. omp does not pass `--master` to it, and this also applies to `/spawn` and `/fork pane|window` from `omp --master`. Every session spawned while master mode is on gets the zmx label `oa-origin=master`. omp-ade attaches it, but does not move the focus to it, so your chat with the master session continues.

## Refusal behavior

Every refusal starts with `Master mode is on.` and ends with `Do not retry or route around this block.` A repeated call gets the same text.

Use `task` to delegate work. For a shell check, end the command with `&` and omit `name` and `pty`.

## The limit

The guard does not stop a background `bash` job from changing files. The rule "give every change to a subagent" is a prompt rule only. The per-turn message tells the model this rule, and omp does not enforce it. Master mode is not forced delegation.

## Per-turn message

While the mode is on, each prompt turn gets a hidden `master-mode-context` message. It tells the agent to:

1. Coordinate, never wait for workers, and not change files.
2. Use only the allowed tools.
3. Plan the work and give independent parts to subagents in one `task` call. Inside zmx, start a new feature that needs your steering as a spawned session.
4. End the turn after it starts work, then react to each result.
5. Use background `bash` for checks only, and give every change to a subagent.
6. Report to the user.

omp does not save this message in the transcript.

## `--master`

`--master` has no value. It starts the interactive session in master mode before the first turn.

- `omp --master "prompt"` runs the prompt with the mode on.
- With `--goal`, master mode starts first and the goal start prompt runs under it.
- With `--print`, `--mode rpc`, `--mode acp`, or any non-interactive mode, omp exits with code 2: `--master requires an interactive terminal (not --print or --mode).`
- With no background job manager, startup plan mode, or `--plan-yolo`, the session starts without master mode and shows the reason.
- With a speckit-auto startup default, master mode wins and speckit-auto stays off.
- On a resumed master session, nothing changes. The mode is already on.

## Resume

omp saves each change as a `master-mode` session entry with `{ enabled }`. After `--continue`, `--resume`, or `/resume`, the mode is on when the latest `master-mode` entry on the branch has `enabled: true`. A session with no `master-mode` entry keeps the current state, so master mode stays on when you switch to it. omp then saves the entry in that session. The mode stays off in a session that restores plan mode (active or paused), vibe mode, or an implementation review. A saved speckit-auto state does not stop master mode: speckit-auto stays off and shows `Speckit-auto mode stays off: master mode takes precedence.` The mode is on before the first turn, so the first turn already refuses a direct edit.
