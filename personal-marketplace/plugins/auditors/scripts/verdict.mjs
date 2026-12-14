// ---------- verdict ----------

import { isObject } from "./config.mjs";
import {
  jsonCandidates,
  normalizeKeys,
  repairControlCharsInStrings,
  stripThinkBlocks,
  unwrapThinkTags,
} from "./verdict-repair.mjs";

const statuses = [
  "pass",
  "not_applicable",
  "pending",
  "blocked",
  "unknown",
  "violation",
];

/** Try to extract a contract-valid Verdict from `text`; returns the last
 * valid candidate or null. Caller is responsible for choosing the right text
 * variant (raw / unwrapped / stripped). */
function tryExtractVerdict(text) {
  let best = null;
  for (const cand of jsonCandidates(text)) {
    const repaired = repairControlCharsInStrings(cand);
    let parsed;
    try {
      parsed = JSON.parse(repaired);
    } catch {
      continue;
    }
    if (!isObject(parsed)) continue;
    const normalized = normalizeKeys(parsed);
    if (typeof normalized.ok !== "boolean") continue;
    // Keep legacy lock/toggle verdicts separate. A diagnosis alone cannot start a turn.
    if ("status" in normalized || "wake" in normalized) {
      const { ok, status, wake, key, report, instruction } = normalized;
      if (!statuses.includes(status) || typeof wake !== "boolean") continue;
      if (ok !== (status === "pass" || status === "not_applicable")) continue;
      if (wake) {
        if (status !== "violation" && status !== "blocked") continue;
        if (typeof key !== "string" || !key.trim() || key.length > 200)
          continue;
        if (typeof instruction !== "string" || !instruction.trim()) continue;
        best = {
          ok,
          status,
          wake,
          key: key.trim(),
          instruction: instruction.trim(),
        };
      } else {
        if (!ok && (typeof report !== "string" || !report.trim())) continue;
        best = {
          ok,
          status: status,
          wake,
          ...(typeof report === "string" ? { report } : {}),
        };
      }
      continue;
    }
    if (normalized.ok === false && typeof normalized.instruction !== "string")
      continue;
    const phase =
      normalized.phase === "understand" ||
      normalized.phase === "implement" ||
      normalized.phase === "verify" ||
      normalized.phase === "finish"
        ? normalized.phase
        : undefined;
    const action =
      normalized.action === "lock" || normalized.action === "unlock"
        ? normalized.action
        : undefined;
    best = {
      ok: normalized.ok,
      ...(phase ? { phase } : {}),
      ...(action ? { action } : {}),
      instruction:
        normalized.ok === false && typeof normalized.instruction === "string"
          ? normalized.instruction
          : undefined,
    };
  }
  return best;
}

/** Extract content from fenced code blocks (backtick or tilde fences).
 * Matches ```json ... ``` or `~~~json ... ~~~`, case-insensitive.
 * Handles truncated blocks (no closing fence) via `$` alternative.
 * Returns an array of content strings inside each matched block. */
export function extractJsonFromCodeBlocks(text) {
  const out = [];
  // Backreference \1 ensures closing fence matches opening fence.
  const re = /(`{3}|~{3})json\s*\n([\s\S]*?)(?:\n\1\s*\n|$)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push(m[2]);
  }
  return out;
}

/** Last contract-valid JSON object in `raw`.
 *
 * Model output interleaves prose/thinking with the verdict, and the prose
 * carries stray braces, so a first-`{`..last-`}` slice spans junk and fails to
 * parse. Scan every balanced object and keep the last one that fits the
 * contract — the verdict follows the reasoning. */
export function parseVerdict(raw) {
  // Try code-block extraction first (primary path for fenced output).
  const codeBlockCandidates = extractJsonFromCodeBlocks(raw);
  for (const block of codeBlockCandidates) {
    const verdict = tryExtractVerdict(block);
    if (verdict) return verdict;
  }
  // Fall through to think-tag variants:
  // Try three text variants and take the first contract-valid verdict. Order:
  //   1. raw — happy path (no think interference).
  //   2. tags unwrapped (`<think>` and `</think>` removed, content kept) —
  //      recovers JSON that spans the `</think>` boundary: the model opened
  //      `{"ok": false,` inside the think block, `</think>`, then
  //      `"instruction": "..."}` — after tag removal the opener and
  //      closer rejoin into a valid object.
  //   3. think blocks stripped (tags + content removed) — last-resort
  //      recovery when think content itself contains stray `{}` that
  //      shadow the verdict.
  const unwrapped = unwrapThinkTags(raw);
  const stripped = stripThinkBlocks(raw);
  for (const variant of [raw, unwrapped, stripped]) {
    const verdict = tryExtractVerdict(variant);
    if (verdict) return verdict;
  }
  return null;
}
