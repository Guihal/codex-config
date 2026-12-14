export const TASK_MARKER = "<!-- codex-control-task:v1 -->";

const INTERNAL =
  "Internal main-task anchor, not a user message. Do not reply to this block; act on the actual user request.";

export const UPDATE_RULE =
  "The goal is ONE statement of a checkable state of the world: what will be true when the work is done. Formulate it yourself from the user's words. A state, not a task and not an activity. Could an observer check it and disagree? Derive it, do not copy it. Resolve short references against the exchange. Keep every object, scope word («все», «всех», «везде»), limit and method. No scope cap, sign-off criterion or size limit beyond the statement itself. ONLY after a user message: for initial assignment or any change to what will be true, re-derive the entire document from the latest message plus everything still applicable. Replace it with control_task_set{goal, explicit, implicit, constraints, sources}. Only set can reword, cancel or rework the goal. Never append goals. Use control_task_add only for genuinely new section entries with unchanged goal. Otherwise leave the anchor unchanged. explicit = stated requirements, implicit = inferences with their basis in parentheses, constraints = limits and rules, sources = authoritative references. Never update it during tool-only work, compaction, verification or progress changes. DECOMPOSE STRUCTURE, NOT SEMANTICS. Preserve compatible parts of the original goal and constraints, every requirement, and quantified/general rules in full meaning; questions or clarifications do not replace the whole task. Preserve consequential original wording and source references. Missing requirements here are not exclusions. Known targets are non-exhaustive coverage kept ONLY in conversation context: keep coverage OPEN until exhaustive discovery is evidenced. Newly discovered qualifying targets and necessary integration are already in scope, subject to edit authority; do not persist discovery/progress updates in control-task.";

export const DERIVED_TASK_RULE =
  "This is the canonical MAIN TASK anchor, NOT current execution state. It stores the user-requested outcome, complete requirements, constraints and structural decomposition only. Original user messages and governing project sources remain authoritative. Missing requirements here are not exclusions; correct incomplete or misinterpreted task definitions against those sources only after a user message. Current execution state, progress, agents, temporary parameters, measurements, check results, completed-work and next-step reports stay ONLY in conversation context. Never write them to control-task, agent-state, or any other durable artifact reinjected into context. Periodic hooks only re-inject the unchanged task; they do not authorize task updates.";

export const USER_PROMPT_REMINDER = "UPDATE THE MAIN TASK ONLY AFTER THIS USER MESSAGE, THEN CONTINUE THE TASK. DECOMPOSE STRUCTURE, NOT SEMANTICS. Store the main task and requirements, never execution state. Apply the goal replacement rule below with the latest base token.";

const headings = {
  explicit: "ЯВНЫЕ ТРЕБОВАНИЯ",
  implicit: "НЕЯВНЫЕ ТРЕБОВАНИЯ (с основанием)",
  constraints: "ОГРАНИЧЕНИЯ И ПРАВИЛА ЗАДАЧИ",
  sources: "ИСТОЧНИКИ ИСТИНЫ",
};

export function renderTaskState(state, reminder = "") {
  const header = [
    ...(state.goal ? ["ЦЕЛЬ: " + state.goal] : []),
    TASK_MARKER,
    reminder,
    "",
    INTERNAL,
    DERIVED_TASK_RULE,
    UPDATE_RULE,
    "",
    `Revision: ${state.revision}`,
    `Base token: ${state.baseToken}`,
  ];
  if (state.goal) {
    const lines = [...header, "", "## ACTIVE TASK"];
    for (const [key, heading] of Object.entries(headings)) {
      if (state[key].length) lines.push("", heading, ...state[key].map(
        text => "- " + text.replaceAll(/\r\n?|\n/g, "\n  ")));
    }
    return lines.join("\n");
  }
  if (state.status === "current" && typeof state.taskBody === "string") {
    return [
      ...header,
      "",
      "## ACTIVE TASK",
      "",
      state.taskBody,
      "",
      "Later user messages change it only where they explicitly modify the task; the actual user request wins on conflict.",
    ].join("\n");
  }
  if (state.status === "unavailable") {
    return [
      ...header,
      "",
      "## ACTIVE TASK — UNAVAILABLE",
      "",
      "The stored task for this resumed or compacted session is missing or corrupt.",
      "Do not reconstruct it from conversation summaries. Recover from available original user messages/governing sources; if unavailable, ask the user to restate the task, then call control_task_set.",
    ].join("\n");
  }
  return [
    ...header,
    "",
    "## ACTIVE TASK — NOT SET",
    "",
    "After a user message establishes the main task, record that task before substantial work with control_task_set. Never use this anchor for execution state.",
  ].join("\n");
}
