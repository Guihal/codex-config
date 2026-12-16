import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const cwd = fs.mkdtempSync(join(tmpdir(), "codex-audit-"));
after(() => fs.rmSync(cwd, { recursive: true, force: true }));
process.env.CODEX_HOME = cwd;
const { runAudit, loadConfigs, sweep } = await import("../scripts/audit.mjs");
const { execute } = await import("../scripts/child-request.mjs");
const { parseVerdict } = await import("../scripts/verdict.mjs");
const { prepare } = await import("../scripts/context.mjs");
const guardrailsSrc = [
  join(import.meta.dirname, "../../codex-guardrails"),
  "/home/penis/.codex/personal-marketplace/plugins/codex-guardrails",
].find((path) => fs.existsSync(path));
const guardrailsCopy = join(
  cwd,
  "personal-marketplace",
  "plugins",
  "codex-guardrails",
);
if (guardrailsSrc)
  fs.cpSync(guardrailsSrc, guardrailsCopy, { recursive: true });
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
    /STOPPED[\s\S]*<<<done>>>/,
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
test("secondary goal and control state remain claims, not owner requirements", async () => {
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
  assert.doesNotMatch(notice, /updated goal|derived|real objective/);
  const claims = read(dumpDir, "agent-claims.md");
  assert.match(claims, /updated goal/);
  assert.match(claims, /derived/);
  assert.match(claims, /real objective/);
  assert.match(claims, /not requirements/i);
  assert.doesNotMatch(claims, /Base token|hidden/);
  assert.equal(
    read(dumpDir, "instructions.md"),
    "# User instructions (chronological)\n\n",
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
test("goal-only control_task is a visible claim, never trigger policy", async () => {
  const file = join(cwd, "goal-only.jsonl");
  const payload = msg("developer", "ЦЕЛЬ: Count the rows\n<!-- codex-control-task:v1 -->\nBase token: private\n\n## ACTIVE TASK");
  fs.writeFileSync(file, JSON.stringify({type:"response_item",payload}));
  for (const bare of [false,true]) {
    const dir = fs.mkdtempSync(join(cwd, "goal-only-"));
    const { prompt } = await prepare(dir, {
      ...input,
      cfg: { ...cfg, bare },
      transcriptPath: file,
      history: [],
    });
    const claims = read(dir, "agent-claims.md");
    assert.match(claims, /Count the rows/);
    assert.doesNotMatch(claims, /private/);
    assert.doesNotMatch(read(dir, "trigger-notices.md"), /Count the rows/);
    if (bare) assert.match(prompt, /Count the rows/);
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

test("working review retains the sequence across oversized results without leaking secrets", async () => {
  const source = join(cwd, "repeated.jsonl");
  const calls = [1, 2, 3].flatMap(i => [
    { type: "custom_tool_call", name: "exec", input: "probe-" + i, call_id: String(i) },
    { type: "custom_tool_call_output", call_id: String(i), output: "password=not-for-review " +
      "unrelated noise ".repeat(12000) + "same error " + i },
  ]);
  fs.writeFileSync(source, calls.map(payload => JSON.stringify({ type: "response_item", payload })).join("\n"));
  for (const name of ["goal", "intent"]) {
    const dir = fs.mkdtempSync(join(cwd, "working-"));
    const { prompt } = await prepare(dir, { ...input, cfg: { ...cfg, name }, transcriptPath: source, history: [] });
    assert.match(prompt, /recent\.md/);
    const recent = read(dir, "recent.md");
    assert.ok(recent.length <= 20000);
    assert.doesNotMatch(recent, /not-for-review/);
    assert.match(recent, /probe-1.*same error 1.*probe-2.*same error 2.*probe-3.*same error 3.*latest data/s);
  }
  const dir = fs.mkdtempSync(join(cwd, "stop-"));
  const { prompt } = await prepare(dir, { ...input, trigger: { kind: "agent_end", seq: 1 }, history: [] });
  assert.equal(fs.existsSync(join(dir, "recent.md")), false);
  assert.doesNotMatch(prompt, /WORKING/);
  assert.match(read(dir, "trigger-notices.md"), /Active stall check/);
  assert.match(read(dir, "trigger-notices.md"), /STOPPED/);
});

test("rules separate project instructions from agent claims", async () => {
  const source = join(cwd, "project.jsonl");
  const marker = "<!-- codex-control-task:v1 -->\nBase token: private\n## ACTIVE TASK\n";
  const messages = [
    msg("user", "# AGENTS.md instructions for fixture\nOnly edit src/\n<environment_context>environment"),
    msg("user", "export"),
    msg("developer", "ЦЕЛЬ: old\n" + marker + "outdated"),
    msg("developer", "ЦЕЛЬ: new\n" + marker + "check every item ".repeat(100) + "include city"),
  ];
  fs.writeFileSync(source, messages.map(payload => JSON.stringify({ type: "response_item", payload })).join("\n"));
  const dir = fs.mkdtempSync(join(cwd, "rules-"));
  await prepare(dir, { ...input, cfg: { ...cfg, name: "rules", max_context_chars: 1000 },
    transcriptPath: source, history: [] });
  assert.match(read(dir, "project-instructions.md"), /Only edit src/);
  assert.doesNotMatch(read(dir, "project-instructions.md"), /environment/);
  assert.doesNotMatch(read(dir, "instructions.md"), /Only edit src/);
  assert.match(read(dir, "agent-claims.md"), /ЦЕЛЬ: new[\s\S]*include city/);
  assert.doesNotMatch(read(dir, "agent-claims.md"), /private/);
  assert.doesNotMatch(read(dir, "trigger-notices.md"), /ЦЕЛЬ: new|private/);
});

test("owner ledger shards stay bounded, traverse completely and survive compaction", async () => {
  const source = join(cwd, "owner-ledger.jsonl");
  const entries = [];
  for (let i = 1; i <= 160; i++)
    entries.push(
      msg(
        "user",
        `OWNER-${String(i).padStart(3, "0")} ` + "requirement text ".repeat(150),
      ),
    );
  entries.push({
    type: "compacted",
    payload: {
      message: "compaction summary keeps context short",
      replacement_history: [
        { type: "compaction", encrypted_content: "encrypted-private-value" },
      ],
    },
  });
  entries.push(msg("user", "POST-COMPACTION-OWNER-REDIRECT"));
  entries.push(msg("assistant", "working after compaction"));
  fs.writeFileSync(
    source,
    entries
      .map((entry) =>
        JSON.stringify(
          entry.type === "compacted"
            ? entry
            : { type: "response_item", payload: entry },
        ),
      )
      .join("\n"),
  );
  const dir = fs.mkdtempSync(join(cwd, "ledger-"));
  await prepare(dir, {
    ...input,
    cfg: { ...cfg, name: "goal" },
    transcriptPath: source,
    history: [],
  });
  const root = read(dir, "owner-obligations.md");
  assert.ok(root.length <= 12000);
  assert.match(root, /Coverage: complete/);
  assert.match(root, /Content chunks: 161/);
  const first = root.match(/^First manifest: (.+)$/m)?.[1];
  assert.ok(first && first !== "none");
  let current = first,
    previous = "none";
  const manifests = [],
    chunks = [];
  while (current !== "none") {
    assert.ok(!manifests.includes(current), "manifest cycle");
    const manifest = read(dir, current);
    assert.ok(manifest.length <= 12000);
    assert.match(manifest, new RegExp("^Previous manifest: " + previous + "$", "m"));
    for (const match of manifest.matchAll(/^- (owner-obligations-chunk-\d+\.md) \| /gm))
      chunks.push(match[1]);
    previous = current;
    manifests.push(current);
    current = manifest.match(/^Next manifest: (.+)$/m)?.[1];
    assert.ok(current, "manifest chain ended without Next manifest");
  }
  assert.ok(manifests.length > 1, "expected multiple bounded manifest shards");
  assert.equal(chunks.length, 161);
  assert.equal(new Set(chunks).size, 161);
  const chunkText = chunks
    .map((name) => {
      const text = read(dir, name);
      assert.ok(text.length <= 24000);
      assert.match(text, /Source transcript line: \d+/);
      assert.match(text, /Source session\.jsonl line: \d+-\d+/);
      return text;
    })
    .join("\n");
  assert.match(chunkText, /OWNER-001/);
  assert.match(chunkText, /OWNER-160/);
  assert.match(chunkText, /POST-COMPACTION-OWNER-REDIRECT/);
  assert.doesNotMatch(chunkText, /encrypted-private-value/);
  assert.match(read(dir, "instructions.md"), /OWNER-001/);
  assert.match(read(dir, "instructions.md"), /POST-COMPACTION-OWNER-REDIRECT/);
  assert.match(read(dir, "agent-claims.md"), /compaction_summary[\s\S]*compaction summary/);
  const recent = read(dir, "recent.md");
  assert.match(recent, /working after compaction/);
  assert.doesNotMatch(recent, /OWNER-001/);
});

test("owner record above the 4 MiB bound is marked incomplete without losing surrounding words", async () => {
  const source = join(cwd, "oversize-owner.jsonl");
  const oversized = msg("assistant", "OVERSIZE-" + "x".repeat(4194305));
  const entries = [
    msg("user", "BEFORE-OVERSIZE-OWNER"),
    oversized,
    msg("user", "AFTER-OVERSIZE-OWNER"),
  ];
  fs.writeFileSync(
    source,
    entries
      .map((payload) => JSON.stringify({ type: "response_item", payload }))
      .join("\n"),
  );
  fake("process.exit(1)");
  const { dumpDir } = await runAudit({
    ...input,
    transcriptPath: source,
    trigger: { kind: "agent_end", seq: 1 },
  });
  const root = read(dumpDir, "owner-obligations.md");
  assert.match(root, /Coverage: incomplete/);
  assert.match(
    root,
    /Owner-word coverage: incomplete — 1 records exceeded 4,194,304 bytes/,
  );
  const ledgerFiles = fs
    .readdirSync(dumpDir)
    .filter((name) => name.startsWith("owner-obligations-chunk-"))
    .map((name) => read(dumpDir, name))
    .join("\n");
  assert.match(ledgerFiles, /BEFORE-OVERSIZE-OWNER/);
  assert.match(ledgerFiles, /AFTER-OVERSIZE-OWNER/);
  assert.match(read(dumpDir, "instructions.md"), /BEFORE-OVERSIZE-OWNER/);
  assert.match(read(dumpDir, "instructions.md"), /AFTER-OVERSIZE-OWNER/);
});

test("delegated child copies only a valid in-home CRYSTAL section and rejects traversal", async (t) => {
  const taskDir = join(cwd, "tasks", "2026-12-16");
  fs.mkdirSync(taskDir, { recursive: true });
  const crystal = join(taskDir, "valid-crystal.md");
  fs.writeFileSync(
    crystal,
    [
      "# Crystal",
      "",
      "## 1. User intent (session context, verbatim)",
      "",
      "OWNER-TRUE-OUTCOME",
      "",
      "## 2. Interpretation",
      "",
      "COPY-NOTHING-FROM-HERE",
    ].join("\n"),
  );
  const childActor = {
    parentSessionId: "root",
    agentId: "child1",
    agentType: "worker",
  };
  const childInput = (file, actor = childActor) => ({
    ...input,
    cfg: { ...cfg, name: "goal" },
    sessionId: "root--agent--" + (actor.agentId ?? "main"),
    parentSessionId: "root",
    actor,
    transcriptPath: file,
    history: [],
  });
  const writeChild = (name, assignment, final = "plan only") => {
    const file = join(cwd, name);
    fs.writeFileSync(
      file,
      [msg("user", assignment), msg("assistant", final)]
        .map((payload) => JSON.stringify({ type: "response_item", payload }))
        .join("\n"),
    );
    return file;
  };
  const valid = writeChild(
    "child-valid.jsonl",
    `CRYSTAL: ${crystal}\nComplete the delegated verification`,
  );
  const validDir = fs.mkdtempSync(join(cwd, "child-valid-"));
  await prepare(validDir, childInput(valid));
  const delegated = read(validDir, "delegated-assignment.md");
  assert.match(delegated, /Complete the delegated verification/);
  assert.match(delegated, /OWNER-TRUE-OUTCOME/);
  assert.doesNotMatch(delegated, /COPY-NOTHING-FROM-HERE/);
  assert.match(delegated, /Authority: direct owner words copied from CRYSTAL §1 outrank/);
  assert.match(read(validDir, "owner-obligations.md"), /Direct child messages: 0/);

  const plain = writeChild(
    "child-plain.jsonl",
    "Complete this assigned verification",
  );
  const plainDir = fs.mkdtempSync(join(cwd, "child-plain-"));
  await prepare(plainDir, childInput(plain, { ...childActor, agentId: "child2" }));
  const plainDelegated = read(plainDir, "delegated-assignment.md");
  assert.match(plainDelegated, /Complete this assigned verification/);
  assert.match(plainDelegated, /CRYSTAL §1 unavailable — not referenced/);
  assert.match(
    plainDelegated,
    /delegated assignment itself is the applicable contract/,
  );

  const outsideDir = fs.mkdtempSync(join(tmpdir(), "outside-crystal-"));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const outside = join(outsideDir, "secret.md");
  fs.writeFileSync(
    outside,
    "## 1. User intent (session context, verbatim)\n\nOUTSIDE-SECRET\n\n## 2. Interpretation\n",
  );
  const external = writeChild(
    "child-external.jsonl",
    `CRYSTAL: ${outside}\nAttempt external file`,
  );
  const externalDir = fs.mkdtempSync(join(cwd, "child-external-"));
  await prepare(
    externalDir,
    childInput(external, { ...childActor, agentId: "child3" }),
  );
  const externalDelegated = read(externalDir, "delegated-assignment.md");
  assert.match(externalDelegated, /path outside \$CODEX_HOME\/tasks/);
  assert.doesNotMatch(externalDelegated, /OUTSIDE-SECRET/);

  const link = join(taskDir, "escape.md");
  fs.symlinkSync(outside, link);
  const linked = writeChild(
    "child-link.jsonl",
    `CRYSTAL: ${link}\nAttempt symlink escape`,
  );
  const linkedDir = fs.mkdtempSync(join(cwd, "child-link-"));
  await prepare(
    linkedDir,
    childInput(linked, { ...childActor, agentId: "child4" }),
  );
  const linkedDelegated = read(linkedDir, "delegated-assignment.md");
  assert.match(linkedDelegated, /resolved path outside \$CODEX_HOME\/tasks/);
  assert.doesNotMatch(linkedDelegated, /OUTSIDE-SECRET/);
});

test("code rules materialize all 18 rules with actor filtering and degrade explicitly", async () => {
  const ruleFiles = fs
    .readdirSync(join(guardrailsCopy, "rules"))
    .filter((name) => name.endsWith(".json"))
    .sort();
  assert.equal(ruleFiles.length, 18);
  const rootDir = fs.mkdtempSync(join(cwd, "rules-main-"));
  await prepare(rootDir, {
    ...input,
    cfg: { ...cfg, name: "result" },
    transcriptPath,
    history: [],
  });
  const mainRules = read(rootDir, "code-rules.md");
  assert.match(mainRules, /Audited actor: main/);
  for (const file of ruleFiles) {
    const raw = JSON.parse(fs.readFileSync(join(guardrailsCopy, "rules", file), "utf8"));
    assert.ok(mainRules.includes("### " + raw.name), raw.name);
  }

  const { parseRule, matchesRule } = await import(
    pathToFileURL(join(guardrailsCopy, "scripts", "injection-rules", "rule-parser.mjs")).href
  );
  const criticAssignment = join(cwd, "critic-child.jsonl");
  fs.writeFileSync(
    criticAssignment,
    [msg("user", "Review the implementation"), msg("assistant", "reviewed")]
      .map((payload) => JSON.stringify({ type: "response_item", payload }))
      .join("\n"),
  );
  const criticDir = fs.mkdtempSync(join(cwd, "rules-critic-"));
  await prepare(criticDir, {
    ...input,
    cfg: { ...cfg, name: "result" },
    sessionId: "root--agent--c1",
    parentSessionId: "root",
    actor: { parentSessionId: "root", agentId: "c1", agentType: "critic" },
    transcriptPath: criticAssignment,
    history: [],
  });
  const criticRules = read(criticDir, "code-rules.md");
  assert.match(criticRules, /Audited actor: critic/);
  const [applicable, excluded] = criticRules.split("## Not applicable to this actor");
  for (const file of ruleFiles) {
    const raw = JSON.parse(fs.readFileSync(join(guardrailsCopy, "rules", file), "utf8"));
    const rule = parseRule(raw, file);
    const expected = matchesRule(rule, "critic");
    assert.equal(applicable.includes("### " + rule.name), expected, rule.name);
    assert.equal(
      new RegExp("^- " + rule.name + "$", "m").test(excluded),
      !expected,
      rule.name,
    );
  }
  assert.match(excluded, /^- agent-orchestration$/m);

  const unavailableDir = fs.mkdtempSync(join(cwd, "rules-unavailable-"));
  const off = guardrailsCopy + ".off";
  fs.renameSync(guardrailsCopy, off);
  try {
    await prepare(unavailableDir, {
      ...input,
      cfg: { ...cfg, name: "result" },
      transcriptPath,
      history: [],
    });
  } finally {
    fs.renameSync(off, guardrailsCopy);
  }
  const unavailable = read(unavailableDir, "code-rules.md");
  assert.match(unavailable, /Code-rule coverage: unavailable/);
  assert.match(unavailable, /Report code-rule coverage as unknown instead of passing it/);
});
