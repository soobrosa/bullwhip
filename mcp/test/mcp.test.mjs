import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { getSummary, parseTimingLog, reduceToTargets } from "../dist/core/parsers.js";

const MCP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(MCP_ROOT, "dist/src/index.js");

test("parsers handle timing logs, target reduction, and summary", () => {
  const raw = [
    JSON.stringify({
      tag: "BEGIN",
      unique_nr: 1,
      target: "intermediate/2026-09-09/ingest.done",
      command: "dlt-ops pipeline run",
      has_make_level: true,
      started_at: "2026-09-09T03:00:00.000Z",
    }),
    "not valid json",
    JSON.stringify({
      tag: "END",
      unique_nr: 1,
      target: "intermediate/2026-09-09/ingest.done",
      command: "dlt-ops pipeline run",
      has_make_level: true,
      started_at: "2026-09-09T03:00:00.000Z",
      finished_at: "2026-09-09T03:00:02.500Z",
      exit_code: 0,
    }),
    JSON.stringify({
      tag: "BEGIN",
      unique_nr: 2,
      target: "intermediate/2026-09-09/sqlmesh.done",
      command: "sqlmesh run",
      has_make_level: true,
      started_at: "2026-09-09T03:00:03.000Z",
    }),
    JSON.stringify({
      tag: "END",
      unique_nr: 2,
      target: "intermediate/2026-09-09/sqlmesh.done",
      command: "sqlmesh run",
      has_make_level: true,
      started_at: "2026-09-09T03:00:03.000Z",
      finished_at: "2026-09-09T03:00:04.000Z",
      exit_code: 1,
    }),
  ].join("\n");

  const records = parseTimingLog(raw);
  assert.equal(records.length, 4);

  const targets = reduceToTargets(records);
  assert.equal(targets.length, 2);
  assert.equal(targets[0].status, "succeeded");
  assert.equal(targets[0].duration, 2.5);
  assert.equal(targets[1].status, "failed");
  assert.equal(targets[1].exit_code, 1);

  const summary = getSummary(targets);
  assert.deepEqual(summary, {
    succeeded: 1,
    failed: 1,
    running: 0,
    total: 2,
    totalDuration: 3.5,
  });
});

function createFixtureProject() {
  const root = mkdtempSync(join(tmpdir(), "bullwhip-mcp-test-"));
  const date = "2026-09-09";
  const logDir = join(root, "logs", date);
  mkdirSync(logDir, { recursive: true });

  writeFileSync(
    join(logDir, "status.json"),
    JSON.stringify({
      attempt: 0,
      max_attempts: 2,
      pid: 12345,
      started_at: "2026-09-09T03:00:00.000Z",
      make_exit: 0,
      status: "finished",
      heartbeat: "2026-09-09T03:00:05.000Z",
    }),
  );

  writeFileSync(
    join(logDir, "ledger.json"),
    JSON.stringify({
      generated_at: "2026-09-09T03:00:05.000Z",
      since: "2026-09-09T03:00:00.000Z",
      runs: [{ run_id: "r1", status: "completed", records_extracted: 21, records_loaded: 21 }],
      records_extracted: 21,
      records_loaded: 21,
      tables: { github_health: 6 },
      errors: [],
    }),
  );

  writeFileSync(
    join(logDir, "timing_env.log"),
    [
      JSON.stringify({
        tag: "BEGIN",
        unique_nr: 1,
        target: "intermediate/2026-09-09/ingest.done",
        command: "dlt-ops pipeline run",
        has_make_level: true,
        started_at: "2026-09-09T03:00:00.000Z",
      }),
      JSON.stringify({
        tag: "END",
        unique_nr: 1,
        target: "intermediate/2026-09-09/ingest.done",
        command: "dlt-ops pipeline run",
        has_make_level: true,
        started_at: "2026-09-09T03:00:00.000Z",
        finished_at: "2026-09-09T03:00:03.000Z",
        exit_code: 0,
      }),
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(logDir, "dag.json"),
    JSON.stringify({
      generated_at: "2026-09-09T03:00:05.000Z",
      targets: [
        {
          id: "intermediate/2026-09-09/ingest.done",
          deps: [],
          recipe: "dlt-ops pipeline run",
          avg_duration: 3.0,
          longest_downstream: 5.0,
          depth: 0,
        },
        {
          id: "imports",
          deps: ["intermediate/2026-09-09/ingest.done"],
          recipe: "",
          avg_duration: 0.0,
          longest_downstream: 5.0,
          depth: 1,
        },
      ],
    }),
  );

  writeFileSync(
    join(logDir, "intermediate_2026-09-09_ingest.done.log"),
    "line 1\nline 2\nline 3\n",
  );

  return { root, date };
}

async function callMcp(requests, { cwd = tmpdir(), env = {} } = {}) {
  const child = spawn("node", [SERVER_ENTRY], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const expectedIds = new Set(requests.filter((r) => r.id !== undefined).map((r) => r.id));
  const responses = new Map();
  let buffer = "";

  const done = new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error(`Timed out waiting for MCP responses; got ${responses.size}/${expectedIds.size}`));
    }, 5000);

    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) {
          responses.set(msg.id, msg);
          if (responses.size === expectedIds.size) {
            clearTimeout(timer);
            child.kill();
            resolvePromise(responses);
          }
        }
      }
    });
  });

  const init = [
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "mcp-test", version: "0.1.0" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    ...requests,
  ];
  expectedIds.add(0);

  child.stdin.write(init.map((m) => JSON.stringify(m)).join("\n") + "\n");
  return done;
}

