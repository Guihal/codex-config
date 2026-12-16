import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import {
  openSync,
  closeSync,
  readSync,
  fstatSync,
  readFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfigs, sweep, appendAuditorLog as log } from "./audit.mjs";
import { skipReasonForEnv } from "./config.mjs";
import { transact, recover, reset, reopenTurn } from "./state.mjs";
import { drain } from "./delivery.mjs";

const TAIL_BYTES = 1024 * 1024;
const FINAL_WAIT_MS = 900000;
const GROUP_WAIT_MS = 2000;
const ACTOR_ID = /^[A-Za-z0-9_-]{1,200}$/;

function hash(value, length = 32) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, length);
}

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

export function actorOf(event) {
  const parentSessionId =
    typeof event.session_id === "string" ? event.session_id : "";
  const rawAgentId =
    event.agent_id != null
      ? String(event.agent_id)
      : event.agent_type != null
        ? String(event.agent_type)
        : "";
  const agentType =
    event.agent_type != null ? String(event.agent_type) : null;
  const isChild = Boolean(rawAgentId || agentType);
  if (!isChild) {
    if (!ACTOR_ID.test(parentSessionId)) throw Error("invalid root session id");
    return {
      sessionId: parentSessionId,
      parentSessionId,
      agentId: null,
      agentType: null,
      isChild: false,
    };
  }
  const candidate =
    parentSessionId + "--agent--" + (rawAgentId || agentType || "default");
  const sessionId = ACTOR_ID.test(candidate)
    ? candidate
    : "agent-" + hash(JSON.stringify([parentSessionId, rawAgentId, agentType]), 48);
  return {
    sessionId,
    parentSessionId,
    agentId: rawAgentId || agentType,
    agentType,
    isChild: true,
  };
}

function actorMeta(actor) {
  return {
    parentSessionId: actor.parentSessionId,
    agentId: actor.agentId,
    agentType: actor.agentType,
  };
}

export function transcriptPathOf(event) {
  const key = event.hook_event_name;
  if (key === "SubagentStop") {
    return typeof event.agent_transcript_path === "string" &&
      event.agent_transcript_path.trim()
      ? event.agent_transcript_path
      : null;
  }
  return typeof event.transcript_path === "string" &&
    event.transcript_path.trim()
    ? event.transcript_path
    : null;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "string"
        ? part
        : typeof part?.text === "string"
          ? part.text
          : "",
    )
    .join("");
}

function normalizeFinalText(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").trim();
}

function tailRows(buffer, fileSize) {
  let position = 0;
  if (fileSize > buffer.length) {
    const newline = buffer.indexOf(10);
    position = newline < 0 ? buffer.length : newline + 1;
  }
  const rows = [];
  while (position < buffer.length) {
    const newline = buffer.indexOf(10, position);
    const end = newline < 0 ? buffer.length : newline;
    if (end > position) {
      const raw = buffer.subarray(position, end);
      try {
        rows.push({
          row: JSON.parse(raw.toString()),
          offset: fileSize - buffer.length + position,
          raw,
        });
      } catch {
        // A streamed last line may be incomplete; ignore only that line.
      }
    }
    position = newline < 0 ? buffer.length : newline + 1;
  }
  return rows;
}

