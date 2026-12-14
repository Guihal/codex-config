import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  roles,
  appendAuditorLog,
  appendAuditNote,
  reserve,
  redact,
} from "./artifacts.mjs";
import { loadAuditorConfigs } from "./config.mjs";
import { prepare } from "./context.mjs";
import { request, execute, result } from "./child-request.mjs";
export { appendAuditorLog, appendAuditNote, sweep } from "./artifacts.mjs";

export function loadConfigs(
  dir = roles,
  onError = (e) => appendAuditorLog(e.message),
) {
  return loadAuditorConfigs(dir, onError);
}
function saveCopy(path, text) {
  try {
    writeFileSync(path, text);
  } catch (e) {
    appendAuditorLog("audit copy: " + e.message);
  }
}
export async function runAudit(input) {
  let dumpDir = null;
  const { cfg } = input;
  try {
    dumpDir = reserve(input);
    const { prompt, lastAssistantText } = await prepare(dumpDir, input);
    const spec = request(dumpDir, input, prompt);
    const { stdout, stderr, error } = await execute(spec);
    if (error?.startsWith("spawn failed:")) throw Error(error);
    saveCopy(
      join(dumpDir, "auditor.log"),
      "--- stdout ---\n" + stdout + "\n--- stderr ---\n" + stderr + "\n",
    );
    if (error) throw Error(error);
    const verdict = await result(spec.session);
    if (!verdict) throw Error("unparseable");
    saveCopy(join(dumpDir, "verdict.json"), JSON.stringify(verdict, null, 2));
    return { dumpDir, verdict, lastAssistantText };
  } catch (e) {
    const error = redact(e.message);
    const reason =
      error === "timeout"
        ? "timed out after " + cfg.timeout_min + " min"
        : error === "unparseable"
          ? "unparseable verdict"
          : error === "output limit exceeded"
            ? "output exceeded the limit"
            : error;
    const msg = "[auditor:" + cfg.name + "] " + reason;
    if (dumpDir && !error.startsWith("spawn failed:")) {
      appendAuditNote(dumpDir, msg);
      try {
        writeFileSync(join(dumpDir, "verdict.json"), JSON.stringify({ error }));
      } catch (err) {
        appendAuditorLog(err.message);
      }
    }
    appendAuditorLog(msg + " (" + dumpDir + ")");
    return { dumpDir, error };
  } finally {
    if (dumpDir)
      try {
        writeFileSync(join(dumpDir, ".complete"), "");
      } catch (e) {
        appendAuditorLog(e.message);
      }
  }
}
