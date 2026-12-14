# Control Task

`control-task` keeps one main task per Codex session. The MCP tool derives the
session from Codex-provided thread metadata; callers never provide a session ID.

The state is stored outside repositories under
`${XDG_STATE_HOME:-~/.local/state}/codex-control-task/sessions/`, keyed by a SHA-256
digest of the session ID. Override the root with `CODEX_CONTROL_TASK_STATE_DIR`.

Hooks inject the task at session start, resume, clear, and compaction; before every
user prompt; and after `control_task_set`, `control_task_add`, or `control_task_adopt`.
Each session also receives a reminder on every tenth PostToolUse event, regardless
of elapsed time. Immediate reminders do not restart the count. A tool update on
the tenth call produces one reminder. Clear resets the session and its counter.

On a user message derive one observable session outcome. Replace the whole
document when the outcome changes. Only new items with an unchanged goal
can be appended with control_task_add. Legacy text survives until the next set.

Before Codex starts a subagent, the plugin wraps that subagent's complete launch
message in an `ACTIVE TASK — SUBAGENT BOOTSTRAP` block. `SubagentStart` creates a
separate state using the child `agent_id`, and the child records the original launch
message with one-time `control_task_adopt` before substantial work. The model passes
tokens only; the server copies the exact captured message. Parent state is untouched.
Unused bootstrap records expire after `CODEX_CONTROL_TASK_BOOTSTRAP_TTL_SECONDS`
seconds (default: `3600`). Launch messages over `32768` bytes are rejected explicitly
instead of starting a child without durable control state.

The model calls:

```text
control_task_set({
  base_token: "<token from the latest injected block>",
  goal: "<one checkable state of the world>",
  explicit: [], implicit: [], constraints: [], sources: [],
  reason: "<which user message establishes or changes the main task>"
})
```

## Verification

Самостоятельный чек: `node --test tests/*.test.mjs` → all tests pass with exit code `0`.

## Main task, never execution state

This is the canonical MAIN TASK anchor, NOT current execution state. It stores the user-requested outcome, complete requirements, constraints and structural decomposition only. Original user messages and governing project sources remain authoritative. Missing requirements here are not exclusions; correct incomplete or misinterpreted task definitions against those sources only after a user message. Current execution state, progress, agents, temporary parameters, measurements, check results, completed-work and next-step reports stay ONLY in conversation context. Never write them to control-task, agent-state, or any other durable artifact reinjected into context. Periodic hooks only re-inject the unchanged task; they do not authorize task updates.

The goal comes first in structured reminders. Preserve all compatible
requirements, methods and scope words. Identify inferences with their basis.
The schema validates structure. The agent judges meaning.

самостоятельный чек: `TMPDIR=/home/penis/tmp node --test tests/*.test.mjs` + ожидаемый вывод: exit 0, fail 0; hook and catalog expose main-task-only/context-only instructions, persistence/identity/bootstrap checks pass.
