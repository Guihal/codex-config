import fs from "node:fs";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { pickAgentEndDumpSlug } from "./notices.mjs";

export const home = process.env.CODEX_HOME || join(homedir(), ".codex");
export const roles = join(home, "auditors");
const root = join(home, "audits");
export function redact(text) {
  return text
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[private key]",
    )
    .replace(
      /(?:data:[^\s,]{1,120};base64,)?[A-Za-z0-9+/_-]{160,}={0,2}/g,
      "[binary]",
    )
    .replace(
      /\b(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)[\w-]{12,}/g,
      "[secret]",
    )
    .replace(
      /((?:\b|\\[nr])(?:authorization|cookie|set-cookie)[ \t]*:[ \t]*)(?:\[redacted\]|(?:Bearer|Basic|Token)[ \t]+[^\s"'\\,;]+|"(?:\\.|[^"\\])*"|'[^']*'|[^"'\r\n]+)/gi,
      "$1[redacted]",
    )
    .replace(
      /((?:^|\s)(?:-[uU][ \t]*(?=(?:"[^"\r\n]*:|'[^'\r\n]*:|[^\s"'=]*:))|--(?:user|proxy-user)(?:\s+|=))|--(?:password|passwd|secret|token|api[-_]?key)(?:[ \t]+|=)|\b[\w-]*(?:password|passwd|secret(?:[_-]?(?:access[_-]?)?key)?|token|api[_-]?key|authorization|cookie)\b\\*["']?[ \t]*[:=][ \t]*|\bBearer[ \t]+)(?:\\".*?\\"|"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;}]+)/gi,
      "$1[redacted]",
    )
    .replace(/([a-z][a-z0-9+.\-]*:\/\/)[^\s/@]*:[^\s/@]+@/gi, "$1[redacted]@");
}
function privateDir(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid())
    throw Error("unsafe audit directory " + dir);
  if (stat.mode & 0o077) fs.chmodSync(dir, 0o700);
}
function append(file, text) {
  fs.appendFileSync(file, redact(text) + "\n", {
    mode: 0o600,
    flag:
      fs.constants.O_APPEND |
      fs.constants.O_CREAT |
      fs.constants.O_WRONLY |
      fs.constants.O_NOFOLLOW,
  });
}
export function appendAuditorLog(line) {
  try {
    privateDir(root);
    append(join(root, "auditors.log"), new Date().toISOString() + " " + line);
  } catch (e) {
    console.error("auditors log:", e.code);
  }
}
export function appendAuditNote(dir, line) {
  if (dir)
    try {
      append(join(dir, "auditor.log"), "--- note ---\n" + line);
      return;
    } catch {
      /* central fallback */
    }
  appendAuditorLog(line);
}
function runSlug(trigger, name) {
  return trigger.kind === "agent_end"
    ? pickAgentEndDumpSlug(trigger.seq, name)
    : "turn-" + String(trigger.seq).padStart(3, "0") + "-" + name;
}
function ownedRun(path) {
  const file = join(path, "run.json");
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > 4096) return false;
  const { sessionId, role, trigger, seq, owner } = JSON.parse(
    fs.readFileSync(file, "utf8"),
  );
  if (
    owner !== "auditors@personal" ||
    sessionId !== basename(dirname(path)) ||
    typeof role !== "string" ||
    !/^[A-Za-z0-9_-]{1,200}$/.test(role) ||
    !["agent_end", "turn_end"].includes(trigger) ||
    !Number.isSafeInteger(seq) ||
    seq < 0
  )
    return false;
  const slug = runSlug({ kind: trigger, seq }, role);
  const name = basename(path);
  return (
    name === slug ||
    (name.startsWith(slug) &&
      /^-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
        name.slice(slug.length),
      ))
  );
}
export function reserve({ cfg, sessionId, trigger, runId, actor }) {
  for (const id of [sessionId, cfg.name])
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(id))
      throw Error(
        "invalid session id for audit artifacts (want 1..=200 of [A-Za-z0-9_-])",
      );
  if (!Number.isSafeInteger(trigger.seq) || trigger.seq < 0)
    throw Error("invalid trigger sequence");
  privateDir(root);
  const parent = join(root, sessionId);
  privateDir(parent);
  const slug = runSlug(trigger, cfg.name);
  let dir = join(parent, slug);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    dir += "-" + randomUUID();
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  privateDir(join(dir, "pi"));
  fs.writeFileSync(
    join(dir, "run.json"),
    JSON.stringify({
      owner: "auditors@personal",
      seq: trigger.seq,
      sessionId,
      parentSessionId: actor?.parentSessionId ?? sessionId,
      agentId: actor?.agentId ?? null,
      agentType: actor?.agentType ?? null,
      runId,
      role: cfg.name,
      trigger: trigger.kind,
    }),
  );
  return dir;
}
function dirs(path) {
  return fs
    .readdirSync(path, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(path, e.name));
}
function* prior(dir) {
  for (const path of dirs(dirname(dir)).sort()) {
    const file = join(path, "verdict.json");
    try {
      if (fs.lstatSync(file).isFile())
        yield {
          slug: basename(path),
          verdict: JSON.parse(fs.readFileSync(file, "utf8")),
        };
    } catch (e) {
      if (e.code !== "ENOENT")
        appendAuditNote(dir, "prior verdict: " + e.message);
    }
  }
}
export function historyText(dir, history) {
  const lines = [];
  for (const { slug, verdict: v } of history ?? prior(dir)) {
    if (v?.ok !== false || typeof v.instruction !== "string") continue;
    lines.push(
      "- " +
        slug +
        (v.key ? " [" + v.key + "]" : "") +
        ": " +
        v.instruction.replace(/\s+/g, " ").slice(0, 400),
    );
    if (lines.length > 40) lines.shift();
  }
  return lines.length
    ? redact(
        "# Recorded failing audit verdicts from this actor (auditor reports, not user text)\n\nCheck delivery and response in context. A recorded finding alone proves no delivery. Keys correlate repeated gaps and never suppress later delivery; repeat a confirmed finding when new evidence or a changed final answer leaves it unresolved.\n\n" +
          lines.join("\n") +
          "\n",
      )
    : "";
}
export function sweep({ now = Date.now(), force = false } = {}) {
  let runDirs = 0,
    sessionDirs = 0;
  try {
    privateDir(root);
    const stamp = join(root, ".sweep");
    if (
      !force &&
      fs.lstatSync(stamp, { throwIfNoEntry: false })?.mtimeMs > now - 3600000
    )
      return { runDirs, sessionDirs };
    append(stamp, String(now));
    for (const parent of dirs(root)) {
      const before = runDirs;
      for (const path of dirs(parent)) {
        try {
          const done = fs.lstatSync(join(path, ".complete"), {
            throwIfNoEntry: false,
          });
          if (
            !done?.isFile() ||
            done.mtimeMs >= now - 7200000 ||
            !ownedRun(path)
          )
            continue;
          fs.rmSync(path, { recursive: true });
          runDirs++;
        } catch (e) {
          if (e.code !== "ENOENT") appendAuditorLog("sweep: " + e.message);
        }
      }
      if (before === runDirs) continue;
      try {
        fs.rmdirSync(parent);
        sessionDirs++;
      } catch (e) {
        if (!["ENOENT", "ENOTEMPTY"].includes(e.code)) throw e;
      }
    }
  } catch (e) {
    appendAuditorLog("sweep: " + e.message);
  }
  return { runDirs, sessionDirs };
}