function isEvidenceRow(row) {
  if (row?.type === "compacted") return true;
  if (row?.type !== "response_item" || !row.payload) return false;
  const payload = row.payload;
  if (
    ["function_call_output", "custom_tool_call_output"].includes(payload.type)
  )
    return true;
  if (payload.type !== "message" || payload.role !== "user") return false;
  const text = contentText(payload.content).trim();
  if (!text) return false;
  return !/^(?:\[hook_prompt\b|\[auditor:|<hook_prompt\b|# AGENTS\.md instructions|<environment_context>|<codex_internal_context|<permissions instructions>|\[rule-(?:token|reminder)\])/i.test(
    text,
  );
}

function lastAssistantText(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const payload = rows[i].row?.payload;
    if (
      rows[i].row?.type === "response_item" &&
      payload?.type === "message" &&
      payload.role === "assistant"
    )
      return contentText(payload.content);
  }
  return "";
}

function responseIdentity(rows, event, fileSize) {
  let firstCall, usage;
  for (let i = rows.length - 1; i >= 0; i--) {
    const { row } = rows[i];
    const payload = row?.payload;
    if (
      row?.type === "response_item" &&
      ["function_call_output", "custom_tool_call_output"].includes(
        payload?.type,
      ) &&
      (firstCall || usage)
    )
      break;
    if (row?.type === "token_usage_record" && payload?.response_id) {
      if (usage || firstCall) break;
      usage = payload.response_id;
      continue;
    }
    if (
      row?.type === "response_item" &&
      ["custom_tool_call", "function_call"].includes(payload?.type)
    )
      firstCall = payload.call_id;
    if (
      row?.type === "response_item" &&
      payload?.role === "assistant" &&
      payload.phase === "final_answer"
    ) {
      if (firstCall) break;
      return "final:" + (payload.id ?? row.ordinal ?? row.timestamp ?? fileSize);
    }
  }
  return firstCall ?? usage ?? event.tool_use_id ?? fileSize;
}

export function snapshot(path, event) {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw Error("invalid transcript");
    const length = Math.min(stat.size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    if (length) readSync(fd, buffer, 0, length, stat.size - length);
    const rows = tailRows(buffer, stat.size);
    const stopEvent = ["Stop", "SubagentStop"].includes(event.hook_event_name);
    const finalRaw =
      stopEvent && typeof event.last_assistant_message === "string"
        ? event.last_assistant_message
        : lastAssistantText(rows);
    const finalTextHash = hash(normalizeFinalText(finalRaw), 64);
    let latestEvidence = null;
    for (const item of rows)
      if (isEvidenceRow(item.row)) latestEvidence = item;
    const evidenceId = latestEvidence
      ? "evidence-" +
        latestEvidence.offset +
        "-" +
        hash(latestEvidence.raw, 16)
      : "evidence-none";
    const id = stopEvent
      ? "stop:" + evidenceId + ":" + finalTextHash
      : responseIdentity(rows, event, stat.size);
    return {
      bytes: stat.size,
      id,
      evidenceId,
      finalTextHash,
      finalText: normalizeFinalText(finalRaw),
    };
  } finally {
    closeSync(fd);
  }
}

function eventFingerprint(key, event, snap) {
  return hash(
    JSON.stringify([
      key,
      event.turn_id ?? null,
      event.tool_use_id ?? null,
      snap.id,
      snap.evidenceId,
      snap.finalTextHash,
      snap.bytes,
    ]),
  );
}

function gate(lock, name) {
  if (lock.blocked())
    return lock.snapshot().state === "ANSWERED" && name === "unlocker";
  return (
    name !== "unlocker" &&
    (name !== "locker" || lock.eligible())
  );
}

function reserveJob(s, cfg, trigger, actor, event, transcriptPath, snap) {
  const runId = randomUUID();
  Object.defineProperty(s.running, cfg.name, {
    value: {
      id: runId,
      generation: s.generation,
      reserved: Date.now(),
      revision: s.lock.approachRevision,
    },
    configurable: true,
    enumerable: true,
  });
  return {
    cfg,
    runId,
    trigger,
    cwd: event.cwd,
    model: event.model,
    sessionId: actor.sessionId,
    parentSessionId: actor.parentSessionId,
    actor: actorMeta(actor),
    transcriptPath,
    transcriptBytes: snap.bytes,
    lock: s.lock.snapshot(),
  };
}

function reservePeriodic(s, actor, event, snap, configs, transcriptPath) {
  const jobs = [];
  if (!snap) return jobs;
  for (const cfg of configs) {
    if (!cfg.enabled || !gate(s.lock, cfg.name)) continue;
    if (!cfg.on_turn_end || s.turn % cfg.every_n_turns !== 0) continue;
    const skip = skipReasonForEnv(cfg, process.env);
    if (skip) {
      log("[auditor:" + cfg.name + "] " + skip);
      continue;
    }
    const current = s.running[cfg.name];
    if (current && current.generation === s.generation) continue;
    const trigger = {
      kind: "turn_end",
      seq: s.turn,
      toolResponse: event.tool_response,
      eventName: event.hook_event_name,
      stopHookActive: Boolean(event.stop_hook_active),
      evidenceId: snap.evidenceId,
      finalTextHash: snap.finalTextHash,
    };
    jobs.push(
      reserveJob(s, cfg, trigger, actor, event, transcriptPath, snap),
    );
  }
  return jobs;
}

function reserveFinal(s, actor, event, snap, configs, transcriptPath) {
  const jobs = [];
  for (const cfg of configs) {
    if (!cfg.enabled || !cfg.on_agent_end || !gate(s.lock, cfg.name)) continue;
    const skip = skipReasonForEnv(cfg, process.env);
    if (skip) {
      log("[auditor:" + cfg.name + "] " + skip);
      continue;
    }
    const seq = (s.ends[cfg.name] ?? 0) + 1;
    Object.defineProperty(s.ends, cfg.name, {
      value: seq,
      configurable: true,
      enumerable: true,
    });
    if (seq !== 1 && seq % cfg.every_n_agent_ends !== 0) continue;
    const current = s.running[cfg.name];
    if (current && current.generation === s.generation) continue;
    const trigger = {
      kind: "agent_end",
      seq,
      finalText: event.last_assistant_message,
      eventName: event.hook_event_name,
      stopHookActive: Boolean(event.stop_hook_active),
      evidenceId: snap.evidenceId,
      finalTextHash: snap.finalTextHash,
    };
    jobs.push(
      reserveJob(s, cfg, trigger, actor, event, transcriptPath, snap),
    );
  }
  return jobs;
}

function cancelFinalWorkers(s, configs) {
  const cancelled = [];
  for (const cfg of configs) {
    if (!cfg.on_agent_end) continue;
    const slot = s.running[cfg.name];
    if (!slot) continue;
    cancelled.push({
      role: cfg.name,
      id: slot.id,
      pid: slot.pid,
      guard: slot.guard,
    });
    delete s.running[cfg.name];
    log(
      "[auditor:" +
        cfg.name +
        "] cancelled superseded working audit " +
        slot.id,
    );
  }
  return cancelled;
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

function alive(pid) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const end = stat.lastIndexOf(")");
    const state = end < 0 ? "" : stat.slice(end + 2, end + 3);
    return state !== "Z" && state !== "X";
  } catch (error) {
    if (error.code === "ENOENT") return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

async function terminate(cancelled) {
  const pids = new Set();
  for (const item of cancelled)
    for (const pid of [item.pid, item.guard])
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid)
        pids.add(pid);
  for (const pid of pids) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  }
  const deadline = Date.now() + GROUP_WAIT_MS;
  while (Date.now() < deadline && [...pids].some(alive)) await delay(25);
  const remaining = [...pids].filter(alive);
  if (remaining.length)
    log("Stop: cancelled worker group still alive: " + remaining.join(","));
}

