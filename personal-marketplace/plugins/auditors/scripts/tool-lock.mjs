// ---------- tool-lock: mechanical loop backstop state machine (pure) ----------
// Contract: PLAN T10. No pi imports, no IO — testable like scheduler.ts.
// The locker auditor may fire after three identical calls or three calls to
// one tool in the current FREE window. The auditor supplies the semantic
// judgment; this state machine only identifies bounded candidates.

export const LOCK_ELIGIBILITY_THRESHOLD = 3;
export const PROBATION_WINDOW = 5;
export const FAILED_UNLOCK_CAP = 3;

const keyOf = (toolName, argsKey) => `${toolName}\0${argsKey}`;

export class ToolLock {
  constructor(data) {
    if (data) Object.assign(this, data, { counts: new Map(data.counts) });
  }
  toJSON() {
    return { ...this, counts: [...this.counts] };
  }
  state = "FREE";
  reason = "";
  sinceTurn = 0;
  failedUnlocks = 0;
  toolCallsSinceLock = 0;
  blockedAttemptsSinceLock = 0;
  currentTurnUnblockedCalls = 0;
  lockedPattern = null;
  probationLeft = 0;
  probationMatches = 0;
  escalated = false;
  lastCall = null;
  revision = 0;

  // A different call invalidates outstanding locker judgments, even if a
  // second pattern also qualifies before the first audit finishes.
  get approachRevision() {
    return this.revision;
  }

  counts = new Map();
  recentTools = [];

  eligibilityPattern() {
    if (this.state !== "FREE") return null;
    if (
      this.lastCall &&
      (this.counts.get(this.lastCall) ?? 0) >= LOCK_ELIGIBILITY_THRESHOLD
    )
      return this.lastCall;
    const tool = this.recentTools.at(-1);
    if (
      tool &&
      this.recentTools.filter((t) => t === tool).length >=
        LOCK_ELIGIBILITY_THRESHOLD
    )
      return `${tool}\0*`;
    return null;
  }

  topEntry() {
    let best = null;
    for (const [key, count] of this.counts) {
      if (!best || count > best.count) best = { key, count };
    }
    return best;
  }

  topRepeatString() {
    const top = this.topEntry();
    if (!top) return "";
    const tool = this.recentTools.at(-1);
    const count = this.recentTools.filter((t) => t === tool).length;
    if (tool && count > top.count) return `${tool}x${count}`;
    return `${top.key.split("\0")[0]}x${top.count}`;
  }

  snapshot() {
    return {
      state: this.state,
      reason: this.reason,
      sinceTurn: this.sinceTurn,
      failedUnlocks: this.failedUnlocks,
      toolCallsSinceLock: this.toolCallsSinceLock,
      blockedAttemptsSinceLock: this.blockedAttemptsSinceLock,
      currentTurnUnblockedCalls: this.currentTurnUnblockedCalls,
      lockedPattern: this.lockedPattern,
      probationLeft: this.probationLeft,
      probationMatches: this.probationMatches,
      topRepeat: this.topRepeatString(),
      escalated: this.escalated,
    };
  }

  blocked() {
    return this.state !== "FREE";
  }

  eligible() {
    if (this.state !== "FREE") return false;
    return this.eligibilityPattern() !== null;
  }

  lock(reason, turn) {
    if (this.state !== "FREE") return; // idempotent: keep first reason
    // Capture the pattern probation watches BEFORE resetting the counter.
    this.lockedPattern = this.eligibilityPattern();
    this.state = "LOCKED";
    this.reason = reason;
    this.sinceTurn = turn;
    this.revision++;
    this.lastCall = null;
    this.counts.clear();
    this.recentTools.length = 0;
    this.toolCallsSinceLock = 0;
    this.blockedAttemptsSinceLock = 0;
    this.currentTurnUnblockedCalls = 0;
    this.probationMatches = 0;
    this.probationLeft = 0;
  }

