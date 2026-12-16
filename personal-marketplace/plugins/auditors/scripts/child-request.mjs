import { spawn } from "node:child_process";
import { join, basename, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { lstatSync } from "node:fs";
import { roles, redact } from "./artifacts.mjs";
import { records } from "./context.mjs";
import { parseVerdict } from "./verdict.mjs";

export function request(
  dir,
  { cfg, model, cwd, sessionId, parentSessionId, configDir = roles },
  prompt,
) {
  const env = {
    ...process.env,
    PI_AUDITOR: "1",
    OMO_AUDITOR: "1",
    OMO_AUDITOR_PARENT_SESSION_ID: parentSessionId ?? sessionId,
  };
  delete env.PI_COMPACTION_SUMMARIZER;
  const bin = env.PI_AUDITOR_BIN || join(homedir(), ".local", "bin", "pi_rust");
  const selected = cfg.model === "inherit" ? model : cfg.model;
  const system = join(configDir, cfg.prompt_file);
  if (
    !isAbsolute(bin) ||
    !isAbsolute(cwd) ||
    basename(cfg.prompt_file) !== cfg.prompt_file ||
    !lstatSync(system).isFile()
  )
    throw Error("invalid child path");
  const sessions = join(dir, "pi"),
    session = join(sessions, "child.jsonl");
  const args = [
    "-p",
    "--mode",
    "text",
    "--no-mcp",
    "--no-extensions",
    "--no-context-files",
    ...(cfg.skills && !cfg.bare ? [] : ["--no-skills"]),
    ...(cfg.bare
      ? ["--no-tools"]
      : [
          "--no-implicit-tools",
          "--tools",
          "read,grep,find,ls",
          "--add-dir",
          dir,
        ]),
    "--session-dir",
    sessions,
    "--session",
    session,
    ...(selected ? ["--model", selected] : []),
    "--thinking",
    cfg.thinking,
    "--system-prompt",
    system,
    ...(cfg.bare ? [] : [prompt]),
  ];
  if (cfg.wrapper) args.unshift(bin);
  const limit = Number(env.PI_AUDITOR_MAX_OUTPUT_BYTES ?? 1048576);
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw Error("PI_AUDITOR_MAX_OUTPUT_BYTES must be a positive integer");
  return {
    stdin: cfg.bare ? prompt : undefined,
    command: cfg.wrapper || bin,
    args,
    cwd,
    env,
    limit,
    session,
    timeoutMs: cfg.timeout_min * 60000,
  };
}

export function execute({ command, args, cwd, env, limit, timeoutMs, stdin }) {
  return new Promise((resolve) => {
    const guarded = Boolean(env.CODEX_AUDIT_GUARD);
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: [
        stdin ? "pipe" : "ignore",
        "pipe",
        "pipe",
        guarded ? "pipe" : "ignore",
      ],
    });
    let error, grace;
    function kill() {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (e) {
        if (e.code !== "ESRCH") child.kill("SIGKILL");
      }
    }
    function stop(reason) {
      if (error) return;
      error = reason;
      kill();
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      }, 1000);
    }
    function capture(pipe) {
      let bytes = 0;
      const chunks = [];
      pipe.on("data", (chunk) => {
        if (bytes > limit) return;
        chunks.push(chunk.subarray(0, limit - bytes));
        bytes += chunk.length;
        if (bytes > limit) stop("output limit exceeded");
      });
      pipe.on("error", (e) => stop(e.message));
      return () => redact(Buffer.concat(chunks).toString());
    }
    const stdout = capture(child.stdout),
      stderr = capture(child.stderr);
    // Only the group supervisor can write this channel. Pi inherits stdio 0–2.
    const launchError = guarded ? capture(child.stdio[3]) : () => "";
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    function finish(code) {
      clearTimeout(timer);
      clearTimeout(grace);
      const failure = launchError();
      if (failure) error = "spawn failed: " + failure;
      resolve({
        error: error ?? (code === 0 ? null : "exit " + code),
        stdout: stdout(),
        stderr: stderr(),
      });
    }
    child.once("error", (e) => {
      error = "spawn failed: " + e.message;
    });
    if (stdin) {
      child.stdin.once("error", (e) => stop("prompt input: " + e.code));
      child.stdin.end(stdin);
    }
    child.once("exit", kill);
    child.once("close", finish);
  });
}

// Pi's text stream may include tool output. Only a terminal assistant stop
// in this invocation's fresh private transcript can produce a verdict.
export async function result(session) {
  let last;
  for await (const e of records(session)) {
    if (e.type === "message") last = e.message;
    if (e.type === "oversize") last = null;
  }
  if (last?.role !== "assistant" || last.stopReason !== "stop") return null;
  const text =
    typeof last.content === "string"
      ? last.content
      : last.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
  const v = parseVerdict(text);
  if (v)
    for (const k of ["key", "report", "instruction"])
      if (v[k]) v[k] = redact(v[k]);
  return v;
}
