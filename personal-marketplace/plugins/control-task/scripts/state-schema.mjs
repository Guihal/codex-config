import crypto from "node:crypto";

export const SECTIONS = ["explicit", "implicit", "constraints", "sources"];

export function validSection(items) {
  return Array.isArray(items) && items.every(item => typeof item === "string" && item.trim());
}

export const REFRESH_CALLS = 10;
const SCHEMA_VERSION = 1;
const STATUSES = new Set(["uninitialized", "current", "unavailable"]);

export class ControlTaskStateError extends Error {}

export function rotateToken() {
  return crypto.randomBytes(24).toString("base64url");
}

export function initialState(status) {
  return {
    schemaVersion: SCHEMA_VERSION,
    status,
    revision: 0,
    baseToken: rotateToken(),
    taskBody: null,
    reason: null,
    updatedAt: null,
    lastInjectedAt: 0,
    toolCallCount: 0,
  };
}

function isOptionalString(value) {
  return value === null || typeof value === "string";
}

export function normalizeState(value) {
  if (!value || value.schemaVersion !== SCHEMA_VERSION) {
    throw new ControlTaskStateError(
      "session task state has an unsupported schema",
    );
  }
  if (!STATUSES.has(value.status)) {
    throw new ControlTaskStateError("session task state has an invalid status");
  }
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) {
    throw new ControlTaskStateError(
      "session task state has an invalid revision",
    );
  }
  if (typeof value.baseToken !== "string" || value.baseToken.length < 16) {
    throw new ControlTaskStateError("session task state has an invalid token");
  }
  if (!isOptionalString(value.taskBody) || !isOptionalString(value.reason)) {
    throw new ControlTaskStateError("session task state has invalid text");
  }
  if (!isOptionalString(value.updatedAt)) {
    throw new ControlTaskStateError("session task state has an invalid time");
  }
  if (!Number.isFinite(value.lastInjectedAt) || value.lastInjectedAt < 0) {
    throw new ControlTaskStateError(
      "session task state has an invalid injection time",
    );
  }
  // Adopted launches and sessions recorded before structured goals keep their exact text.
  if (Object.hasOwn(value, "goal")) {
    if (value.status !== "current" || value.taskBody !== null ||
        typeof value.goal !== "string" || !value.goal.trim() ||
        !SECTIONS.every(key => validSection(value[key]))) {
      throw new ControlTaskStateError("invalid structured task");
    }
  } else if (value.status === "current" && !value.taskBody?.trim()) {
    throw new ControlTaskStateError("current session task has no body");
  }
  // Older session files have no counter. Preserve the task even if cadence metadata is damaged.
  if (!Number.isInteger(value.toolCallCount) || value.toolCallCount < 0 || value.toolCallCount >= REFRESH_CALLS) {
    value.toolCallCount = 0;
  }
  return value;
}
