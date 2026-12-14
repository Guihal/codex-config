import { UPDATE_RULE, DERIVED_TASK_RULE } from "./render.mjs";
import crypto from "node:crypto";

import { rotateToken, transactSessionState } from "./state.mjs";

export const MAX_TASK_BYTES = 32 * 1024;
const MAX_REASON_LENGTH = 1_000;
import { SECTIONS, validSection } from "./state-schema.mjs";

const fields = Object.fromEntries(SECTIONS.map(key => [
  key, {type: "array", items: {type: "string", minLength: 1}},
]));
const common = {
  base_token: { type: "string", minLength: 16 },
  reason: { type: "string", minLength: 1, maxLength: MAX_REASON_LENGTH },
  ...fields,
};

function taskTool(name, title, action, properties, required) {
  return {
    name, title,
    description: [action, DERIVED_TASK_RULE, UPDATE_RULE,
      "Use the latest injected base token. Returns session-bound revision and status."].join(" "),
    inputSchema: {
      type: "object", properties, additionalProperties: false,
      required: ["base_token", "reason", ...required],
    },
    annotations: {title, readOnlyHint: false, destructiveHint: false,
      idempotentHint: false, openWorldHint: false},
  };
}

export const SET_TOOL = taskTool("control_task_set", "Set Session Control Task",
  "Replace the complete session document on initial assignment or changed outcome.",
  {...common, goal: {type: "string", minLength: 1, description: "ONE statement of a checkable state of the world: what will be true when the work is done."}},
  ["goal", ...SECTIONS]);

export const ADD_TOOL = taskTool("control_task_add", "Add Session Requirements",
  "Only append genuinely new section entries when the goal stays unchanged. Never changes goal.",
  common, []);

export function toolError(message) {
  return {
    content: [{ type: "text", text: `control_task_set error: ${message}` }],
    isError: true,
  };
}

function addError(message) {
  return {
    content: [{ type: "text", text: `control_task_add error: ${message}` }],
    isError: true,
  };
}

export function getThreadId(params) {
  const value = params?._meta?.threadId ?? params?._meta?.thread_id;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Codex thread metadata is unavailable");
  }
  return value;
}

export function isValidToken(actual, supplied) {
  if (typeof supplied !== "string" || actual.length !== supplied.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(supplied));
}

function validateArguments(args, tool) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("arguments must be an object");
  }
  const schema = tool.inputSchema;
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error("unknown argument: " + key);
  }
  for (const key of schema.required) {
    if (!Object.hasOwn(args, key)) throw new Error("missing argument: " + key);
    if (!SECTIONS.includes(key) && (typeof args[key] !== "string" || !args[key].trim())) {
      throw new Error(key + " must be a non-empty string");
    }
  }
  if (args.reason.length > MAX_REASON_LENGTH) throw new Error("reason exceeds 1000 characters");
  for (const key of SECTIONS) {
    if (Object.hasOwn(args,key) && !validSection(args[key])) {
      throw new Error(key + " must contain only non-empty strings");
    }
  }
  if (tool === ADD_TOOL && !SECTIONS.some(key => args[key]?.length)) {
    throw new Error("provide new section items");
  }
  return args;
}

export function itemKey(value) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

export function addTask(params) {
  try {
    const sessionId = getThreadId(params);
    const args = validateArguments(params.arguments, ADD_TOOL);
    let addedCount = 0;
    let skippedCount = 0;
    const state = transactSessionState(sessionId, "unavailable", (current) => {
      if (!isValidToken(current.baseToken, args.base_token)) {
        throw new Error("stale or invalid base_token");
      }
      if (current.status !== "current" || !current.goal) {
        throw new Error("no structured task recorded; call control_task_set first");
      }
      // A source and an explicit requirement may legitimately quote identical text.
      const updates = {};
      for (const key of SECTIONS) {
        if (!args[key]?.length) continue;
        const known = new Set(current[key].map(itemKey));
        updates[key] = [...current[key]];
        for (const item of args[key]) {
          const normalized = itemKey(item);
          if (known.has(normalized)) {
            skippedCount++;
          } else {
            known.add(normalized);
            updates[key].push(item.trim());
            addedCount++;
          }
        }
      }
      if (!addedCount) return current;
      return {
        ...current,
        status: "current",
        revision: current.revision + 1,
        baseToken: rotateToken(),
        ...updates,
        reason: args.reason,
        updatedAt: new Date().toISOString(),
      };
    });
    const committed = addedCount > 0;
    return {
      content: [
        {
          type: "text",
          text: committed
            ? `control_task_add committed: revision ${state.revision}, added ${addedCount}, skipped ${skippedCount}`
            : `control_task_add unchanged: all ${skippedCount} items already present, revision ${state.revision}`,
        },
      ],
      structuredContent: {
        status: committed ? "committed" : "unchanged",
        revision: state.revision,
        added: addedCount,
        skipped: skippedCount,
        sessionBound: true,
      },
    };
  } catch (error) {
    return addError(error instanceof Error ? error.message : String(error));
  }
}

export function setTask(params) {
  try {
    const sessionId = getThreadId(params);
    const args = validateArguments(params.arguments, SET_TOOL);
    const state = transactSessionState(sessionId, "unavailable", (current) => {
      if (!isValidToken(current.baseToken, args.base_token)) {
        throw new Error("stale or invalid base_token");
      }
      return {
        ...current,
        status: "current",
        revision: current.revision + 1,
        baseToken: rotateToken(),
        taskBody: null,
        goal: args.goal.trim(),
        ...Object.fromEntries(SECTIONS.map(key => [key, args[key]])),
        reason: args.reason,
        updatedAt: new Date().toISOString(),
      };
    });
    return {
      content: [
        {
          type: "text",
          text: `control_task_set committed: revision ${state.revision}, session-bound`,
        },
      ],
      structuredContent: {
        status: "committed",
        revision: state.revision,
        sessionBound: true,
      },
    };
  } catch (error) {
    return toolError(error instanceof Error ? error.message : String(error));
  }
}
