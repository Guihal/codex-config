import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { openSync, closeSync, readSync, fstatSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfigs, sweep, appendAuditorLog as log } from "./audit.mjs";
import { skipReasonForEnv } from "./config.mjs";
import { transact, recover, reset } from "./state.mjs";
import { drain } from "./delivery.mjs";

function argsKey(input) {
  return createHash("sha256")
    .update(
      JSON.stringify(input ?? {}, (_, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0,
              ),
            )
          : v,
      ),
    )
    .digest("hex");
}

// Parallel tools inside a single exec share the outer response in the rollout.
function snapshot(e) {
  const fd = openSync(e.transcript_path, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw Error("invalid transcript");
    const buf = Buffer.alloc(Math.min(stat.size, 1024 * 1024));
    readSync(fd, buf, 0, buf.length, stat.size - buf.length);
    const lines = buf.toString().trimEnd().split("\n");
    // A streamed response can yield several calls before its usage record.
    // Keep its first call as the identity on both sides of that record.
    let firstCall, usage;
    for (let i = lines.length - 1; i >= 0; i--) {
      let row;
      try {
        row = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const p = row.payload;
      // Providers may omit token usage. A completed tool result still
      // separates the next model response from the preceding calls.
      if (
        row.type === "response_item" &&
        ["function_call_output", "custom_tool_call_output"].includes(p.type) &&
        (firstCall || usage)
      )
        break;
      if (row.type === "token_usage_record" && p.response_id) {
        if (usage || firstCall) break;
        usage = p.response_id;
        continue;
      }
      if (
        row.type === "response_item" &&
        ["custom_tool_call", "function_call"].includes(p.type)
      )
        firstCall = p.call_id;
      if (
        row.type === "response_item" &&
        p.role === "assistant" &&
        (p.phase === "final_answer" || e.hook_event_name === "Stop")
      ) {
        if (firstCall) break;
        return {
          bytes: stat.size,
          id: "final:" + (p.id ?? row.ordinal ?? row.timestamp ?? stat.size),
        };
      }
    }
    return {
      bytes: stat.size,
      id: firstCall ?? usage ?? e.tool_use_id ?? stat.size,
    };
  } finally {
    closeSync(fd);
  }
}

function gate(lock, name) {
  if (lock.blocked())
    return lock.snapshot().state === "ANSWERED" && name === "unlocker";
  return name !== "unlocker" && (name !== "locker" || lock.eligible());
}

function reserve(s, event, snap, configs) {
  const jobs = [];
  const final = event.hook_event_name === "Stop";
  for (const cfg of configs) {
    const name = cfg.name;
    if (!cfg.enabled || !gate(s.lock, name)) continue;
    const periodic = cfg.on_turn_end && s.turn % cfg.every_n_turns === 0;
    const end = final && cfg.on_agent_end;
    if (!end && !periodic) continue;
    const skip = skipReasonForEnv(cfg, process.env);
    if (skip) {
      log("[auditor:" + name + "] " + skip);
      continue;
    }
    if (Object.hasOwn(s.running, name)) continue;
    let trigger;
    if (end) {
      const seq = (Object.hasOwn(s.ends, name) ? s.ends[name] : 0) + 1;
      Object.defineProperty(s.ends, name, {
        value: seq,
        configurable: true,
        enumerable: true,
      });
      if (seq === 1 || seq % cfg.every_n_agent_ends === 0)
        trigger = { kind: "agent_end", seq };
    }
    if (!trigger && !periodic) continue;
    trigger ??= { kind: "turn_end", seq: s.turn };
    if (final) trigger.finalText = event.last_assistant_message;
    else trigger.toolResponse = event.tool_response;
    const runId = randomUUID();
    Object.defineProperty(s.running, name, {
      value: {
        id: runId,
        generation: s.generation,
        reserved: Date.now(),
        revision: s.lock.approachRevision,
      },
      configurable: true,
      enumerable: true,
    });
    jobs.push({
      cfg,
      runId,
      trigger,
      cwd: event.cwd,
      model: event.model,
      sessionId: event.session_id,
      transcriptPath: event.transcript_path,
      transcriptBytes: snap.bytes,
      lock: s.lock.snapshot(),
    });
  }
  return jobs;
}

function launch(job) {
  const fail = (err) => {
    log("worker launch: " + err.message);
    transact(job.sessionId, (s) => {
      if (s.running[job.cfg.name]?.id === job.runId)
        delete s.running[job.cfg.name];
    });
  };
  try {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./worker.mjs", import.meta.url))],
      { detached: true, stdio: ["pipe", "ignore", "ignore"] },
    );
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdin.end(JSON.stringify(job));
    child.unref();
  } catch (err) {
    fail(err);
  }
}

