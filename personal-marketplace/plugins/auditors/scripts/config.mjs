// Follow the parent provider/model instead of a hardcoded one.
export const MODEL_INHERIT = "inherit";

export class ConfigParseError extends Error {
  constructor(file, reason) {
    super(file + ": " + reason);
    this.name = "ConfigParseError";
    this.file = file;
    this.reason = reason;
  }
}

export const isObject = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const ALLOWED_FIELDS = new Set([
  "name",
  "every_n_turns",
  "on_turn_end",
  "on_agent_end",
  "every_n_agent_ends",
  "model",
  "prompt_file",
  "enabled",
  "thinking",
  "timeout_min",
  "max_context_chars",
  "skills",
  "bare",
  "wrapper",
  "deliver_verdict",
  "skip_when_env",
]);

export function parseAuditorConfig(json) {
  const fail = (reason) => {
    throw new ConfigParseError("<input>", reason);
  };
  if (!isObject(json)) throw new ConfigParseError("<input>", "root-not-object");
  const o = json;
  if (
    !Object.keys(o).every((k) => k.startsWith("_") || ALLOWED_FIELDS.has(k))
  ) {
    fail("unknown-field");
  }
  if (typeof o.name !== "string" || !o.name.trim()) fail("name-not-string");
  if (!Number.isInteger(o.every_n_turns) || o.every_n_turns < 1) {
    fail("every_n_turns-invalid");
  }
  if (typeof o.model !== "string" || !o.model.trim()) fail("model-not-string");
  if (typeof o.prompt_file !== "string" || !o.prompt_file.trim()) {
    fail("prompt_file-not-string");
  }
  if (o.enabled !== undefined && typeof o.enabled !== "boolean")
    fail("enabled-not-boolean");
  if (o.thinking !== undefined && typeof o.thinking !== "string")
    fail("thinking-not-string");
  if (o.on_turn_end !== undefined && typeof o.on_turn_end !== "boolean") {
    fail("on_turn_end-not-boolean");
  }
  if (o.on_agent_end !== undefined && typeof o.on_agent_end !== "boolean") {
    fail("on_agent_end-not-boolean");
  }
  if (
    o.every_n_agent_ends !== undefined &&
    (!Number.isInteger(o.every_n_agent_ends) || o.every_n_agent_ends < 1)
  ) {
    fail("every_n_agent_ends-invalid");
  }
  if (
    o.timeout_min !== undefined &&
    (!Number.isInteger(o.timeout_min) || o.timeout_min < 1)
  ) {
    fail("timeout_min-invalid");
  }
  if (
    o.max_context_chars !== undefined &&
    (!Number.isInteger(o.max_context_chars) || o.max_context_chars < 1000)
  ) {
    fail("max_context_chars-invalid");
  }
  if (o.skills !== undefined && typeof o.skills !== "boolean")
    fail("skills-not-boolean");
  if (o.bare !== undefined && typeof o.bare !== "boolean")
    fail("bare-not-boolean");
  if (o.wrapper !== undefined && typeof o.wrapper !== "string")
    fail("wrapper-not-string");
  if (o.deliver_verdict !== undefined && typeof o.deliver_verdict !== "boolean")
    fail("deliver_verdict-not-boolean");
  if (o.skip_when_env !== undefined && typeof o.skip_when_env !== "string")
    fail("skip_when_env-not-string");
  return {
    name: o.name.trim(),
    every_n_turns: o.every_n_turns,
    on_turn_end: o.on_turn_end ?? true,
    on_agent_end: o.on_agent_end ?? false,
    every_n_agent_ends: o.every_n_agent_ends ?? 1,
    model: o.model.trim(),
    prompt_file: o.prompt_file.trim(),
    enabled: o.enabled ?? true,
    thinking: o.thinking ?? "low",
    timeout_min: o.timeout_min ?? 10,
    max_context_chars: o.max_context_chars ?? 150000,
    // Defaults reproduce today's behaviour for every existing role.
    skills: o.skills ?? false,
    bare: o.bare ?? false,
    wrapper: (o.wrapper ?? "").trim(),
    deliver_verdict: o.deliver_verdict ?? true,
    skip_when_env: (o.skip_when_env ?? "").trim(),
  };
}

/**
 * Reason line when `skip_when_env` mutes this role for the current process,
 * else null. Kept generic: the mechanism never learns feature-specific env
 * names — the name lives in the role config and in whoever exports it.
 */
export function skipReasonForEnv(cfg, env) {
  if (!cfg.skip_when_env) return null;
  if (env[cfg.skip_when_env] !== "1") return null;
  return `skip role=${cfg.name} reason=env:${cfg.skip_when_env}`;
}

import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";
export function loadAuditorConfigs(dir, onError) {
  let filenames;
  try {
    filenames = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".json"))
      .map((e) => e.name)
      .sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    onError(new ConfigParseError(dir, String(error)));
    return [];
  }
  const names = new Set();
  const configs = [];
  for (const filename of filenames) {
    const file = join(dir, filename);
    try {
      const cfg = parseAuditorConfig(JSON.parse(readFileSync(file, "utf8")));
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(cfg.name))
        throw new ConfigParseError(file, "name-invalid");
      if (names.has(cfg.name))
        throw new ConfigParseError(file, "duplicate-name");
      const promptPath = join(dir, cfg.prompt_file);
      if (
        basename(cfg.prompt_file) !== cfg.prompt_file ||
        !lstatSync(promptPath, { throwIfNoEntry: false })?.isFile()
      )
        throw new ConfigParseError(file, "prompt_file-missing");
      names.add(cfg.name);
      configs.push(cfg);
    } catch (error) {
      onError(
        error instanceof ConfigParseError
          ? new ConfigParseError(file, error.reason)
          : new ConfigParseError(file, String(error)),
      );
    }
  }
  return configs;
}