  noteToolCall(toolName, argsKey, blocked) {
    const key = keyOf(toolName, argsKey);
    if (blocked) {
      // Blocked attempts never touch the identical-hash counter or the
      // per-turn unblocked counter — they cannot prevent ANSWERED.
      this.blockedAttemptsSinceLock++;
      return;
    }
    if (this.lastCall !== key) this.revision++;
    this.lastCall = key;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    this.recentTools.push(toolName);
    if (this.recentTools.length > PROBATION_WINDOW) this.recentTools.shift();
    this.currentTurnUnblockedCalls++;
    if (this.state !== "FREE") this.toolCallsSinceLock++;
    if (this.probationLeft > 0 && this.state === "FREE") {
      this.probationLeft--;
      // Only exact repeats may relock mechanically. Varied arguments require semantic review.
      if (key === this.lockedPattern) {
        this.probationMatches++;
        if (this.probationMatches >= LOCK_ELIGIBILITY_THRESHOLD) {
          this.relockFromProbation();
          return;
        }
      }
      if (this.probationLeft === 0) {
        // Window expired with < 3 matches: probation ends normally.
        this.lockedPattern = null;
        this.probationMatches = 0;
      }
    }
  }

  relockFromProbation() {
    this.state = "LOCKED";
    this.reason = `${this.reason} probation-relock`;
    this.revision++;
    this.lastCall = null;
    this.counts.clear();
    this.recentTools.length = 0;
    this.toolCallsSinceLock = 0;
    this.blockedAttemptsSinceLock = 0;
    this.currentTurnUnblockedCalls = 0;
    this.probationMatches = 0;
    this.probationLeft = 0;
    // lockedPattern retained: it is the pattern that just repeated 3x.
  }

  /** Called at every turn_end BEFORE the firing gate. */
  noteTextTurn() {
    if (this.state === "LOCKED" && this.currentTurnUnblockedCalls === 0) {
      this.state = "ANSWERED";
    }
    this.currentTurnUnblockedCalls = 0;
  }

  noteUnlockFailed() {
    if (this.state !== "ANSWERED") return;
    this.failedUnlocks++;
    if (this.failedUnlocks >= FAILED_UNLOCK_CAP) this.escalated = true;
    this.state = "LOCKED";
    this.toolCallsSinceLock = 0;
    this.blockedAttemptsSinceLock = 0;
    this.currentTurnUnblockedCalls = 0;
    this.probationMatches = 0;
    this.probationLeft = 0;
  }

  unlock() {
    if (this.state !== "ANSWERED") return;
    this.state = "FREE";
    this.failedUnlocks = 0;
    this.escalated = false;
    // Arm probation from the pattern captured at lock time.
    this.probationLeft = this.lockedPattern ? PROBATION_WINDOW : 0;
    this.probationMatches = 0;
  }

  clearForOwner() {
    this.state = "FREE";
    this.reason = "";
    this.sinceTurn = 0;
    this.failedUnlocks = 0;
    this.escalated = false;
    this.toolCallsSinceLock = 0;
    this.blockedAttemptsSinceLock = 0;
    this.currentTurnUnblockedCalls = 0;
    this.lockedPattern = null;
    this.probationLeft = 0;
    this.probationMatches = 0;
    this.revision++;
    this.lastCall = null;
    this.counts.clear();
    this.recentTools.length = 0;
  }
}

export function applyToolLockVerdict(
  toolLock,
  cfgName,
  verdict,
  turnIndex,
  log,
) {
  // Gate on auditor identity + ok, never on action alone: only the locker
  // (ok:false) may lock, only the unlocker (ok:true) may unlock, and any
  // unlocker ok:false counts as a failed unlock regardless of action.
  if (cfgName === "unlocker" && !verdict.ok) {
    const before = toolLock.snapshot();
    toolLock.noteUnlockFailed();
    const after = toolLock.snapshot();
    if (after.escalated && !before.escalated) {
      log(
        "tool-lock: escalated after 3 failed unlocks — owner attention advised",
      );
    }
    return false;
  }
  if (cfgName === "locker" && !verdict.ok && verdict.action === "lock") {
    if (!toolLock.eligible()) {
      log("tool-lock: stale locker verdict dropped (no longer eligible)");
      return false;
    }
    toolLock.lock(verdict.instruction ?? "same-approach loop", turnIndex);
    log(
      `tool-lock: locked by ${cfgName} at turn ${turnIndex}: ${verdict.instruction ?? ""}`,
    );
    return true;
  }
  if (cfgName === "unlocker" && verdict.ok && verdict.action === "unlock") {
    toolLock.unlock();
    return false;
  }
  return false;
}