function seen(s, key) {
  if (s.events.includes(key)) return true;
  s.events.push(key);
  if (s.events.length > 1024) s.events.shift();
  return false;
}
function pre(s, e) {
  const blocked = s.lock.blocked();
  if (!seen(s, "pre:" + e.tool_use_id)) {
    s.lock.noteToolCall(e.tool_name, argsKey(e.tool_input), blocked);
    if (!blocked) s.unanswered = 0;
  }
  if (!blocked) return;
  const { state, reason } = s.lock.snapshot();
  log("tool-lock: blocked " + e.tool_name + " state=" + state);
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        "tool-lock: tools locked (" +
        reason +
        "). Answer in text only: name the cause, a different approach or the interfering factor to remove, and the next concrete step.",
    },
  };
}
function close(s) {
  s.closed = true;
  drain(s, "Stop", "closed or interrupted");
}
async function finish(e, { generation, deferred, snap }) {
  const deadline = Date.now() + 915000;
  for (;;) {
    let jobs = [];
    const decision = transact(e.session_id, (s) => {
      if (s.generation !== generation || s.closed) return {};
      recover(s);
      if (deferred.length && Date.now() < deadline) {
        const ready = deferred.filter(
          (cfg) => !Object.hasOwn(s.running, cfg.name),
        );
        deferred = deferred.filter((cfg) => !ready.includes(cfg));
        jobs = reserve(s, e, snap, ready);
      }
      if (
        deferred.length ||
        Object.values(s.running).some((r) => r.generation === generation)
      ) {
        if (Date.now() < deadline) return null;
        log("Stop: worker deadline reached");
      }
      const limited = e.stop_hook_active && s.blocks >= 4;
      const reason = drain(s, "Stop", limited ? "continuation limit" : null);
      if (!reason) {
        close(s);
        return {};
      }
      s.blocks++;
      return { decision: "block", reason };
    });
    jobs.forEach(launch);
    if (decision) return decision;
    await delay(200);
  }
}

function handle(s, e, snap, configs) {
  const k = e.hook_event_name;
  if (k === "SessionStart") {
    if (e.source !== "compact") reset(s, null, true);
    return;
  }
  if (k === "UserPromptSubmit") {
    reset(s, e.turn_id);
    return;
  }
  if (s.closed || (s.turnId && s.turnId !== e.turn_id)) return;
  if (k === "Interrupt") {
    close(s);
    return;
  }
  if (k === "PreToolUse") return { output: pre(s, e) };
  const stop = k === "Stop";
  if (
    stop &&
    (!e.last_assistant_message?.trim() ||
      e.aborted ||
      e.error ||
      ["error", "aborted", "length"].includes(e.stop_reason))
  ) {
    close(s);
    return;
  }
  if (!snap) {
    log("hook: missing transcript for " + k);
    if (stop) close(s);
    return;
  }
  if (seen(s, k + ":" + (stop ? snap.id : e.tool_use_id))) return;
  recover(s);
  // Working audits cannot see a later final answer. Wait for the same role's
  // slot before scheduling its single stopping review.
  const deferred = stop
    ? configs.filter(
        (cfg) =>
          cfg.enabled &&
          cfg.on_agent_end &&
          ["intent", "goal"].includes(cfg.name) &&
          gate(s.lock, cfg.name) &&
          !skipReasonForEnv(cfg, process.env) &&
          Object.hasOwn(s.running, cfg.name),
      )
    : [];
  const jobs = [];
  if (!seen(s, "response:" + snap.id)) {
    s.turn++;
    s.lock.noteTextTurn();
    if (stop) s.lock.noteTextTurn();
    jobs.push(...reserve(s, e, snap, configs));
  }
  if (stop) return { jobs, generation: s.generation, deferred, snap };
  const additionalContext = drain(s, k);
  return {
    jobs,
    output: additionalContext
      ? { hookSpecificOutput: { hookEventName: k, additionalContext } }
      : undefined,
  };
}
async function main() {
  if (
    ["PI_AUDITOR", "OMO_AUDITOR", "PI_COMPACTION_SUMMARIZER"].some(
      (k) => process.env[k] === "1",
    )
  )
    return;
  process.stdin.setEncoding("utf8");
  let raw = "";
  for await (const part of process.stdin) raw += part;
  const e = JSON.parse(raw);
  if (e.agent_id || e.agent_type) return;
  const k = e.hook_event_name;
  if (k === "SessionStart" || k === "PostToolUse" || k === "Stop")
    sweep({ force: k === "SessionStart" && e.source !== "compact" });
  const snap =
    ["PostToolUse", "Stop"].includes(k) && e.transcript_path
      ? snapshot(e)
      : null;
  const configs = snap ? loadConfigs() : [];
  const result = transact(e.session_id, (s) => handle(s, e, snap, configs));
  if (!result) return;
  result.jobs?.forEach(launch);
  if (result.generation) return finish(e, result);
  return result.output;
}
try {
  console.log(JSON.stringify((await main()) ?? {}));
} catch (e) {
  log("hook: " + e.message);
  console.log("{}");
}