function seen(s, key) {
  if (s.events.includes(key)) return true;
  s.events.push(key);
  if (s.events.length > 1024) s.events.shift();
  return false;
}

function pre(s, event) {
  const blocked = s.lock.blocked();
  if (!seen(s, "pre:" + event.tool_use_id)) {
    s.lock.noteToolCall(event.tool_name, argsKey(event.tool_input), blocked);
  }
  if (!blocked) return;
  const { state, reason } = s.lock.snapshot();
  log("tool-lock: blocked " + event.tool_name + " state=" + state);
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

function close(s, channel = "Stop") {
  s.closed = true;
  drain(s, channel, "closed or interrupted");
}

function envelope(channel, text) {
  return text
    ? {
        hookSpecificOutput: {
          hookEventName: channel,
          additionalContext: text,
        },
      }
    : {};
}

function invalidStop(event) {
  return (
    !event.last_assistant_message?.trim() ||
    event.aborted ||
    event.error ||
    ["error", "aborted", "length"].includes(event.stop_reason)
  );
}

function handleActorTurn(s, actor, event) {
  if (s.turnId && event.turn_id && s.turnId !== event.turn_id)
    reopenTurn(s, event.turn_id, actorMeta(actor));
  else if (!s.turnId && event.turn_id)
    reset(s, event.turn_id, false, actorMeta(actor));
  return !s.closed;
}

export function handle(s, actor, event, snap, configs) {
  const key = event.hook_event_name;
  if (key === "SessionStart") {
    if (!actor.isChild && event.source !== "compact")
      reset(s, null, true, actorMeta(actor));
    return {};
  }
  if (key === "SubagentStart") {
    if (
      actor.isChild &&
      (!s.turnId ||
        s.turnId !== event.turn_id ||
        s.closed ||
        s.actor?.agentId !== actor.agentId)
    )
      reset(s, event.turn_id, true, actorMeta(actor));
    return {};
  }
  if (key === "UserPromptSubmit") {
    reset(s, event.turn_id, false, actorMeta(actor));
    return {};
  }
  if (key === "Interrupt") {
    close(s, key);
    return {};
  }
  if (!handleActorTurn(s, actor, event)) return {};
  if (key === "PreToolUse") return { output: pre(s, event) };

  const stop = key === "Stop" || key === "SubagentStop";
  if (stop && invalidStop(event)) {
    close(s, key);
    return {};
  }
  if (!snap) {
    log("hook: missing transcript for " + key + " actor=" + actor.sessionId);
    if (stop) close(s, key);
    return {};
  }
  if (stop && event.stop_hook_active) {
    const previous = s.lastBlockSignature;
    if (
      previous &&
      previous.evidenceId === snap.evidenceId &&
      previous.finalTextHash === snap.finalTextHash
    ) {
      close(s, key);
      return {};
    }
  }
  if (seen(s, "event:" + eventFingerprint(key, event, snap))) return {};

  recover(s);
  if (key === "PostToolUse") {
    let jobs = [];
    if (!seen(s, "response:" + snap.id)) {
      s.turn++;
      s.lock.noteTextTurn();
      jobs = reservePeriodic(s, actor, event, snap, configs, event.transcript_path);
    }
    return {
      jobs,
      output: envelope(key, drain(s, key)),
    };
  }

  if (!seen(s, "response:" + snap.id)) {
    s.turn++;
    s.lock.noteTextTurn();
  }
  const cancelled = cancelFinalWorkers(s, configs);
  const jobs = reserveFinal(
    s,
    actor,
    event,
    snap,
    configs,
    transcriptPathOf(event),
  );
  return {
    jobs,
    cancelled,
    finish: { generation: s.generation, jobs, snap, actor },
  };
}

async function finish(actor, event, { generation, jobs, snap }) {
  const deadline = Date.now() + FINAL_WAIT_MS;
  const runningJobs = new Map(jobs.map((job) => [job.cfg.name, job.runId]));
  for (;;) {
    const timedOut = Date.now() >= deadline;
    const outcome = transact(actor.sessionId, (s) => {
      if (s.generation !== generation || s.closed) return { done: {} };
      recover(s);
      let running = false;
      for (const [role, id] of runningJobs)
        if (s.running[role]?.id === id) running = true;
      if (running && !timedOut) return { wait: true };
      const cancelled = [];
      if (running && timedOut) {
        log(event.hook_event_name + ": final wave wait cap reached");
        for (const [role, id] of runningJobs) {
          const slot = s.running[role];
          if (slot?.id !== id) continue;
          cancelled.push({
            role,
            id,
            pid: slot.pid,
            guard: slot.guard,
          });
          delete s.running[role];
        }
      }
      const reason = drain(s, event.hook_event_name);
      if (!reason) {
        close(s, event.hook_event_name);
        return { done: {}, cancelled };
      }
      s.lastBlockSignature = {
        evidenceId: snap.evidenceId,
        finalTextHash: snap.finalTextHash,
      };
      return { done: { decision: "block", reason }, cancelled };
    });
    if (outcome.cancelled?.length) await terminate(outcome.cancelled);
    if (outcome.done) return outcome.done;
    await delay(100);
  }
}

async function main() {
  if (
    ["PI_AUDITOR", "OMO_AUDITOR", "PI_COMPACTION_SUMMARIZER"].some(
      (key) => process.env[key] === "1",
    )
  )
    return;
  process.stdin.setEncoding("utf8");
  let raw = "";
  for await (const part of process.stdin) raw += part;
  const event = JSON.parse(raw);
  const actor = actorOf(event);
  const key = event.hook_event_name;
  if (
    ["SessionStart", "PostToolUse", "SubagentStart", "Stop", "SubagentStop"].includes(
      key,
    )
  )
    sweep({ force: key === "SessionStart" && event.source !== "compact" });
  const selected = transcriptPathOf(event);
  let snap = null;
  if (
    selected &&
    ["PostToolUse", "Stop", "SubagentStop"].includes(key)
  ) {
    try {
      snap = snapshot(selected, event);
    } catch (error) {
      log("hook: transcript unavailable for " + key + ": " + error.message);
    }
  } else if (
    !selected &&
    ["PostToolUse", "Stop", "SubagentStop"].includes(key)
  ) {
    log("hook: missing transcript for " + key + " actor=" + actor.sessionId);
  }
  const configs = snap ? loadConfigs() : [];
  const result = transact(actor.sessionId, (s) =>
    handle(s, actor, event, snap, configs),
  );
  if (result.cancelled?.length) await terminate(result.cancelled);
  result.jobs?.forEach(launch);
  if (result.finish) return finish(actor, event, result.finish);
  return result.output;
}

try {
  console.log(JSON.stringify((await main()) ?? {}));
} catch (error) {
  log("hook: " + error.message);
  console.log("{}");
}
