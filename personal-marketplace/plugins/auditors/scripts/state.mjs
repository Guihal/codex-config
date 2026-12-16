import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { home, appendAuditorLog as log } from "./artifacts.mjs";
import { ToolLock } from "./tool-lock.mjs";
import { drain } from "./delivery.mjs";

function ensureActor(s, actor) {
  if (!actor) return;
  s.actor = {
    parentSessionId: actor.parentSessionId ?? null,
    agentId: actor.agentId ?? null,
    agentType: actor.agentType ?? null,
  };
}

export function reset(s, turnId, session = false, actor = null) {
  drain(s, "reset", "session or owner changed");
  if (s.lock.blocked())
    log("tool-lock: cleared by owner message or session replacement");
  s.lock.clearForOwner();
  ensureActor(s, actor);
  Object.assign(s, {
    generation: randomUUID(),
    turnId,
    closed: false,
    events: [],
    lastBlockSignature: null,
  });
  delete s.keys;
  delete s.unanswered;
  delete s.blocks;
  if (session) Object.assign(s, { turn: 0, ends: {} });
}

// A later event with a genuinely new Codex turn_id reopens the same actor.
// The old generation stays harmless: its late settlements are discarded and
// cannot remove a newly reserved slot.
export function reopenTurn(s, turnId, actor = null) {
  drain(s, "reopen", "new turn superseded earlier delivery");
  if (s.lock.blocked()) log("tool-lock: cleared by new turn");
  s.lock.clearForOwner();
  ensureActor(s, actor);
  Object.assign(s, {
    generation: randomUUID(),
    turnId,
    closed: false,
    events: [],
    lastBlockSignature: null,
  });
  delete s.keys;
  delete s.unanswered;
  delete s.blocks;
}

function initial() {
  const s = { running: {}, pending: [], lock: new ToolLock() };
  reset(s, null, true);
  return s;
}
function alive(pid) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const end = stat.lastIndexOf(")");
    const state = end < 0 ? "" : stat.slice(end + 2, end + 3);
    return state !== "Z" && state !== "X";
  } catch (e) {
    if (e.code === "ENOENT") return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== "ESRCH";
  }
}
export function recover(s) {
  for (const [role, r] of Object.entries(s.running)) {
    if (r.pid ? alive(r.pid) : r.reserved + 10000 > Date.now()) continue;
    if (r.guard && alive(r.guard)) continue;
    delete s.running[role];
    log("[auditor:" + role + "] abandoned worker " + r.id);
  }
}

export function transact(id, fn) {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id ?? ""))
    throw Error("invalid session id");
  process.umask(0o077);
  const path = join(home, "auditor-state.sqlite");
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077))
    throw Error("unsafe state file");
  const db = new DatabaseSync(path, { timeout: 2000 });
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, body TEXT, updated INTEGER); BEGIN IMMEDIATE",
    );
    const row = db.prepare("SELECT body FROM sessions WHERE id=?").get(id);
    const s = row ? JSON.parse(row.body) : initial();
    if (row) {
      delete s.keys;
      delete s.unanswered;
      delete s.blocks;
      s.lock = new ToolLock(s.lock);
    }
    const result = fn(s);
    const body = JSON.stringify(s);
    if (row?.body !== body)
      db.prepare("INSERT OR REPLACE INTO sessions VALUES(?,?,?)").run(
        id,
        body,
        Date.now(),
      );
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
