/** Stable slug for an agent-end audit dump dir. */
export function pickAgentEndDumpSlug(seq, name) {
  return `agent-end-${String(seq).padStart(4, "0")}-${name}`;
}

/** Body of the `trigger-notices.md` file written for agent_end audits.
 * runState names whether the model stopped or keeps working (from
 * describeAgentEndRunState) so the verdict accounts for a live run. */
function continuationNotice(stopHookActive) {
  if (!stopHookActive) return null;
  return [
    "stop_hook_active: true — this is a continuation after an auditor block.",
    "Compare the changed final answer and any new tool results or artifacts with prior-verdicts.md.",
    "A changed final answer is reviewed as a new result even without a new tool call; a bare acknowledgement that changes no product or evidence is not a wake.",
  ].join("\n");
}

export function buildAgentEndNotices(
  last,
  runState,
  { eventName = "Stop", stopHookActive = false } = {},
) {
  const text =
    typeof last.content === "string"
      ? last.content
      : last.content
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("");
  return [
    `Trigger: agent_end (event: ${eventName}).`,
    "Review EVERY obligation in owner-obligations.md (and delegated-assignment.md for a subagent), not only the last action.",
    "Active stall check at agent_end: if required work remains while no live background handle, queued wake, or other continuation exists, treat it as a stall and wake with a concrete next step. If a genuine live continuation exists, do not report a stall-only wake.",
    `stopReason: ${last.stopReason ?? "?"} — a stop/toolUse end means the model settled; error/aborted ends never audit.`,
    `Run state at trigger: ${runState}.`,
    `stop_hook_active: ${Boolean(stopHookActive)}`,
    ...(stopHookActive ? [continuationNotice(true)] : []),
    "Last assistant text (first 1500 chars):",
    "<<<" + text.slice(0, 1500) + ">>>",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Plain-words run state for an agent_end event: is the model stopped or
 * does the run continue (retry/fallback pending)? The auditor must treat a
 * continuing run as a snapshot, never as a final state. */
export function describeAgentEndRunState(o) {
  if (o.aborted)
    return `STOPPED (aborted by ${typeof o.abortSource === "string" ? o.abortSource : "unknown"})`;
  if (o.willRetry)
    return "WORKING (settled with retry/fallback pending — the run CONTINUES)";
  return "STOPPED (run settled, no retry pending)";
}

/** Body of the `trigger-notices.md` file written for turn_end audits. A turn
 * audit always fires mid-run, so the verdict MUST account that the inputs are
 * a snapshot: the model keeps working and may already have moved past the
 * flagged point by delivery time. */
export function buildTurnEndNotices(
  turnIndex,
  { eventName = "PostToolUse", stopHookActive = false } = {},
) {
  return [
    `Trigger: turn_end #${turnIndex} (event: ${eventName}).`,
    `stop_hook_active: ${Boolean(stopHookActive)}`,
    "Run state at trigger: WORKING (turn ended, the run CONTINUES).",
    "Judge the inputs below as a SNAPSHOT, not a final state: write the",
    "verdict so it applies if still true at delivery time, and say so.",
    "Review the full owner obligations and the recent work sequence; do not judge only the last message.",
  ].join("\n");
}
export function formatLockHeader(s) {
  return (
    `tool-lock: state=${s.state} reason="${s.reason}" ` +
    `failed_unlocks=${s.failedUnlocks} escalated=${s.escalated} ` +
    `tool_calls_since_lock=${s.toolCallsSinceLock} ` +
    `blocked_attempts=${s.blockedAttemptsSinceLock} ` +
    `top_repeat=${s.topRepeat} probation_left=${s.probationLeft} ` +
    `probation_matches=${s.probationMatches}`
  );
}
