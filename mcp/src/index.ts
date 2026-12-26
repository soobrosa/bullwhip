#!/usr/bin/env node
/**
 * bullwhip MCP server — stdio transport, six read-only tools.
 *
 * Makes bullwhip legible to Claude/agents without exposing a shell.
 * The agent client (Claude Desktop, etc.) spawns this on demand.
 *
 * Tools:
 *   night_status(date?)          — attempt N/23, heartbeat, scheduler alive?
 *   night_stats(date?)           — data-layer runs, record counts, table rows
 *   list_targets(date?)          — per-target state + durations
 *   night_summary(date?)         — digest: counts, runtime, failures, critical path
 *   get_target_log(target, date?) — raw or tail N lines of a target's log
 *   explain_critical_path(date?) — why the night is ordered the way it is
 *
 * Write tools (run_target, reset_marker) are default-off, allowlisted, never nuke.
 * Enable them with BULLWHIP_MCP_WRITE=1 and BULLWHIP_MCP_ALLOW_TARGETS=target1,target2.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { execFile } from "child_process";
import { readFileSync, existsSync, readdirSync, rmSync, statSync } from "fs";
import { dirname, join, resolve, sep } from "path";
import { fileURLToPath } from "url";
import { promisify } from "util";
import {
  parseTimingLog,
  reduceToTargets,
  getSummary,
  type StatusJson,
  type DagJson,
  type TargetState,
} from "../core/parsers.js";

interface LedgerJson {
  generated_at: string;
  since: string;
  runs: Record<string, unknown>[];
  records_extracted: number;
  records_loaded: number;
  tables: Record<string, number>;
  errors: string[];
}

// Resolve the project root: explicit BULLWHIP_PROJECT_DIR (relative to the repo
// root or absolute), else cwd if it holds logs/, else the default example.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function resolveProjectRoot(): string {
  const configured = process.env.BULLWHIP_PROJECT_DIR;
  if (configured) {
    return resolve(REPO_ROOT, configured);
  }
  if (existsSync(join(process.cwd(), "logs"))) {
    return process.cwd();
  }
  return resolve(REPO_ROOT, "pipeline/examples/github-health");
}

const PROJECT_ROOT = resolveProjectRoot();

function todayStr(): string {
  const date = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function getLogDir(date?: string): string {
  const targetDate = date || todayStr();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    throw new Error(`Invalid date '${targetDate}': expected YYYY-MM-DD.`);
  }
  return join(PROJECT_ROOT, "logs", targetDate);
}

function readJsonFile<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as T;
  } catch {
    return null;
  }
}

function readTextFile(path: string): string | null {
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf-8");
}

// --- Write tools (opt-in) ---
//
// Disabled unless BULLWHIP_MCP_WRITE=1 and BULLWHIP_MCP_ALLOW_TARGETS lists the
// targets the agent may touch.  A dated marker path and its short name share
// one allowlist entry: intermediate/<date>/sqlmesh.done == sqlmesh.

const execFileAsync = promisify(execFile);

const WRITE_ENABLED = /^(1|true|yes)$/i.test((process.env.BULLWHIP_MCP_WRITE || "").trim());
const WRITE_TIMEOUT_MS = (() => {
  const seconds = Number(process.env.BULLWHIP_MCP_WRITE_TIMEOUT_SECONDS);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 15 * 60 * 1000;
})();
const WRITE_ALLOWLIST = new Set(
  (process.env.BULLWHIP_MCP_ALLOW_TARGETS || "")
    .split(",")
    .map((entry) => canonicalTargetName(entry))
    .filter((entry) => entry.length > 0)
);

function canonicalTargetName(target: string): string {
  const trimmed = target.trim().replace(/^\.\//, "");
  const marker = trimmed.match(/^intermediate\/\d{4}-\d{2}-\d{2}\/([A-Za-z0-9_.-]+)\.done$/);
  if (marker) return marker[1];
  return trimmed.replace(/\.done$/, "");
}

type TargetCheck =
  | { ok: true; raw: string; canonical: string }
  | { ok: false; error: string };

function checkWriteTarget(target: unknown): TargetCheck {
  if (typeof target !== "string" || !target.trim()) {
    return { ok: false, error: "Missing target." };
  }
  const raw = target.trim();
  if (raw.includes("..") || !/^[A-Za-z0-9_./-]+$/.test(raw)) {
    return { ok: false, error: `Invalid target '${raw}'.` };
  }
  const canonical = canonicalTargetName(raw);
  if (!canonical || !/^[A-Za-z0-9_.-]+$/.test(canonical)) {
    return { ok: false, error: `Invalid target '${raw}'.` };
  }
  if (/nuke/i.test(canonical)) {
    return { ok: false, error: "Refusing: 'nuke' is never exposed through MCP." };
  }
  if (!WRITE_ALLOWLIST.has(canonical)) {
    return {
      ok: false,
      error: `Target '${raw}' is not allowlisted. Add '${canonical}' to BULLWHIP_MCP_ALLOW_TARGETS.`,
    };
  }
  return { ok: true, raw, canonical };
}

function writeDisabledError(): string {
  return JSON.stringify({
    error:
      "Write tools are disabled. Set BULLWHIP_MCP_WRITE=1 and BULLWHIP_MCP_ALLOW_TARGETS=target1,target2 to enable them.",
  });
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function tailOutput(text: string, maxLines = 80, maxChars = 8000): string {
  const trimmed = text.replace(/\s+$/, "");
  if (!trimmed) return "";
  let out = trimmed.split("\n").slice(-maxLines).join("\n");
  if (out.length > maxChars) out = out.slice(-maxChars);
  return out;
}

async function runTarget(target: unknown, date?: string): Promise<string> {
  if (!WRITE_ENABLED) return writeDisabledError();
  const check = checkWriteTarget(target);
  if (!check.ok) return JSON.stringify({ error: check.error });
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return JSON.stringify({ error: `Invalid date '${date}': expected YYYY-MM-DD.` });
  }
  if (existsSync(join(PROJECT_ROOT, "locked"))) {
    return JSON.stringify({
      error: "Refusing to run: the project is locked by an in-progress night.",
    });
  }

  const effectiveDate = date || todayStr();
  const startedAt = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync("make", [check.raw], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, TODAY: effectiveDate },
      timeout: WRITE_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    });
    return JSON.stringify({
      target: check.raw,
      date: effectiveDate,
      exit_code: 0,
      duration_seconds: round1((Date.now() - startedAt) / 1000),
      output_tail: tailOutput(`${stdout}\n${stderr}`),
    });
  } catch (err) {
    const e = err as {
      code?: number | string | null;
      stdout?: string;
      stderr?: string;
      signal?: string;
      killed?: boolean;
      message?: string;
    };
    return JSON.stringify({
      target: check.raw,
      date: effectiveDate,
      exit_code: typeof e.code === "number" ? e.code : -1,
      duration_seconds: round1((Date.now() - startedAt) / 1000),
      timed_out: Boolean(e.killed && e.signal === "SIGTERM"),
      error: e.message,
      output_tail: tailOutput(`${e.stdout || ""}\n${e.stderr || ""}`),
    });
  }
}

async function resetMarker(target: unknown, date?: string): Promise<string> {
  if (!WRITE_ENABLED) return writeDisabledError();
  const check = checkWriteTarget(target);
  if (!check.ok) return JSON.stringify({ error: check.error });
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return JSON.stringify({ error: `Invalid date '${date}': expected YYYY-MM-DD.` });
  }

  // A dated marker path carries its own date; a short name uses the requested
  // date (or today).
  const pathDate = check.raw.match(/^intermediate\/(\d{4}-\d{2}-\d{2})\//)?.[1];
  const effectiveDate = pathDate || date || todayStr();
  const root = resolve(PROJECT_ROOT);
  const marker = join(root, "intermediate", effectiveDate, `${check.canonical}.done`);
  const candidates = new Set<string>([marker, `${marker}.fingerprint`]);

  if (!pathDate) {
    // Fingerprint-gated targets (e.g. backup) keep their marker and hash in
    // the project root; only treat that pair as a marker when the fingerprint
    // exists, so an allowlisted name that happens to match a source file is
    // never deleted.
    const rootMarker = join(root, check.canonical);
    const rootFingerprint = `${rootMarker}.fingerprint`;
    if (existsSync(rootFingerprint)) {
      candidates.add(rootFingerprint);
      candidates.add(rootMarker);
    }
  }

  const removed: string[] = [];
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (!resolved.startsWith(root + sep)) continue;
    if (!existsSync(resolved) || !statSync(resolved).isFile()) continue;
    rmSync(resolved);
    removed.push(resolved.slice(root.length + 1));
  }

  if (removed.length === 0) {
    return JSON.stringify({
      error: `No marker found for '${check.raw}' on ${effectiveDate}.`,
      searched: [...candidates].map((c) => resolve(c).slice(root.length + 1)),
    });
  }
  return JSON.stringify({
    target: check.raw,
    date: effectiveDate,
    removed,
  });
}

const writeToolDefinitions = [
  {
    name: "run_target",
    description:
      "Run one allowlisted make target in the project (e.g. 'imports' or 'intermediate/<date>/sqlmesh.done'). " +
      "Requires BULLWHIP_MCP_WRITE=1 and BULLWHIP_MCP_ALLOW_TARGETS; refuses while the night is locked; never nuke.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Make target or dated marker path to run." },
        date: { type: "string", description: "Date (YYYY-MM-DD) exported as TODAY. Defaults to today." },
      },
      required: ["target"],
    },
  },
  {
    name: "reset_marker",
    description:
      "Delete the dated marker (and fingerprint, if any) for one allowlisted target so make re-runs it. " +
      "Requires BULLWHIP_MCP_WRITE=1 and BULLWHIP_MCP_ALLOW_TARGETS; never nuke.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target name (e.g. 'sqlmesh', 'backup') or dated marker path." },
        date: { type: "string", description: "Date (YYYY-MM-DD). Defaults to today for short names." },
      },
      required: ["target"],
    },
  },
];

// --- Tool implementations ---

function nightStatus(date?: string): string {
  const logDir = getLogDir(date);
  const status = readJsonFile<StatusJson>(join(logDir, "status.json"));

  if (!status) {
    return JSON.stringify({ error: "No status.json found. The scheduler may not have run yet." });
  }

  let heartbeatAge: number | null = null;
  if (status.heartbeat) {
    heartbeatAge = (Date.now() - new Date(status.heartbeat).getTime()) / 1000;
  }

  return JSON.stringify({
    date: date || todayStr(),
    ...status,
    heartbeat_age_seconds: heartbeatAge !== null ? Math.round(heartbeatAge) : null,
    scheduler_alive: heartbeatAge !== null ? heartbeatAge < 90 : null,
  }, null, 2);
}

function nightStats(date?: string): string {
  const ledger = readJsonFile<LedgerJson>(join(getLogDir(date), "ledger.json"));

  if (!ledger) {
    return JSON.stringify({ error: "No ledger.json found. Data-layer stats may not have been generated yet." });
  }

  return JSON.stringify({
    date: date || todayStr(),
    ...ledger,
  }, null, 2);
}

function listTargets(date?: string): string {
  const logDir = getLogDir(date);
  const timingText = readTextFile(join(logDir, "timing_env.log"));
  if (!timingText) {
    return JSON.stringify({ error: "No timing_env.log found for this date." });
  }

  const records = parseTimingLog(timingText);
  const targets = reduceToTargets(records);
  const summary = getSummary(targets);

  return JSON.stringify({
    summary,
    targets: targets.map((t) => ({
      target: t.target,
      status: t.status,
      duration_seconds: Math.round(t.duration * 10) / 10,
      exit_code: t.exit_code,
      started_at: t.started_at.toISOString(),
      finished_at: t.finished_at?.toISOString(),
    })),
  }, null, 2);
}

function nightSummary(date?: string): string {
  const logDir = getLogDir(date);
  const timingText = readTextFile(join(logDir, "timing_env.log"));
  const status = readJsonFile<StatusJson>(join(logDir, "status.json"));
  const ledger = readJsonFile<LedgerJson>(join(logDir, "ledger.json"));
  const dag = readJsonFile<DagJson>(join(logDir, "dag.json"));

  if (!timingText) {
    return JSON.stringify({ error: "No timing_env.log found for this date." });
  }

  const records = parseTimingLog(timingText);
  const targets = reduceToTargets(records);
  const summary = getSummary(targets);

  const failed = targets.filter((t) => t.status === "failed");
  const slowest = [...targets].sort((a, b) => b.duration - a.duration).slice(0, 5);

  let criticalPath = "";
  if (dag) {
    const sorted = [...dag.targets].sort(
      (a, b) => b.longest_downstream - a.longest_downstream
    );
    const top = sorted.slice(0, 5);
    criticalPath = top
      .map((t) => `  ${t.id}: ${t.longest_downstream.toFixed(1)}s (avg ${t.avg_duration.toFixed(1)}s)`)
      .join("\n");
  }

  return JSON.stringify({
    date: date || todayStr(),
    status: status?.status || "unknown",
    succeeded: summary.succeeded,
    failed: summary.failed,
    running: summary.running,
    total_runtime_seconds: Math.round(summary.totalDuration),
    records_extracted: ledger?.records_extracted ?? null,
    records_loaded: ledger?.records_loaded ?? null,
    tables: ledger?.tables ?? {},
    data_errors: ledger?.errors ?? [],
    failed_targets: failed.map((t) => ({
      target: t.target,
      exit_code: t.exit_code,
      duration: Math.round(t.duration * 10) / 10,
    })),
    slowest_targets: slowest.map((t) => ({
      target: t.target,
      duration: Math.round(t.duration * 10) / 10,
    })),
    critical_path: criticalPath || "No dag.json available. Run critical_path.py to generate.",
  }, null, 2);
}

function getTargetLog(target: string, date?: string, lines?: number): string {
  const logDir = getLogDir(date);
  const safeName = target.replace(/\//g, "_");
  const logPath = join(logDir, `${safeName}.log`);
  const content = readTextFile(logPath);

  if (!content) {
    return JSON.stringify({ error: `No log found for target '${target}' on ${date || todayStr()}.` });
  }

  if (lines && lines > 0) {
    const allLines = content.split("\n");
    const tail = allLines.slice(-lines).join("\n");
    return tail;
  }

  return content;
}

function explainCriticalPath(date?: string): string {
  const dag = readJsonFile<DagJson>(join(getLogDir(date), "dag.json"));

  if (!dag) {
    return JSON.stringify({
      error: "No dag.json found. Run `python pipeline/lib/critical_path.py` to generate it.",
    });
  }

  const sorted = [...dag.targets].sort(
    (a, b) => b.longest_downstream - a.longest_downstream
  );

  const waves = new Map<number, string[]>();
  for (const t of dag.targets) {
    if (!waves.has(t.depth)) waves.set(t.depth, []);
    waves.get(t.depth)!.push(t.id);
  }

  const waveDescriptions = [...waves.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([depth, targets]) => {
      return `Wave ${depth}: ${targets.join(", ")}`;
    });

  return JSON.stringify({
    total_targets: dag.targets.length,
    total_waves: waves.size,
    critical_path_top_5: sorted
      .slice(0, 5)
      .map((t) => `${t.id}: ${t.longest_downstream.toFixed(1)}s downstream`),
    waves: waveDescriptions,
    generated_at: dag.generated_at,
  }, null, 2);
}

// --- Server setup ---

const server = new Server(
  { name: "bullwhip", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "night_status",
      description: "Get scheduler status from status.json, plus derived heartbeat age and liveness.",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "Date (YYYY-MM-DD). Defaults to today." },
        },
      },
    },
    {
      name: "night_stats",
      description: "Get data-layer stats from ledger.json: runs, extracted/loaded records, table row counts, and errors.",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "Date (YYYY-MM-DD). Defaults to today." },
        },
      },
    },
    {
      name: "list_targets",
      description: "List all make targets and their execution state (running/succeeded/failed) with durations.",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "Date (YYYY-MM-DD). Defaults to today." },
        },
      },
    },
    {
      name: "night_summary",
      description: "Get a digest of the night: counts, total runtime, failed targets, slowest targets, critical path.",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "Date (YYYY-MM-DD). Defaults to today." },
        },
      },
    },
    {
      name: "get_target_log",
      description: "Read the raw log of a specific make target. Optionally tail the last N lines.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "The make target name." },
          date: { type: "string", description: "Date (YYYY-MM-DD). Defaults to today." },
          lines: { type: "number", description: "Number of lines to tail (0 = full log)." },
        },
        required: ["target"],
      },
    },
    {
      name: "explain_critical_path",
      description: "Explain why the night is ordered the way it is: critical path, depth waves, longest downstream.",
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "Date (YYYY-MM-DD). Defaults to today." },
        },
      },
    },
    ...(WRITE_ENABLED ? writeToolDefinitions : []),
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const date = (args as any)?.date as string | undefined;

  let result: string;

  try {
    switch (name) {
      case "night_status":
        result = nightStatus(date);
        break;
      case "night_stats":
        result = nightStats(date);
        break;
      case "list_targets":
        result = listTargets(date);
        break;
      case "night_summary":
        result = nightSummary(date);
        break;
      case "get_target_log":
        result = getTargetLog(
          (args as any).target as string,
          date,
          (args as any)?.lines as number | undefined
        );
        break;
      case "explain_critical_path":
        result = explainCriticalPath(date);
        break;
      case "run_target":
        result = await runTarget((args as any)?.target, date);
        break;
      case "reset_marker":
        result = await resetMarker((args as any)?.target, date);
        break;
      default:
        result = JSON.stringify({ error: `Unknown tool: ${name}` });
    }
  } catch (err) {
    result = JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
  }

  return {
    content: [{ type: "text", text: result }],
  };
});

// Start the server.
const transport = new StdioServerTransport();
server.connect(transport).then(() => {
  console.error("[bullwhip-mcp] Server started on stdio");
});
