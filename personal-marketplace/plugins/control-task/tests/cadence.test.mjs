import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { after, test } from "node:test";
import { STATE_DIR, additionalContext, baseToken, cleanupState, invokeHook, sessionFile, setTask } from "./test-helpers.mjs";

after(cleanupState);

function call(session_id, tool_name = "Bash") {
  return { session_id, hook_event_name: "PostToolUse", tool_name };
}

test("legacy session ignores elapsed time and refreshes independently every ten calls", () => {
  const sid = "legacy";
  const start = invokeHook({ session_id: sid, hook_event_name: "SessionStart", source: "startup" });
  setTask(sid, baseToken(additionalContext(start)), "Saved goal");
  const file = sessionFile(sid);
  const state = JSON.parse(fs.readFileSync(file));
  delete state.toolCallCount;
  state.lastInjectedAt = Date.now() - 301_000;
  fs.writeFileSync(file, JSON.stringify(state));
  for (let i = 1; i <= 20; i++) {
    if (i === 9) assert.equal(invokeHook(call("other")), null);
    const result = invokeHook(call(sid));
    if (i === 10 || i === 20) {
      assert.match(additionalContext(result), /Saved goal/);
      assert.equal(baseToken(additionalContext(result)), state.baseToken);
    } else assert.equal(result, null);
  }
});

test("immediate reminders preserve cadence across prompts and compaction", () => {
  const session_id = "updates";
  for (const action of ["set", "add", "adopt"]) {
    assert.ok(invokeHook(call(session_id, "control_task_" + action)));
  }
  assert.ok(invokeHook({ session_id, hook_event_name: "UserPromptSubmit" }));
  assert.ok(invokeHook({ session_id, hook_event_name: "SessionStart", source: "compact" }));
  for (let i = 4; i <= 9; i++) assert.equal(invokeHook(call(session_id)), null);
  assert.ok(invokeHook(call(session_id)));
});

test("parallel processes share one session counter", async () => {
  const results = await Promise.all(Array.from({ length: 19 }, () => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [import.meta.dirname + "/../scripts/control-task-hook.mjs"], {
      env: { ...process.env, CODEX_CONTROL_TASK_STATE_DIR: STATE_DIR },
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.end(JSON.stringify(call("parallel")));
  })));
  assert.equal(results.filter(Boolean).length, 1);
  assert.ok(invokeHook(call("parallel")));
});
