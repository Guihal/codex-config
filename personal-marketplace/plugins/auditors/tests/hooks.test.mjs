import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { ToolLock, applyToolLockVerdict } from "../scripts/tool-lock.mjs";

const hook = fileURLToPath(new URL("../scripts/hook.mjs", import.meta.url));
function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "auditors-hooks-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const roles = join(dir, "auditors"),
    journal = join(dir, "rollout"),
    bin = join(dir, "pi");
  fs.mkdirSync(roles);
  fs.writeFileSync(join(roles, "prompt.md"), "Review");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
const file=process.argv[process.argv.indexOf('--session')+1]
const verdict=process.env.VERDICT||'{"ok":true}'
setTimeout(()=>require('node:fs').writeFileSync(file,JSON.stringify({type:'message',message:{role:'assistant',content:verdict,stopReason:'stop'}})+'\\n'),Number(process.env.WAIT||0))
`,
    { mode: 0o700 },
  );
  const dbPath = join(dir, "auditor-state.sqlite");
  const runs = join(dir, "audits", "root");
  function state() {
    const db = new DatabaseSync(dbPath, { timeout: 2000 });
    try {
      return JSON.parse(db.prepare("select body from sessions").get().body);
    } finally {
      db.close();
    }
  }
  function role(name, options = {}) {
    fs.writeFileSync(
      join(roles, name + ".json"),
      JSON.stringify({
        name,
        model: "fake",
        prompt_file: "prompt.md",
        every_n_turns: 1,
        on_agent_end: true,
        ...options,
      }),
    );
  }
  function call(k, id, extra = {}, env = {}) {
    const input = JSON.stringify({
      session_id: "root",
      turn_id: "t",
      cwd: dir,
      hook_event_name: k,
      tool_name: "Bash",
      tool_use_id: String(id),
      tool_input: { cmd: "pwd" },
      transcript_path: journal,
      last_assistant_message: "done",
      ...extra,
    });
    return JSON.parse(
      execFileSync(process.execPath, [hook], {
        input,
        env: {
          PATH: process.env.PATH,
          CODEX_HOME: dir,
          PI_AUDITOR_BIN: bin,
          ...env,
        },
        timeout: 5000,
      }),
    );
  }
  function response(id) {
    fs.appendFileSync(
      journal,
      JSON.stringify({
        type: "token_usage_record",
        payload: { response_id: id },
      }) + "\n",
    );
  }
  async function wait() {
    for (let i = 0; i < 100; i++) {
      if (!Object.keys(state().running).length) return;
      await delay(30);
    }
    assert.fail("workers did not settle");
  }
  return { dir, dbPath, runs, role, call, response, state, wait };
}
const wake = (key) =>
  JSON.stringify({
    ok: false,
    status: "violation",
    wake: true,
    key,
    instruction: "read the file",
  });
test("repetition, stale eligibility, three failures, probation and owner", () => {
  const l = new ToolLock();
  const repeat = () => l.noteToolCall("Bash", "a", false);
  const lock = () =>
    applyToolLockVerdict(
      l,
      "locker",
      { ok: false, action: "lock" },
      3,
      () => {},
    );
  repeat();
  repeat();
  assert.equal(lock(), false);
  repeat();
  assert.equal(lock(), true);
  for (let i = 0; i < 3; i++) {
    l.noteToolCall("Bash", "a", true);
    l.noteTextTurn();
    l.noteUnlockFailed();
  }
  assert.equal(l.snapshot().escalated, true);
  assert(l.blocked());
  l.noteTextTurn();
  l.unlock();
  assert.equal(l.snapshot().probationLeft, 5);
  repeat();
  repeat();
  repeat();
  assert(l.blocked());
  l.clearForOwner();
  assert(!l.blocked());
  assert(!l.eligible());
});
test("cadence, parallel tools, duplicate hook, compact, skip, independent stops", async (t) => {
  const { call, role, response, state, runs, wait } = setup(t);
  for (const [name, n] of [
    ["goal", 3],
    ["intent", 5],
  ])
    role(name, { every_n_turns: n, every_n_agent_ends: n });
  role("off", { enabled: false });
  role("muted", { skip_when_env: "MUTE" });
  const invoke = (k, id) => call(k, id, {}, { MUTE: "1" });
  for (let i = 1; i <= 15; i++) {
    response(i);
    invoke("PostToolUse", i);
    if (i === 2) {
      invoke("PostToolUse", i);
      invoke("PostToolUse", 99);
      call("SessionStart", 0, { source: "compact" });
    }
    if (i % 3 === 0 || i % 5 === 0) await wait();
  }
  assert.equal(state().turn, 15);
  assert.deepEqual(fs.readdirSync(runs).sort(), [
    "turn-003-goal",
    "turn-005-intent",
    "turn-006-goal",
    "turn-009-goal",
    "turn-010-intent",
    "turn-012-goal",
    "turn-015-goal",
    "turn-015-intent",
  ]);
  for (let i = 1; i <= 3; i++) {
    call("UserPromptSubmit", i);
    response(i + 15);
    invoke("Stop", i);
  }
  assert.deepEqual(
    fs
      .readdirSync(runs)
      .filter((n) => n.startsWith("agent"))
      .sort(),
    ["agent-end-0001-goal", "agent-end-0001-intent", "agent-end-0003-goal"],
  );
});
test("busy working review followed by final, parallel delivery, writer, limits and resets", async (t) => {
  const { call, role, response, runs, state } = setup(t);
  role("intent");
  role("goal");
  role("writer", { deliver_verdict: false, on_turn_end: false });
  response(1);
  call("PostToolUse", 1, {}, { WAIT: "400" });
  function stop(n, key) {
    response(n);
    return call("Stop", n, { stop_hook_active: n > 2 }, { VERDICT: wake(key) });
  }
  const first = stop(2, "Do  IT");
  assert.equal(first.decision, "block");
  assert.match(first.reason, /auditor:goal/);
  assert.match(first.reason, /auditor:intent/);
  assert.doesNotMatch(first.reason, /writer/);
  assert.equal(fs.readdirSync(runs).length, 5);
  assert.deepEqual(call("Stop", 2), {});
  assert.deepEqual(stop(3, "do it"), {});
  assert.equal(state().unanswered, 2);
  call("UserPromptSubmit", 4);
  assert.equal(stop(4, "a").decision, "block");
  assert.equal(stop(5, "b").decision, "block");
  assert.deepEqual(stop(6, "c"), {});
  assert.equal(state().unanswered, 4);
});
test("late result detached on owner prompt, interrupt and invalid end", async (t) => {
  const { role, response, call, state, wait } = setup(t);
  role("goal");
  response(1);
  call("PostToolUse", 1, {}, { WAIT: "300", VERDICT: wake("stale") });
  call("UserPromptSubmit", 2);
  await wait();
  assert.deepEqual(state().pending, []);
  call("Interrupt", 2);
  assert(state().closed);
  call("UserPromptSubmit", 3);
  response(3);
  assert.deepEqual(call("Stop", 3, { aborted: true }), {});
  assert.equal(state().turn, 1);
});
test("guards and abandoned reservation", (t) => {
  const { dbPath, role, call, response } = setup(t);
  role("goal");
  response(1);
  for (const k of ["PI_AUDITOR", "OMO_AUDITOR", "PI_COMPACTION_SUMMARIZER"])
    call("Stop", 1, {}, { [k]: "1" });
  call("Stop", 1, { agent_id: "child" });
  assert(!fs.existsSync(dbPath));
  call("SessionStart", 1, { source: "startup" });
  const db = new DatabaseSync(dbPath, { timeout: 2000 });
  db.exec(
    `UPDATE sessions SET body=json_set(body,'$.running',json('{"goal":{"pid":2147483647,"id":"old"},"intent":{"reserved":1,"id":"old"}}'))`,
  );
  db.close();
  assert.equal(call("Stop", 1, {}, { VERDICT: wake("new") }).decision, "block");
});
test("locker revision, blocked tools, owner unlock and action reset", async (t) => {
  const { call, role, response, state, wait } = setup(t);
  role("locker", { every_n_turns: 3 });
  const verdict = JSON.stringify({
    ok: false,
    action: "lock",
    instruction: "change approach",
  });
  function tool(i, name = "Bash") {
    response(i);
    call("PreToolUse", i, { tool_name: name });
    call(
      "PostToolUse",
      i,
      { tool_name: name },
      { WAIT: "200", VERDICT: verdict },
    );
  }
  tool(1);
  tool(2);
  tool(3);
  tool(4, "Read");
  await wait();
  assert.equal(state().lock.state, "FREE");
  assert.deepEqual(state().pending, []);
  tool(5);
  tool(6);
  await wait();
  assert.equal(
    call("PreToolUse", 7).hookSpecificOutput.permissionDecision,
    "deny",
  );
  call("UserPromptSubmit", 8);
  assert.deepEqual(call("PreToolUse", 8), {});
  assert.equal(state().lock.state, "FREE");
  role("intent");
  tool(9);
  await wait();
  response(10);
  call("PostToolUse", 10, {}, { VERDICT: wake("fix") });
  await wait();
  assert.equal(state().unanswered, 0);
  assert.match(
    call("PostToolUse", "10b").hookSpecificOutput.additionalContext,
    /read the file/,
  );
  assert.equal(state().unanswered, 1);
  call("PreToolUse", 11);
  assert.equal(state().unanswered, 0);
});
test("streamed calls before and after the usage record are one turn", (t) => {
  const { dir, call, response, state } = setup(t);
  const tool = (id) =>
    fs.appendFileSync(
      join(dir, "rollout"),
      JSON.stringify({
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: id },
      }) + "\n",
    );
  tool("call_10");
  call("PostToolUse", 1);
  tool("call_11");
  response("resp1");
  call("PostToolUse", 2);
  assert.equal(state().turn, 1);
  tool("call_20");
  response("resp2");
  call("PostToolUse", 3);
  assert.equal(state().turn, 2);
});
test("a passing final audit retires its obsolete working intervention", async (t) => {
  const { role, response, call, state, wait } = setup(t);
  role("goal");
  response(1);
  call("PostToolUse", 1, {}, { VERDICT: wake("missed-file") });
  await wait();
  assert.equal(state().pending.length, 1);
  response(2);
  const pass = JSON.stringify({ ok: true, status: "pass", wake: false });
  assert.deepEqual(call("Stop", 2, {}, { VERDICT: pass }), {});
  assert.equal(state().unanswered, 0);
  assert.deepEqual(state().keys, []);
});
test("missing usage and phase still separate tool results and final answer", async (t) => {
  const { dir, call, role, state, wait, runs } = setup(t);
  role("goal", { every_n_turns: 3 });
  const append = (payload) =>
    fs.appendFileSync(
      join(dir, "rollout"),
      JSON.stringify({ type: "response_item", payload }) + "\n",
    );
  for (let i = 1; i <= 4; i++) {
    append({ type: "function_call", call_id: "call_" + i });
    call("PostToolUse", i);
    append({
      type: "function_call_output",
      call_id: "call_" + i,
      output: "done",
    });
    await wait();
  }
  append({
    type: "message",
    role: "assistant",
    id: "final",
    content: [{ text: "done" }],
  });
  call("Stop", 5);
  assert.equal(state().turn, 5);
  assert.deepEqual(fs.readdirSync(runs).sort(), [
    "agent-end-0001-goal",
    "turn-003-goal",
  ]);
});
test("explicit final wake=false supersedes a pending reminder even for violation", async (t) => {
  const { role, response, call, state, wait } = setup(t);
  role("goal");
  response(1);
  call("PostToolUse", 1, {}, { VERDICT: wake("missed-file") });
  await wait();
  assert.equal(state().pending.length, 1);
  response(2);
  const quiet = JSON.stringify({
    ok: false,
    status: "violation",
    wake: false,
    report: "already fixed",
  });
  assert.deepEqual(call("Stop", 2, {}, { VERDICT: quiet }), {});
  assert.equal(state().unanswered, 0);
});
test("text-only sessions sweep expired snapshots on Stop when due", (t) => {
  const { call, role, response, runs } = setup(t);
  role("goal");
  call("SessionStart", 0);
  response(1);
  call("Stop", 1);
  const old = join(runs, "agent-end-0001-goal");
  const past = new Date(Date.now() - 3 * 3600000);
  fs.utimesSync(join(old, ".complete"), past, past);
  fs.utimesSync(join(runs, "..", ".sweep"), past, past);
  call("UserPromptSubmit", 2);
  response(2);
  call("Stop", 2);
  assert.equal(fs.existsSync(old), false);
  assert.ok(fs.existsSync(join(runs, "agent-end-0002-goal", ".complete")));
});
test("worker death stops the active Pi before reusing its slot", async (t) => {
  const { dir, runs, call, role, response, state, wait } = setup(t);
  role("goal");
  const marker = join(dir, "started");
  const bin = join(dir, "pi");
  fs.writeFileSync(
    bin,
    fs
      .readFileSync(bin, "utf8")
      .replace(
        "const file=",
        "require('node:fs').writeFileSync(" +
          JSON.stringify(marker) +
          ", String(process.pid));const file=",
      ),
  );
  response(1);
  call("PostToolUse", 1, {}, { WAIT: "5000" });
  for (let i = 0; i < 80 && !fs.existsSync(marker); i++) await delay(25);
  const pid = Number(fs.readFileSync(marker, "utf8"));
  const old = state().running.goal;
  process.kill(old.pid, "SIGKILL");
  const stopped = () => {
    try {
      return fs.readFileSync("/proc/" + pid + "/stat", "utf8").includes(") Z ");
    } catch (e) {
      if (e.code === "ENOENT") return true;
      throw e;
    }
  };
  response(2);
  call("PostToolUse", 2);
  assert.ok(stopped() || state().running.goal?.id === old.id);
  for (let i = 0; i < 80 && !stopped(); i++) await delay(25);
  assert.ok(stopped());
  response(3);
  call("PostToolUse", 3);
  await wait();
  assert.ok(fs.existsSync(join(runs, "turn-001-goal", ".complete")));
  assert.ok(fs.existsSync(join(runs, "turn-003-goal", "verdict.json")));
});
test("missing wrapper reports a launch failure without a verdict", (t) => {
  const { dir, runs, role, call, response } = setup(t);
  role("goal", { wrapper: join(dir, "missing-wrapper") });
  response(1);
  assert.deepEqual(call("Stop", 1), {});
  assert.match(
    fs.readFileSync(join(dir, "audits", "auditors.log"), "utf8"),
    /spawn failed: .*missing-wrapper.*ENOENT/,
  );
  assert.ok(!fs.existsSync(join(runs, "agent-end-0001-goal", "verdict.json")));
});
