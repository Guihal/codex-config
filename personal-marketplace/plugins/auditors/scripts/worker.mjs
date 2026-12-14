import { fileURLToPath } from "node:url";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { runAudit, appendAuditorLog as log } from "./audit.mjs";
import { transact } from "./state.mjs";
import { settle } from "./delivery.mjs";

try {
  process.stdin.setEncoding("utf8");
  let raw = "";
  for await (const part of process.stdin) raw += part;
  const job = JSON.parse(raw);
  const claimed = transact(job.sessionId, (s) => {
    const slot = s.running[job.cfg.name];
    if (slot?.id !== job.runId || slot.pid) return false;
    slot.pid = process.pid;
    return true;
  });
  if (claimed) {
    const bin =
      process.env.PI_AUDITOR_BIN || join(homedir(), ".local/bin/pi_rust");
    if (!isAbsolute(bin)) throw Error("invalid child path");
    process.env.CODEX_AUDIT_GUARD = JSON.stringify({
      sessionId: job.sessionId,
      name: job.cfg.name,
      runId: job.runId,
      command: job.cfg.wrapper ? [job.cfg.wrapper, bin] : [bin],
      parent: process.pid,
    });
    process.env.PI_AUDITOR_BIN = fileURLToPath(
      new URL("./guard.mjs", import.meta.url),
    );
    const result = await runAudit({
      ...job,
      cfg: { ...job.cfg, wrapper: process.execPath },
    });
    transact(job.sessionId, (s) => settle(s, job, result));
  }
} catch (e) {
  log("worker: " + e.message);
  process.exitCode = 1;
}
