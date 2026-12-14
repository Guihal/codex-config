import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const cwd = fs.mkdtempSync(join(tmpdir(), "codex-audit-"));
after(() => fs.rmSync(cwd, { recursive: true, force: true }));
process.env.CODEX_HOME = cwd;
const { runAudit, loadConfigs, sweep } = await import("../scripts/audit.mjs");
const { execute } = await import("../scripts/child-request.mjs");
const { parseVerdict } = await import("../scripts/verdict.mjs");
const configDir = join(cwd, "auditors");
fs.mkdirSync(configDir);
const role = {
  name: "intent",
  prompt_file: "intent.md",
  model: "test/model",
  every_n_turns: 5,
};
fs.writeFileSync(join(configDir, "intent.md"), "test");
fs.writeFileSync(join(configDir, "role.json"), JSON.stringify(role));
const [cfg] = loadConfigs();
const transcriptPath = join(cwd, "source.jsonl");
const msg = (role, text) => ({ type: "message", role, content: [{ text }] });
const input = {
  cfg,
  cwd,
  sessionId: "session",
  runId: "test",
  transcriptPath,
  trigger: { kind: "turn_end", seq: 5, toolResponse: "latest data" },
};
fs.writeFileSync(
  transcriptPath,
  [
    msg("user", "# AGENTS.md instructions for fixture"),
    msg("user", "task"),
    msg("user", "<hook_prompt inject>"),
    msg("assistant", "password=hide123"),
    { type: "custom_tool_call", name: "read", input: "test", call_id: "1" },
  ]
    .map((payload) => JSON.stringify({ type: "response_item", payload }))
    .join("\n"),
);
const binary = join(cwd, "pi");
process.env.PI_AUDITOR_BIN = binary;
function fake(body) {
  fs.writeFileSync(binary, "#!/usr/bin/env node\n" + body, { mode: 0o700 });
}
const read = (dir, file) => fs.readFileSync(join(dir, file), "utf8");
test("strict config and verdict repair", () => {
  assert.equal(cfg.timeout_min, 10);
  fs.writeFileSync(
    join(configDir, "invalid.json"),
    JSON.stringify({ ...role, name: "bad", invalid: true }),
  );
  const errors = [];
  assert.equal(loadConfigs(configDir, (e) => errors.push(e.reason)).length, 1);
  assert.deepEqual(errors, ["unknown-field"]);
  assert.equal(
    parseVerdict('{"ok":false,"status":"blocked","wake":true}'),
    null,
  );
  assert.equal(
    parseVerdict('{"ok\n":false,"instruction":"fix\nnow"}').instruction,
    "fix\nnow",
  );
});
test("real child boundary, working context and history", async () => {
  fake(`
const fs=require('node:fs'), args=process.argv
if(process.env.PI_AUDITOR!=='1'||process.env.OMO_AUDITOR!=='1'||!args.includes('read,grep,find,ls')||!args.includes('--no-implicit-tools')||!args.includes('--no-extensions'))process.exit(2)
fs.writeFileSync(args[args.indexOf('--session')+1],JSON.stringify({type:'message',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:JSON.stringify({ok:false,instruction:'check output'})}]}}))
console.log('{"ok":true}')
`);
  const r = await runAudit(input);
  assert.equal(r.verdict?.instruction, "check output", r.error);
  assert.match(read(r.dumpDir, "context.md"), /latest data/);
  assert.doesNotMatch(read(r.dumpDir, "session.jsonl"), /hide123/);
  assert.match(read(r.dumpDir, "trigger-notices.md"), /WORKING/);
  assert.equal(
    read(r.dumpDir, "instructions.md"),
    "# User instructions (chronological)\n\n## 1\n\ntask",
  );
  const next = await runAudit({
    ...input,
    trigger: { kind: "agent_end", seq: 1, finalText: "done" },
  });
  assert.match(read(next.dumpDir, "prior-verdicts.md"), /check output/);
  assert.match(
    read(next.dumpDir, "trigger-notices.md"),
    /STOPPED.*\n.*\n<<<done>>>/,
  );
});
test("tool result cannot become a verdict, even with valid stdout", async () => {
  fake(
    `require('node:fs').writeFileSync(process.argv[process.argv.indexOf('--session')+1],JSON.stringify({type:'message',message:{role:'toolResult',content:'{"ok":true}'}}));console.log('{"ok":true}')`,
  );
  assert.equal((await runAudit(input)).error, "unparseable");
  assert.match(
    (
      await runAudit({
        ...input,
        cfg: { ...cfg, wrapper: join(cwd, "missing") },
      })
    ).error,
    /spawn failed/,
  );
  assert.match(
    (await runAudit({ ...input, sessionId: "../invalid" })).error,
    /invalid session id/,
  );
});
test("bounded output and timeout terminate children", async () => {
  fake("process.stdout.write('a'.repeat(2000000))");
  assert.equal((await runAudit(input)).error, "output limit exceeded");
  const r = await execute({
    command: process.execPath,
    args: ["-e", "setInterval(()=>{},1000)"],
    env: process.env,
    cwd,
    limit: 100,
    timeoutMs: 100,
  });
  assert.equal(r.error, "timeout");
});
test("strict two-hour cutoff, no traversal or deletion of active runs", async () => {
  fake("process.exit(3)");
  const r = await runAudit(input);
  assert.equal(r.error, "exit 3");
  const active = join(cwd, "audits", "session", "active");
  fs.mkdirSync(active);
  fs.symlinkSync(cwd, join(r.dumpDir, "external"));
  const t = fs.statSync(join(r.dumpDir, ".complete")).mtimeMs;
  sweep({ force: true, now: t + 7200000 });
  assert.ok(fs.existsSync(r.dumpDir));
  sweep({ force: true, now: t + 7200001 });
  assert.ok(!fs.existsSync(r.dumpDir));
  assert.ok(fs.existsSync(active) && fs.existsSync(binary));
});
test("secondary goal, original intent and no service credentials", async () => {
  const file = join(cwd, "goal.jsonl");
  const payloads = [
    msg(
      "user",
      '<codex_internal_context source="user_goal">\nUser set the goal: "real objective"\nUser set goal status: "active".\n</codex_internal_context>',
    ),
    msg(
      "developer",
      "ЦЕЛЬ: derived\n<!-- codex-control-task:v1 -->\nBase token: hidden\n## ACTIVE TASK\nDetails",
    ),
    { type: "thread_goal_updated", goal: { objective: "updated goal" } },
  ];
  fs.writeFileSync(
    file,
    payloads
      .map((payload) => JSON.stringify({ type: "response_item", payload }))
      .join("\n"),
  );
  fake("process.exit(1)");
  const { dumpDir } = await runAudit({ ...input, transcriptPath: file });
  const notice = read(dumpDir, "trigger-notices.md");
  assert.match(notice, /updated goal/);
  assert.match(notice, /derived/);
  assert.doesNotMatch(notice, /Base token|hidden/);
  assert.equal(
    read(dumpDir, "instructions.md"),
    "# User instructions (chronological)\n\n## 1\n\nreal objective",
  );
});
test("encrypted compaction retains prior visible work without encrypted content", async () => {
  const file = join(cwd, "compact.jsonl");
  fs.writeFileSync(
    file,
    fs.readFileSync(transcriptPath, "utf8") +
      "\n" +
      JSON.stringify({
        type: "compacted",
        payload: {
          message: "",
          replacement_history: [
            { type: "compaction", encrypted_content: "privateValue" },
          ],
        },
      }),
  );
  fake("process.exit(1)");
  const { dumpDir } = await runAudit({ ...input, transcriptPath: file });
  const context = read(dumpDir, "context.md");
  assert.match(context, /tool: read/);
  assert.match(context, /pre-compaction evidence/);
  assert.doesNotMatch(context, /privateValue/);
});
test("mask credentials, retain early constraints and pass large bare input", async () => {
  const file = join(cwd, "long.jsonl");
  const payloads = [
    msg("user", "start"),
    msg("user", "never publish"),
    ...Array.from({ length: 85 }, () => msg("user", "текст ".repeat(680))),
    msg(
      "developer",
      "ЦЕЛЬ: derived\n<!-- codex-control-task:v1 -->\n## ACTIVE TASK\n" +
        "цель ".repeat(8000),
    ),
    msg(
      "assistant",
      "шаг ".repeat(10000) +
        "postgresql://test:privateA@db/x --password 'privateB secret'",
    ),
  ];
  fs.writeFileSync(
    file,
    payloads
      .map((payload) => JSON.stringify({ type: "response_item", payload }))
      .join("\n"),
  );
  fake(`const fs=require("node:fs");
    if (fs.readFileSync(0).length < 131072) process.exit(3);
    fs.writeFileSync(process.argv[process.argv.indexOf("--session")+1],JSON.stringify({
      type:"message",message:{role:"assistant",stopReason:"stop",content:'{"ok":true}'}}))`);
  const r = await runAudit({
    ...input,
    cfg: { ...cfg, bare: true, max_context_chars: 40000 },
    transcriptPath: file,
  });
  assert.match(read(r.dumpDir, "instructions.md"), /never publish/);
  for (const name of ["context.md", "session.jsonl"])
    assert.doesNotMatch(read(r.dumpDir, name), /private[AB]/);
  assert.equal(r.verdict?.ok, true, r.error);
});
test("leave unrelated directories intact", () => {
  const path = join(cwd, "audits", "not-mine", "archive");
  fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(join(path, "run.json"), "{}");
  fs.writeFileSync(join(path, ".complete"), "");
  sweep({ force: true, now: Date.now() + 7200100 });
  assert.ok(fs.existsSync(path));
});
test("session plugin catalogue and nested command JSON", async () => {
  const file = join(cwd, "catalogue.jsonl");
  const entries = [
    msg(
      "developer",
      "<skills_instructions>\n### Available skills\n- pdf:pdf: (file: r7/pdf/SKILL.md)\n</skills_instructions>",
    ),
    {
      type: "function_call",
      name: "exec_command",
      arguments: JSON.stringify({
        cmd: "echo " + JSON.stringify({ password: "nestedValue" }),
      }),
    },
  ];
  fs.writeFileSync(
    file,
    entries
      .map((payload) => JSON.stringify({ type: "response_item", payload }))
      .join("\n"),
  );
  fake("process.exit(1)");
  const { dumpDir } = await runAudit({ ...input, transcriptPath: file });
  assert.doesNotMatch(read(dumpDir, "session.jsonl"), /nestedValue/);
  assert.match(read(dumpDir, "available_skills.md"), /pdf:pdf/);
});
test("owner text survives large image attachments", async () => {
  const file = join(cwd, "images.jsonl");
  const image = {
    type: "input_image",
    image_url:
      "data:image/png;base64," + Buffer.alloc(2100000).toString("base64"),
  };
  const payload = {
    type: "message",
    role: "user",
    content: [{ text: "inspect only" }, image, image, { text: "do not edit" }],
  };
  fs.writeFileSync(file, JSON.stringify({ type: "response_item", payload }));
  fake("process.exit(1)");
  const { dumpDir } = await runAudit({ ...input, transcriptPath: file });
  assert.match(read(dumpDir, "instructions.md"), /inspect only\s+do not edit/);
  assert.ok(fs.statSync(join(dumpDir, "session.jsonl")).size < 1024);
});
test("redact only credential values and retain early evidence", async () => {
  const file = join(cwd, "history.jsonl");
  const entries = [
    msg(
      "user",
      "Set token=placeholder, then verify the CLI and do not publish.",
    ),
    { type: "function_call_output", output: "early proof" },
    ...Array.from({ length: 100 }, () => msg("assistant", "long ".repeat(800))),
    msg(
      "assistant",
      'AWS_SECRET_ACCESS_KEY=hideA secret_key="hideB more" --password "hideC pass" end',
    ),
  ];
  fs.writeFileSync(
    file,
    entries
      .map((payload) => JSON.stringify({ type: "response_item", payload }))
      .join("\n"),
  );
  fake("process.exit(1)");
  const { dumpDir } = await runAudit({ ...input, transcriptPath: file });
  assert.match(read(dumpDir, "instructions.md"), /do not publish/);
  assert.match(read(dumpDir, "session.jsonl"), /early proof/);
  for (const f of ["context.md", "session.jsonl"]) {
    assert.doesNotMatch(read(dumpDir, f), /placeholder|hide[ABC]|more/);
    assert.match(read(dumpDir, f), /end/);
  }
});
test("large events retain tool identity and evidence in both views", async () => {
  const file = join(cwd, "large.jsonl");
  const entries = [
    {
      type: "function_call",
      name: "checkFiles",
      arguments: "params ".repeat(60000),
      call_id: "X",
    },
    {
      type: "function_call_output",
      call_id: "X",
      output: "PASS " + "large ".repeat(60000) + "proof-end",
    },
    msg("assistant", "finished"),
  ];
  fs.writeFileSync(
    file,
    entries
      .map((payload) => JSON.stringify({ type: "response_item", payload }))
      .join("\n"),
  );
  fake("process.exit(1)");
  for (const bare of [false, true]) {
    const { dumpDir } = await runAudit({
      ...input,
      cfg: { ...cfg, bare },
      transcriptPath: file,
      trigger: { kind: "agent_end", seq: 2 },
    });
    const view = read(dumpDir, "context.md");
    assert.match(view, /checkFiles/);
    assert.match(view, /PASS/);
    if (bare) assert.match(view, /final_report_after_result=true/);
    assert.match(read(dumpDir, "session.jsonl"), /proof-end/);
  }
});
test("distinct task paths and structured results survive header redaction", async () => {
  const file = join(cwd, "paths.jsonl");
  const output = [
    { text: "trace: Authorization: Bearer synthetic123\nHTTP 503 ERROR" },
    { text: "Operation failed", exit_code: 1 },
  ];
  const entries = [
    msg(
      "user",
      'task-20261215-tracker.md "Authorization: Bearer syntheticTask" and also report 2 times 3.',
    ),
    {
      type: "function_call",
      name: "command",
      arguments: JSON.stringify({
        cmd: "curl -u fixture:syntheticMarker -H 'Authorization: Bearer synthetic123'",
      }),
    },
    { type: "custom_tool_call_output", output },
    {
      type: "function_call_output",
      output: JSON.stringify({
        output: "start\nAuthorization: Bearer syntheticValue\nHTTP 502",
      }),
    },
    msg("assistant", "task-20261215-auditors.md"),
  ];
  fs.writeFileSync(
    file,
    entries
      .map((payload) => JSON.stringify({ type: "response_item", payload }))
      .join("\n"),
  );
  fake("process.exit(1)");
  const { dumpDir } = await runAudit({
    ...input,
    transcriptPath: file,
    trigger: { ...input.trigger, toolResponse: output },
  });
  const data = read(dumpDir, "session.jsonl");
  for (const word of [
    "task-20261215-tracker.md",
    "task-20261215-auditors.md",
    "HTTP 503 ERROR",
    "Operation failed",
    "exit_code",
  ])
    assert.ok(data.includes(word), word);
  assert.ok(!data.includes("synthetic123"));
  for (const name of ["session.jsonl", "context.md", "instructions.md"]) {
    assert.match(read(dumpDir, name), /also report 2 times 3/);
    assert.ok(!read(dumpDir, name).includes("syntheticTask"));
  }
  for (const name of ["session.jsonl", "context.md"]) {
    const snapshot = read(dumpDir, name);
    assert.ok(!/syntheticMarker|syntheticValue/.test(snapshot));
    assert.match(snapshot, /HTTP 502/);
  }
});
test("combined control task and file read remain visible beyond the old preview limits", async () => {
  const file = join(cwd, "combined.jsonl");
  const entries = [
    {
      type: "custom_tool_call",
      name: "exec",
      call_id: "r",
      input:
        'await tools.mcp__control_task__control_task_set({goal:"' +
        "read files ".repeat(55) +
        '"}); text(await tools.exec_command({cmd:"cat n2"}))',
    },
    {
      type: "custom_tool_call_output",
      call_id: "r",
      output: "task data ".repeat(120) + "n2 value 15",
    },
  ];
  fs.writeFileSync(
    file,
    entries
      .map((payload) => JSON.stringify({ type: "response_item", payload }))
      .join("\n"),
  );
  fake("process.exit(1)");
  const { dumpDir } = await runAudit({ ...input, transcriptPath: file });
  const context = read(dumpDir, "context.md");
  assert.match(context, /cat n2/);
  assert.match(context, /n2 value 15/);
});
test("diagnostic copy failures preserve an actionable verdict", async () => {
  fake(`
const fs=require('node:fs'),path=require('node:path')
const file=process.argv[process.argv.indexOf("--session")+1]
for(const name of ["verdict.json","auditor.log"])fs.mkdirSync(path.join(path.dirname(file),"..",name))
fs.writeFileSync(file, JSON.stringify({type:"message",message:{role:"assistant",stopReason:"stop",content:JSON.stringify({ok:false,instruction:"read missing file"})}}))
`);
  const result = await runAudit(input);
  assert.equal(result.verdict?.instruction, "read missing file");
  assert.match(read(join(cwd, "audits"), "auditors.log"), /EISDIR/);
});
test("JSON evidence preserves distinct exact identifiers and formatting", async () => {
  const file = join(cwd, "numbers.jsonl");
  const ask = '{ "id": 9007199254740993 }';
  const reply = '{"id":9007199254740992}';
  fs.writeFileSync(file, [msg("user", ask),msg("assistant", reply)].map(payload =>
    JSON.stringify({ type: "response_item", payload })).join("\n"));
  fake("process.exit(1)");
  const {dumpDir} = await runAudit({...input,transcriptPath:file,trigger:{kind:"agent_end",seq:1,finalText:reply}});
  assert.ok(read(dumpDir,"instructions.md").includes(ask));
  assert.ok(read(dumpDir,"context.md").includes(reply));
  assert.match(read(dumpDir,"session.jsonl"),/9007199254740993/);
});
test("goal-only control_task remains visible in full and bare requests", async () => {
  const file = join(cwd, "goal-only.jsonl");
  const payload = msg("developer", "ЦЕЛЬ: Count the rows\n<!-- codex-control-task:v1 -->\nBase token: private\n\n## ACTIVE TASK");
  fs.writeFileSync(file, JSON.stringify({type:"response_item",payload}));
  fake("process.exit(1)");
  for (const bare of [false,true]) {
    const {dumpDir} = await runAudit({...input, cfg:{...cfg,bare},transcriptPath:file});
    const notice=read(dumpDir,"trigger-notices.md");
    assert.match(notice,/Count the rows/);
    assert.doesNotMatch(notice,/private/);
  }
});
test("retain Python scripts and mask credentials without usernames", async () => {
  const file = join(cwd, "commands.jsonl");
  const entries = [
    msg("user", "Run python -u one.py"),
    {type:"custom_tool_call",name:"exec",input:"python -u two.py"},
    {type:"custom_tool_call_output",output:"REDIS_URL=redis://:test8@cache.local:7200\ncurl -u 'alice:secret-data' https://example.org"},
  ];
  fs.writeFileSync(file,entries.map(payload=>JSON.stringify({type:"response_item",payload})).join("\n"));
  fake("process.exit(1)");
  const {dumpDir} = await runAudit({...input,transcriptPath:file});
  for(const name of ["session.jsonl","context.md"]){
    const text=read(dumpDir,name);
    assert.doesNotMatch(text,/test8|secret-data/);
    assert.match(text,/python -u one\.py/);
    assert.match(text,/python -u two\.py/);
  }
});
