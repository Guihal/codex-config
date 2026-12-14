function extractTriggers(description) {
  const phrases = [];
  const explicitRe = /(?:Triggers?|Trigger phrases?)\s*[:：]\s*(.+)/gi;
  let m;
  while ((m = explicitRe.exec(description)) !== null) {
    const parts = m[1]
      .split(/[,/] |\bor\b/i)
      .map((s) => s.replace(/["'“”]/g, "").trim())
      .filter(Boolean);
    phrases.push(...parts);
  }
  const useWhenRe = /Use when user says\s+"([^"]+)"/gi;
  while ((m = useWhenRe.exec(description)) !== null) {
    phrases.push(m[1].trim());
  }
  return [...new Set(phrases)];
}

export function formatSkillDump(skills) {
  const lines = [
    "# Available skills",
    "",
    "| Name | Triggers | Description |",
    "|------|----------|-------------|",
  ];
  for (const s of skills) {
    const triggers = s.triggerPhrases.length
      ? s.triggerPhrases.join("; ")
      : "(none)";
    const desc =
      s.description.length > 200
        ? s.description.slice(0, 197) + "..."
        : s.description;
    lines.push("| " + s.name + " | " + triggers + " | " + desc + " |");
  }
  lines.push("");
  const withHint = skills.filter((s) => s.argumentHint);
  if (withHint.length > 0) {
    lines.push("## Contract", "");
    for (const s of withHint) {
      lines.push("- **" + s.name + "**: `" + s.argumentHint + "`");
    }
    lines.push("");
  }
  return lines.join("\n");
}

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { home } from "./artifacts.mjs";
export function skills(catalogue) {
  const seen = new Map();
  for (const root of [
    join(home, "skills"),
    join(home, "skills", ".system"),
    join(homedir(), ".agents", "skills"),
  ]) {
    let entries;
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.includes(".removed-")) continue;
      try {
        const path = join(root, entry, "SKILL.md");
        if (!statSync(path).isFile() || statSync(path).size > 1024 * 1024)
          continue;
        const meta = readFileSync(path, "utf8").split(/^---\s*$/m)[1] ?? "";
        const field = (k) =>
          meta
            .match(new RegExp("^" + k + ": *(.*(?:\\n[ \\t]+.*)*)", "m"))?.[1]
            .replace(/\s+/g, " ")
            .replace(/^[>|"']+|["']$/g, "")
            .trim();
        const name = field("name") || entry,
          description = field("description") || "";
        if (!seen.has(name))
          seen.set(name, {
            name,
            description,
            argumentHint: field("argument-hint"),
            triggerPhrases: extractTriggers(description),
          });
      } catch {
        /* inaccessible skill */
      }
    }
  }
  if (!catalogue) return formatSkillDump([...seen.values()]);
  // Use names from the running session. Never follow paths supplied by a transcript.
  const active = [];
  for (const line of catalogue.split("\n")) {
    const name = line.match(/^- (.+?):\s/)?.[1];
    if (seen.has(name)) active.push(seen.get(name));
  }
  return "# Session skills\n\n" + catalogue + "\n" + formatSkillDump(active);
}
