// The detached group leader owns Pi and its descendants. If the worker is
// killed it cannot enforce its timeout, so this group must stop independently.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { writeFileSync } from "node:fs";
import { transact } from "./state.mjs";
import { appendAuditNote } from "./audit.mjs";

const { sessionId, name, runId, command, parent } = JSON.parse(
  process.env.CODEX_AUDIT_GUARD,
);
delete process.env.CODEX_AUDIT_GUARD;
delete process.env.PI_AUDITOR_BIN;
const args = process.argv.slice(2);
const dir = dirname(dirname(args[args.indexOf("--session") + 1]));
const claimed = transact(sessionId, (s) => {
  const slot = s.running[name];
  if (slot?.id !== runId || slot.pid !== parent || slot.guard) return false;
  slot.guard = process.pid;
  return true;
});
function checkParent() {
  if (claimed && process.ppid === parent) return;
  try {
    appendAuditNote(dir, "worker terminated, stopping audit group");
    writeFileSync(join(dir, ".complete"), "", { flag: "wx" });
  } finally {
    process.kill(-process.pid, "SIGKILL");
  }
}
checkParent();
const child = spawn(command[0], [...command.slice(1), ...args], {
  stdio: "inherit",
});
const timer = setInterval(checkParent, 100);
child.once("error", (e) => writeFileSync(3, e.message));
child.once("close", (code) => {
  clearInterval(timer);
  checkParent();
  process.exitCode = code ?? 1;
});
