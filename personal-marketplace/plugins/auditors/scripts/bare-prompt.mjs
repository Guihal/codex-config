/** Per-tool-result slice cap in the bare action view. Large enough that a read
 * of the task SPEC lands in full — the auditor cannot judge "requested vs done"
 * without the actual requirements in view. */
export const RESULT_MAX = 4000;

/** First-user-message slice cap: the original task/request text handed to the
 * executor. The auditor must see what was actually asked, not only the one-line
 * control-state goal, or it invents a request and punishes its violation. */
const REQUEST_MAX = 4000;

/** Patterns to strip from user message text before passing to auditor.
 * Removes harness-injected content (control state blocks, phase nudge markers,
 * auditor instructions) so the semantic auditor sees only the user's actual request.
 * Both pi- and omo-prefixed markers are covered: the omo port renamed paths but
 * old sessions and shared harnesses may still carry pi markers. */
const FIXTURE_PATTERNS = [
  /<!-- (?:pi|omo)-control-state[\s\S]*?-->/g,
  /<!-- (?:pi|omo)-phase-nudge[\s\S]*?-->/g,
  /<!-- (?:pi|omo)-subagent-snapshot[\s\S]*?-->/g,
  /\[auditor:[^\]]+\]\s*.*/g,
  /## CONTROL STATE[\s\S]*?(?=\n\n|\n#|$)/g,
  /## PHASE STATE[\s\S]*?(?=\n\n|\n#|$)/g,
];

function stripFixtures(text) {
  let result = text;
  for (const pattern of FIXTURE_PATTERNS) {
    result = result.replace(pattern, "");
  }
  return result.trim();
}

/** The original request handed to the executor: the first user message, in full
 * (up to REQUEST_MAX), with harness fixtures stripped. This is what the executor
 * was actually asked to do. */
export function extractUserRequest(entries) {
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    const raw =
      typeof content === "string"
        ? content
        : content
            .filter((block) => block.type === "text")
            .map((block) => block.text ?? "")
            .join("\n");
    const text = stripFixtures(raw);
    if (text) return text.slice(0, REQUEST_MAX);
  }
  return null;
}

/** The single per-tool-result render primitive: `result[<tool>]: <text≤RESULT_MAX>`.
 * RESULT_MAX is the one and only per-result slice cap (I-REUSE) — both the bare
 * action view (renderBareActions) and the read-evidence slice (extractReadEvidence)
 * go through here, so there is no second parallel slicer. */
export function renderToolResult(message) {
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content.map((block) => block.text ?? "").join("\n");
  return `result[${message.toolName ?? "?"}]: ${text.slice(0, RESULT_MAX)}`;
}

/** Compact action-only view: user text and injected rule tails are omitted (the
 * original request is supplied separately by buildBareAuditPrompt). */
export function renderBareActions(entries, maxChars) {
  const lines = [];
  let hasResult = false;
  let finalReportAfterResult = false;
  for (const entry of entries) {
    const message = entry.message;
    if (entry.type !== "message" || !message) continue;
    if (message.role === "toolResult") {
      hasResult = true;
      lines.push(renderToolResult(message));
      continue;
    }
    if (message.role !== "assistant") continue;
    const hasToolCall =
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === "toolCall");
    const parts =
      typeof message.content === "string"
        ? [message.content]
        : message.content.flatMap((block) => {
            if (block.type === "text" && block.text) return [block.text];
            if (block.type === "toolCall") return [`tool:${block.name ?? "?"}`];
            return [];
          });
    if (parts.length) {
      finalReportAfterResult = hasResult && !hasToolCall;
      lines.push(`assistant: ${parts.join(" | ")}`);
    }
  }
  const text = [
    "# Recent actions",
    `final_report_after_result=${finalReportAfterResult}`,
    ...lines,
  ].join("\n\n");
  return text.length <= maxChars ? text : text.slice(text.length - maxChars);
}

function renderOwnerBlock(control) {
  const lines = [
    "Owner obligations (authoritative; from owner-obligations.md / delegated assignment):",
  ];
  lines.push(control.ownerObligations || "Not recorded.");
  return lines.join("\n");
}

function renderControlBlock(control) {
  const lines = [
    "Agent claim (control-state, thread goal, or summary; never a requirement):",
  ];
  if (control.taskBody) {
    lines.push(control.taskBody);
  } else {
    lines.push("Not recorded.");
  }
  return lines.join("\n");
}

export function buildBareAuditPrompt(
  request,
  control,
  context,
  readEvidence = null,
) {
  const sections = [
    "# What the owner asked the executor to do",
    request ?? "Not available.",
    "# Durable owner obligations",
    renderOwnerBlock(control),
    "# What the executor or harness claimed (non-authoritative)",
    renderControlBlock(control),
    context,
  ];
  // Read-evidence (already header-wrapped by extractReadEvidence) slots in just
  // before the closing directive; null/empty leaves the body byte-identical to the
  // 3-arg form (I-DEGRADE), so the two prod callers that omit it are unchanged.
  if (readEvidence) sections.push(readEvidence);
  sections.push("Return the verdict JSON only.");
  return sections.join("\n\n");
}
