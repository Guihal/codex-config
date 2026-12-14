import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  additionalContext,
  baseToken,
  cleanupState,
  invokeHook,
  invokeMcp,
  sessionFile,
  setTask,
} from "./test-helpers.mjs";

let counter = 0;

function newSession() {
  counter += 1;
  const sessionId = `thread-add-${counter}-${Date.now()}`;
  const start = invokeHook({
    hook_event_name: "SessionStart",
    source: "startup",
    session_id: sessionId,
  });
  return { sessionId, token: baseToken(additionalContext(start)) };
}

function stateOf(sessionId) {
  return JSON.parse(fs.readFileSync(sessionFile(sessionId), "utf8"));
}

function add(sessionId, token, items) {
  return invokeMcp([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "control_task_add",
        arguments: {
          base_token: token,
          ...(Array.isArray(items) ? {explicit: items} : items),
          reason: "The user added requirements",
        },
        _meta: { threadId: sessionId },
      },
    },
  ])[0].result;
}

test.after(() => cleanupState());

test("items are appended and deduplicated by normalized key", () => {
  const { sessionId, token } = newSession();
  assert.equal(
    setTask(sessionId, token, "ЦЕЛЬ: перенести правила").isError,
    undefined,
  );

  const first = add(sessionId, stateOf(sessionId).baseToken, [
    "требование A",
    "Requirement B",
  ]);
  assert.deepEqual(
    {
      status: first.structuredContent.status,
      added: first.structuredContent.added,
    },
    { status: "committed", added: 2 },
  );

  const second = add(sessionId, stateOf(sessionId).baseToken, [
    "  требование   A ",
    "requirement b",
    "требование C",
  ]);
  assert.equal(second.structuredContent.status, "committed");
  assert.equal(second.structuredContent.added, 1);
  assert.equal(second.structuredContent.skipped, 2);

  const body = stateOf(sessionId).explicit.join("\n");
  assert.equal(body.match(/требование A/gi).length, 1);
  assert.equal(body.match(/requirement B/gi).length, 1);
  assert.equal(body.match(/требование C/g).length, 1);
  assert.deepEqual(
    add(sessionId, stateOf(sessionId).baseToken, ["требование C"])
      .structuredContent.status,
    "unchanged",
  );
});

test("add without a recorded task is rejected", () => {
  const { sessionId, token } = newSession();
  const result = add(sessionId, token, ["требование A"]);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /call control_task_set first/);
});

test("goal is uncapped, immutable via add and replaced whole by set", () => {
  const {sessionId, token} = newSession();
  const goal = "я".repeat(33000);
  assert.equal(setTask(sessionId, token, goal).isError, undefined);
  const next = stateOf(sessionId).baseToken;
  assert.equal(add(sessionId, next, {goal: "changed", explicit: ["x"]}).isError, true);
  assert.equal(add(sessionId, next, {sources: ["  "]}).isError, true);
  assert.equal(add(sessionId, next, {sources: ["a"], constraints: ["a"], implicit: ["b (c)"]}).structuredContent.added, 3);
  const current = stateOf(sessionId);
  assert.equal(current.goal, goal);
  assert.deepEqual(current.constraints, ["a"]);
  assert.deepEqual(current.sources, ["a"]);
  assert.deepEqual(current.implicit, ["b (c)"]);
  assert.equal(setTask(sessionId, current.baseToken, "  ").isError, true);
  assert.equal(setTask(sessionId, current.baseToken, "Все доступны").isError, undefined);
  for (const source of ["resume", "compact"]) {
    const text = additionalContext(invokeHook({session_id: sessionId, hook_event_name: "SessionStart", source}));
    assert.ok(text.startsWith("ЦЕЛЬ: Все доступны\n"));
    assert.ok(!text.includes(goal) && !text.includes("b (c)"));
  }
});

test("control_task_add forces immediate re-injection", () => {
  const { sessionId, token } = newSession();
  assert.equal(
    setTask(sessionId, token, "ЦЕЛЬ: держать задачу").isError,
    undefined,
  );
  const added = add(sessionId, stateOf(sessionId).baseToken, [
    "требование после ответа",
  ]);
  assert.equal(added.structuredContent.status, "committed");

  const family = invokeHook({
    hook_event_name: "PostToolUse",
    session_id: sessionId,
    tool_name: "control_task_add",
  });
  assert.match(additionalContext(family), /требование после ответа/);
});