test("MCP stdio server serves all six tools and rejects invalid dates", async () => {
  const { root, date } = createFixtureProject();
  try {
    const res = await callMcp(
      [
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "night_status", arguments: { date } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "night_stats", arguments: { date } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_targets", arguments: { date } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "night_summary", arguments: { date } } },
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "get_target_log", arguments: { target: "intermediate/2026-09-09/ingest.done", date, lines: 2 } },
        },
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "explain_critical_path", arguments: { date } } },
        { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "night_status", arguments: { date: "../bad" } } },
      ],
      { cwd: tmpdir(), env: { BULLWHIP_PROJECT_DIR: root } },
    );

    const toolNames = res.get(1).result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "night_status",
      "night_stats",
      "list_targets",
      "night_summary",
      "get_target_log",
      "explain_critical_path",
    ]);

    const status = JSON.parse(res.get(2).result.content[0].text);
    assert.equal(status.status, "finished");
    assert.equal(status.make_exit, 0);

    const stats = JSON.parse(res.get(3).result.content[0].text);
    assert.equal(stats.records_loaded, 21);
    assert.equal(stats.tables.github_health, 6);

    const targets = JSON.parse(res.get(4).result.content[0].text);
    assert.equal(targets.summary.succeeded, 1);

    const summary = JSON.parse(res.get(5).result.content[0].text);
    assert.equal(summary.records_loaded, 21);
    assert.match(summary.critical_path, /ingest\.done/);

    const logText = res.get(6).result.content[0].text;
    assert.equal(logText, "line 3\n");

    const dag = JSON.parse(res.get(7).result.content[0].text);
    assert.equal(dag.total_targets, 2);
    assert.equal(dag.total_waves, 2);

    const bad = JSON.parse(res.get(8).result.content[0].text);
    assert.match(bad.error, /Invalid date/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP stdio server uses cwd when it holds logs/ and falls back cleanly from outside", async () => {
  const { root, date } = createFixtureProject();
  try {
    const cwdRes = await callMcp(
      [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "night_status", arguments: { date } } }],
      { cwd: root, env: { BULLWHIP_PROJECT_DIR: "" } },
    );
    const cwdStatus = JSON.parse(cwdRes.get(1).result.content[0].text);
    assert.equal(cwdStatus.status, "finished");

    const outsideRes = await callMcp(
      [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "night_status", arguments: { date: "1999-01-01" } } }],
      { cwd: tmpdir(), env: { BULLWHIP_PROJECT_DIR: "" } },
    );
    const outsideStatus = JSON.parse(outsideRes.get(1).result.content[0].text);
    assert.match(outsideStatus.error, /No status\.json found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function addWriteFixture(root, date) {
  writeFileSync(
    join(root, "makefile"),
    "hello:\n\t@echo hello-from-make\nfail:\n\t@echo boom >&2; exit 3\n",
  );
  const markerDir = join(root, "intermediate", date);
  mkdirSync(markerDir, { recursive: true });
  for (const name of ["ingest", "sqlmesh"]) {
    writeFileSync(join(markerDir, `${name}.done`), "");
  }
  writeFileSync(join(root, "backup"), "");
  writeFileSync(join(root, "backup.fingerprint"), "{}");
  return { markerDir };
}

test("MCP write tools are off by default", async () => {
  const { root, date } = createFixtureProject();
  try {
    const res = await callMcp(
      [
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_target", arguments: { target: "imports" } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "reset_marker", arguments: { target: "imports", date } } },
      ],
      { cwd: tmpdir(), env: { BULLWHIP_PROJECT_DIR: root } },
    );

    const toolNames = res.get(1).result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 6);
    assert.ok(!toolNames.includes("run_target"));
    assert.ok(!toolNames.includes("reset_marker"));

    const run = JSON.parse(res.get(2).result.content[0].text);
    assert.match(run.error, /Write tools are disabled/);
    const reset = JSON.parse(res.get(3).result.content[0].text);
    assert.match(reset.error, /Write tools are disabled/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP write tools enforce the allowlist, never run nuke, and reset markers", async () => {
  const { root, date } = createFixtureProject();
  addWriteFixture(root, date);
  const env = {
    BULLWHIP_PROJECT_DIR: root,
    BULLWHIP_MCP_WRITE: "1",
    BULLWHIP_MCP_ALLOW_TARGETS: "hello,fail,ingest,sqlmesh,backup,nuke",
  };
  try {
    const markerDir = join(root, "intermediate", date);
    const res = await callMcp(
      [
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_target", arguments: { target: "hello" } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "run_target", arguments: { target: "fail" } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "run_target", arguments: { target: "other" } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "run_target", arguments: { target: "nuke" } } },
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "reset_marker", arguments: { target: "ingest", date } } },
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "reset_marker", arguments: { target: `intermediate/${date}/sqlmesh.done` } } },
        { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "reset_marker", arguments: { target: "backup", date } } },
        { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "reset_marker", arguments: { target: "ingest", date } } },
      ],
      { cwd: tmpdir(), env },
    );

    const toolNames = res.get(1).result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("run_target"));
    assert.ok(toolNames.includes("reset_marker"));
    assert.equal(toolNames.length, 8);

    const ok = JSON.parse(res.get(2).result.content[0].text);
    assert.equal(ok.exit_code, 0);
    assert.match(ok.output_tail, /hello-from-make/);

    const failed = JSON.parse(res.get(3).result.content[0].text);
    assert.notEqual(failed.exit_code, 0);
    assert.match(failed.output_tail, /boom/);

    const denied = JSON.parse(res.get(4).result.content[0].text);
    assert.match(denied.error, /not allowlisted/);

    const nuke = JSON.parse(res.get(5).result.content[0].text);
    assert.match(nuke.error, /nuke/);

    const resetShort = JSON.parse(res.get(6).result.content[0].text);
    assert.deepEqual(resetShort.removed, [`intermediate/${date}/ingest.done`]);
    assert.ok(!existsSync(join(markerDir, "ingest.done")));

    const resetPath = JSON.parse(res.get(7).result.content[0].text);
    assert.deepEqual(resetPath.removed, [`intermediate/${date}/sqlmesh.done`]);
    assert.ok(!existsSync(join(markerDir, "sqlmesh.done")));

    const resetBackup = JSON.parse(res.get(8).result.content[0].text);
    assert.deepEqual(resetBackup.removed.sort(), ["backup", "backup.fingerprint"]);
    assert.ok(!existsSync(join(root, "backup")));
    assert.ok(!existsSync(join(root, "backup.fingerprint")));

    const missing = JSON.parse(res.get(9).result.content[0].text);
    assert.match(missing.error, /No marker found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP run_target refuses while the night is locked", async () => {
  const { root, date } = createFixtureProject();
  addWriteFixture(root, date);
  writeFileSync(join(root, "locked"), "");
  try {
    const res = await callMcp(
      [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_target", arguments: { target: "hello" } } }],
      {
        cwd: tmpdir(),
        env: {
          BULLWHIP_PROJECT_DIR: root,
          BULLWHIP_MCP_WRITE: "1",
          BULLWHIP_MCP_ALLOW_TARGETS: "hello",
        },
      },
    );
    const locked = JSON.parse(res.get(1).result.content[0].text);
    assert.match(locked.error, /locked/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
