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
const fs=require('node:fs')
if(process.env.META)fs.appendFileSync(process.env.META,JSON.stringify({pid:process.pid,wait:Number(process.env.WAIT||0),parent:process.env.OMO_AUDITOR_PARENT_SESSION_ID||null})+'\\n')
const file=process.argv[process.argv.indexOf('--session')+1]
const verdict=process.env.VERDICT||'{"ok":true}'
setTimeout(()=>fs.writeFileSync(file,JSON.stringify({type:'message',message:{role:'assistant',content:verdict,stopReason:'stop'}})+'\\n'),Number(process.env.WAIT||0))
`,
    { mode: 0o700 },
  );
  const dbPath = join(dir, "auditor-state.sqlite");
  const runs = join(dir, "audits", "root");
  function state(id = "root") {
    const db = new DatabaseSync(dbPath, { timeout: 2000 });
    try {
      const row = db.prepare("select body from sessions where id=?").get(id);
      return row ? JSON.parse(row.body) : null;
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
    responseTo(journal, id);
  }
  function responseTo(path, id) {
    fs.appendFileSync(
      path,
      JSON.stringify({
        type: "token_usage_record",
        payload: { response_id: id },
      }) + "\n",
    );
  }
  async function wait(id = "root") {
    for (let i = 0; i < 100; i++) {
      const current = state(id);
      if (!current || !Object.keys(current.running).length) return;
      await delay(30);
    }
    assert.fail("workers did not settle");
  }
  return { dir, dbPath, runs, role, call, response, responseTo, state, wait };
}
const wake = (key) =>
  JSON.stringify({
    ok: false,
    status: "violation",
    wake: true,
    key,
    instruction: "read the file",
  });
function pidAlive(pid) {
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    const end = stat.lastIndexOf(")");
    const state = end < 0 ? "" : stat.slice(end + 2, end + 3);
    return state !== "Z" && state !== "X";
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}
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
test("busy working review followed by final, exact repeat guard and no key/count suppression", async (t) => {
  const { dir, call, role, response, runs, state } = setup(t);
  role("intent");
  role("goal");
  role("writer", { deliver_verdict: false, on_turn_end: false });
  response(1);
  call("PostToolUse", 1, {}, { WAIT: "400" });
  function stop(n, key) {
    response(n);
    return call("Stop", n, {}, { VERDICT: wake(key) });
  }
  const first = call(
    "Stop",
    2,
    { stop_hook_active: false },
    { VERDICT: wake("Do  IT") },
  );
  assert.equal(first.decision, "block");
  assert.match(first.reason, /auditor:goal/);
  assert.match(first.reason, /auditor:intent/);
  assert.doesNotMatch(first.reason, /writer/);
  for (const name of ["goal", "intent", "writer"])
    assert.ok(
      fs.existsSync(join(runs, "agent-end-0001-" + name)),
      "missing final audit for " + name,
    );
  response(2);
  const changed = call(
    "Stop",
    2,
    { stop_hook_active: true, last_assistant_message: "revised final" },
    { VERDICT: wake("Do IT") },
  );
  assert.equal(changed.decision, "block");
  const journal = join(dir, "rollout");
  fs.appendFileSync(
    journal,
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "new-evidence",
        output: "distinguishing tool output",
      },
    }) + "\n",
  );
  response(3);
  const newEvidence = call(
    "Stop",
    2,
    { stop_hook_active: true, last_assistant_message: "revised final" },
    { VERDICT: wake("Do IT") },
  );
  assert.equal(newEvidence.decision, "block");
  const beforeExact = fs.readdirSync(runs).length;
  assert.deepEqual(
    call("Stop", 2, {
      stop_hook_active: true,
      last_assistant_message: "revised final",
    }),
    {},
  );
  assert.equal(fs.readdirSync(runs).length, beforeExact);
  for (let i = 0; i < 5; i++) {
    response(10 + i);
    const result = call(
      "Stop",
      10 + i,
      {
        turn_id: "turn-2",
        stop_hook_active: true,
        last_assistant_message: "attempt " + i,
      },
      { VERDICT: wake("same-key") },
    );
    assert.equal(result.decision, "block");
    assert.match(result.reason, /read the file/);
  }
  const finalState = state();
  for (const field of ["keys", "unanswered", "blocks"])
    assert.equal(field in finalState, false, field);
  assert.match(finalState.lastBlockSignature.evidenceId, /^evidence-/);
  assert.equal(finalState.lastBlockSignature.finalTextHash.length, 64);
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
  assert.equal(state().pending.length, 1);
  assert.equal("unanswered" in state(), false);
  assert.match(
    call("PostToolUse", "10b").hookSpecificOutput.additionalContext,
    /read the file/,
  );
  assert.deepEqual(state().pending, []);
  call("PreToolUse", 11);
  assert.deepEqual(state().pending, []);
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
  assert.deepEqual(state().pending, []);
  assert.equal(state().lastBlockSignature, null);
  for (const field of ["keys", "unanswered", "blocks"])
    assert.equal(field in state(), false, field);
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
  assert.deepEqual(state().pending, []);
  assert.equal("unanswered" in state(), false);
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
  assert.ok(fs.existsSync(marker), "fake Pi did not start");
  const pid = Number(fs.readFileSync(marker, "utf8"));
  const old = state().running.goal;
  assert.ok(Number.isSafeInteger(old?.pid));
  assert.ok(Number.isSafeInteger(old?.guard));
  const alive = (candidate) => {
    try {
      const stat = fs.readFileSync("/proc/" + candidate + "/stat", "utf8");
      const end = stat.lastIndexOf(")");
      const stateChar = end < 0 ? "" : stat.slice(end + 2, end + 3);
      return stateChar !== "Z" && stateChar !== "X";
    } catch (e) {
      if (e.code === "ENOENT") return false;
      throw e;
    }
  };
  process.kill(old.pid, "SIGKILL");
  for (let i = 0; i < 160 && (alive(pid) || alive(old.guard)); i++)
    await delay(25);
  assert.equal(alive(pid), false, "fake Pi survived worker death");
  assert.equal(alive(old.guard), false, "guard survived worker death");
  response(2);
  call("PostToolUse", 2);
  await wait();
  assert.ok(fs.existsSync(join(runs, "turn-002-goal", "verdict.json")));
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

test("busy project rules reviewer checks the final response and delivers its finding", async (t) => {
  const { call, role, response, runs } = setup(t);
  role("rules");
  response(1);
  call("PostToolUse", 1, {}, { WAIT: "400" });
  response(2);
  const end = call("Stop", 2, {}, { VERDICT: wake("project-rule") });
  assert.equal(end.decision, "block");
  assert.match(end.reason, /auditor:rules/);
  assert.ok(fs.existsSync(join(runs, "agent-end-0001-rules", "verdict.json")));
});

test("result role is structured and delivers its finding as additional context", async (t) => {
  const { call, role, response, state, wait } = setup(t);
  role("result");
  response(1);
  call("PostToolUse", 1, {}, { VERDICT: wake("result-gap") });
  await wait();
  assert.equal(state().pending.length, 1);
  const delivered = call("PostToolUse", "1b");
  assert.match(
    delivered.hookSpecificOutput.additionalContext,
    /auditor:result[\s\S]*read the file/,
  );
  assert.deepEqual(state().pending, []);
});

test("subagent lifecycle isolates actors and uses only the child transcript", async (t) => {
  const { dir, role, call, responseTo, state, wait } = setup(t);
  role("goal");
  const rootJournal = join(dir, "rollout");
  const childJournal = join(dir, "child-rollout");
  const rootOwner = "ROOT-ONLY-OWNER-WORDS";
  const childAssignment = "CHILD-DELEGATED-ASSIGNMENT";
  fs.writeFileSync(
    rootJournal,
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ text: rootOwner }],
      },
    }) + "\n",
  );
  fs.writeFileSync(
    childJournal,
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ text: childAssignment }],
      },
    }) + "\n",
  );
  call("SessionStart", 0, { source: "startup" });
  const rootBefore = JSON.stringify(state("root"));
  call("SubagentStart", 0, {
    agent_id: "a1",
    agent_type: "worker",
    transcript_path: childJournal,
    turn_id: "ct",
  });
  const childKey = "root--agent--a1";
  const meta = join(dir, "child-meta");
  responseTo(childJournal, 1);
  call(
    "PostToolUse",
    1,
    {
      agent_id: "a1",
      agent_type: "worker",
      transcript_path: childJournal,
      turn_id: "ct",
    },
    { VERDICT: wake("child-context"), META: meta },
  );
  await wait(childKey);
  const childRuns = join(dir, "audits", childKey);
  const firstDir = join(childRuns, "turn-001-goal");
  assert.ok(fs.existsSync(join(firstDir, "verdict.json")));
  assert.match(
    fs.readFileSync(join(firstDir, "delegated-assignment.md"), "utf8"),
    new RegExp(childAssignment),
  );
  assert.doesNotMatch(
    fs.readFileSync(join(firstDir, "delegated-assignment.md"), "utf8"),
    new RegExp(rootOwner),
  );
  const run = JSON.parse(fs.readFileSync(join(firstDir, "run.json"), "utf8"));
  assert.equal(run.sessionId, childKey);
  assert.equal(run.parentSessionId, "root");
  assert.equal(run.agentId, "a1");
  assert.equal(run.agentType, "worker");
  const metaLine = JSON.parse(fs.readFileSync(meta, "utf8").trim().split("\n")[0]);
  assert.equal(metaLine.parent, "root");
  const delivered = call("PostToolUse", "1b", {
    agent_id: "a1",
    agent_type: "worker",
    transcript_path: childJournal,
    turn_id: "ct",
  });
  assert.match(delivered.hookSpecificOutput.additionalContext, /read the file/);
  assert.equal(JSON.stringify(state("root")), rootBefore);
  assert.equal(fs.existsSync(join(dir, "audits", "root")), false);

  const missing = call(
    "SubagentStop",
    2,
    {
      agent_id: "a2",
      agent_type: "worker",
      transcript_path: rootJournal,
      turn_id: "ct2",
      last_assistant_message: "done",
    },
    { VERDICT: wake("must-not-deliver") },
  );
  assert.deepEqual(missing, {});
  assert.equal(fs.existsSync(join(dir, "audits", "root--agent--a2")), false);
  assert.equal(JSON.stringify(state("root")), rootBefore);

  responseTo(childJournal, 2);
  const final = call(
    "SubagentStop",
    2,
    {
      agent_id: "a1",
      agent_type: "worker",
      transcript_path: rootJournal,
      agent_transcript_path: childJournal,
      turn_id: "ct",
      last_assistant_message: "child final",
    },
    { VERDICT: wake("child-final") },
  );
  assert.equal(final.decision, "block");
  const finalDir = join(childRuns, "agent-end-0001-goal");
  assert.ok(fs.existsSync(join(finalDir, "verdict.json")));
  const finalDelegated = fs.readFileSync(
    join(finalDir, "delegated-assignment.md"),
    "utf8",
  );
  assert.match(finalDelegated, new RegExp(childAssignment));
  assert.doesNotMatch(finalDelegated, new RegExp(rootOwner));
  assert.equal(JSON.stringify(state("root")), rootBefore);
});

test("stop continuation re-audits changed result and new evidence but guards exact repeats", async (t) => {
  const { dir, role, call, response, state, runs } = setup(t);
  role("goal");
  const journal = join(dir, "rollout");
  fs.appendFileSync(
    journal,
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ text: "owner goal" }],
      },
    }) + "\n",
  );
  response(1);
  const first = call(
    "Stop",
    1,
    { stop_hook_active: false, last_assistant_message: "first final" },
    { VERDICT: wake("same-key") },
  );
  assert.equal(first.decision, "block");
  response(2);
  const changed = call(
    "Stop",
    2,
    { stop_hook_active: true, last_assistant_message: "changed final" },
    { VERDICT: wake("same-key") },
  );
  assert.equal(changed.decision, "block");
  fs.appendFileSync(
    journal,
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: "evidence-1",
        output: "new observed output",
      },
    }) + "\n",
  );
  response(3);
  const newEvidence = call(
    "Stop",
    3,
    { stop_hook_active: true, last_assistant_message: "changed final" },
    { VERDICT: wake("same-key") },
  );
  assert.equal(newEvidence.decision, "block");
  const beforeExact = fs.readdirSync(runs).length;
  assert.deepEqual(
    call("Stop", 3, {
      stop_hook_active: true,
      last_assistant_message: "changed final",
    }),
    {},
  );
  assert.equal(fs.readdirSync(runs).length, beforeExact);
  assert.equal(state().closed, true);
  response(4);
  const reopened = call(
    "Stop",
    4,
    {
      turn_id: "t2",
      stop_hook_active: false,
      last_assistant_message: "new turn final",
    },
    { VERDICT: wake("same-key") },
  );
  assert.equal(reopened.decision, "block");
  assert.equal(state().turnId, "t2");
  assert.equal(state().closed, false);
});

test("Stop cancels a blocking periodic worker before the final wave", async (t) => {
  const { dir, role, call, response, state } = setup(t);
  role("goal", { every_n_turns: 1, on_agent_end: true });
  const meta = join(dir, "meta.jsonl");
  response(1);
  call(
    "PostToolUse",
    1,
    {},
    { WAIT: "5000", VERDICT: wake("periodic"), META: meta },
  );
  for (let i = 0; i < 120; i++) {
    if (fs.existsSync(meta) && state().running.goal?.guard) break;
    await delay(25);
  }
  assert.ok(fs.existsSync(meta), "periodic worker did not start");
  const old = state().running.goal;
  assert.ok(Number.isSafeInteger(old?.pid) && Number.isSafeInteger(old?.guard));
  const periodicPid = JSON.parse(
    fs.readFileSync(meta, "utf8").trim().split("\n")[0],
  ).pid;
  response(2);
  const started = Date.now();
  const final = call(
    "Stop",
    2,
    {},
    {
      VERDICT: JSON.stringify({
        ok: false,
        status: "violation",
        wake: true,
        key: "final-key",
        instruction: "final audit instruction",
      }),
      META: meta,
    },
  );
  assert.ok(Date.now() - started < 5000);
  assert.equal(final.decision, "block");
  assert.match(final.reason, /final audit instruction/);
  assert.equal(pidAlive(periodicPid), false);
  assert.equal(pidAlive(old.pid), false);
  assert.equal(pidAlive(old.guard), false);
  assert.deepEqual(state().running, {});
});
