import {
  appendAuditNote as note,
  appendAuditorLog as log,
} from "./artifacts.mjs";
import { applyToolLockVerdict } from "./tool-lock.mjs";
function formatAuditorUserMessage(cfg, instruction, triggerLabel) {
  return [
    `[auditor:${cfg.name}] СООБЩЕНИЕ АУДИТОРА «${cfg.name}» — вердикт проверки, а не фон. Сверь с текущей задачей, фактами и полномочиями. Примени, если актуально.`,
    triggerLabel,
    "",
    instruction,
    "",
    `[конец сообщения аудитора «${cfg.name}»]`,
  ].join("\n");
}

/** Trigger line for the banner: the dump dir slug names the exact audit.
 * A turn_end audit always fires mid-run, so its verdict is a SNAPSHOT the
 * model may already have moved past; an agent_end audit carries the run
 * state in its trigger notices. */
export function formatTriggerLabel(mode, dumpDir) {
  const slug = dumpDir.split("/").pop() ?? dumpDir;
  return mode.kind === "turn_end"
    ? `Снимок: ${slug} — ран продолжается, это НЕ финал; сверь с текущим состоянием и применяй, только если ещё актуально.`
    : `Триггер: ${slug} — смотри состояние рана в trigger-notices.md.`;
}

function suppress(cfg, v) {
  if (!cfg.deliver_verdict) return "delivery disabled";
  if (!["intent", "rules", "goal"].includes(cfg.name)) return;
  if (!v.wake || !v.key || !v.instruction)
    return v.status ?? "missing structured decision, wake suppressed";
}
function account(s, rawKey) {
  if (!rawKey) return;
  const key = rawKey.toLowerCase().replace(/\s+/g, " ");
  const counts = new Map(s.keys);
  const count = counts.get(key) ?? 0;
  if (count >= 2 || s.unanswered >= 4)
    return "repeated intervention suppressed: " + key;
  if (counts.size >= 128 && !count) counts.delete(counts.keys().next().value);
  counts.set(key, count + 1);
  s.keys = [...counts];
  s.unanswered++;
}

export function settle(s, job, { verdict: v, dumpDir }) {
  const { cfg, trigger, runId } = job;
  const slot = s.running[cfg.name];
  const report = (msg) => note(dumpDir, "[auditor:" + cfg.name + "] " + msg);
  if (slot?.id !== runId) return report("discarded replaced run");
  delete s.running[cfg.name];
  if (!v) return;
  if (slot.generation !== s.generation || s.closed)
    return report("discarded detached verdict");
  if (cfg.name === "locker" && slot.revision !== s.lock.approachRevision)
    return report("tool-lock: discarded stale verdict after approach change");
  const wasBlocked = s.lock.blocked();
  const applied = applyToolLockVerdict(s.lock, cfg.name, v, s.turn, log);
  if (cfg.name === "locker" && !v.ok && !applied)
    return report("ineligible locker");
  if (wasBlocked && !s.lock.blocked() && cfg.deliver_verdict) {
    s.pending.push({
      dumpDir,
      content:
        "[auditor:unlocker] Tools unlocked. Resume the blocked step with the accepted approach.",
    });
    return report("unlocked");
  }
  // A later review of the final answer can supersede an undelivered snapshot.
  const structured = ["intent", "goal", "rules"].includes(cfg.name);
  if (
    structured &&
    trigger.kind === "agent_end" &&
    typeof v.wake === "boolean"
  ) {
    s.pending = s.pending.filter((item) => {
      if (item.role !== cfg.name || item.kind !== "turn_end") return true;
      note(item.dumpDir, "delivery superseded by final verdict");
      return false;
    });
  }
  const reason = suppress(cfg, v);
  if (reason || v.ok || !v.instruction)
    return report(reason ?? (v.ok ? "on track" : "no instruction"));
  const content = formatAuditorUserMessage(
    cfg,
    v.instruction,
    formatTriggerLabel(trigger, dumpDir),
  );
  s.pending.push({
    dumpDir,
    content,
    role: cfg.name,
    kind: trigger.kind,
    key: structured ? v.key : undefined,
  });
  report("queued");
}

export function drain(s, channel, discard) {
  let message = "";
  for (const { dumpDir, content, key } of s.pending) {
    const reason =
      discard ||
      (message.length + content.length + 2 > 30000
        ? "hook context limit"
        : account(s, key));
    note(
      dumpDir,
      reason ? "delivery dropped: " + reason : "verdict taken for " + channel,
    );
    if (!reason) message += (message ? "\n\n" : "") + content;
  }
  s.pending = [];
  return message;
}
