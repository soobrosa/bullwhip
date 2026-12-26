# Outstanding work

Derived from the night-shift planning notes (Sep 2026, formerly
`~/Desktop/night-shift/*.md`), reconciled against the repo on 2026-12-25.
The super-plan phases 0–6, the live-UI work, Slack v0/v1, the read-only MCP
server, and the deployment setup are all implemented. Status of the four
follow-up items as of 2026-12-25:

## 1. MCP write tools (`run_target`, `reset_marker`) — DONE

Implemented in `mcp/src/index.ts`, default off, env-gated:

- `BULLWHIP_MCP_WRITE=1` enables the two write tools; without it they are
  not listed and any call returns a "write tools are disabled" error.
- `BULLWHIP_MCP_ALLOW_TARGETS` is a comma-separated allowlist. A dated
  marker path and its short name share one entry: `sqlmesh` covers both
  `sqlmesh` and `intermediate/<date>/sqlmesh.done`.
- `run_target(target, date?)` runs `make <target>` in the project directory
  with `TODAY=<date>`, returns exit code, duration, and the output tail.
  Refuses while a `locked` file exists (single-flight with the night) and
  has a 15-minute timeout (`BULLWHIP_MCP_WRITE_TIMEOUT_SECONDS` overrides).
- `reset_marker(target, date?)` deletes the dated marker
  (`intermediate/<date>/<name>.done` plus `.fingerprint` if present, or the
  fingerprint-gated root pair `<name>`/`<name>.fingerprint` when the
  fingerprint exists). Paths are confined to the project directory.
- `nuke` is refused even if allowlisted; no shell is involved (`execFile`
  with a validated target).

## 2. Live-UI "L4" upgrades — REMOVED (won't do)

The three optional upgrades (SSE live tail, S3 upload, OpenLineage
emission) were reviewed and dropped: bullwhip runs on GitHub Actions with
no long-running local server (so SSE live tail doesn't fit), `build_site.sh`
+ GitHub Pages already publish the dashboards (so S3 upload duplicates it),
and OpenLineage has no consumer in the repo.

## 3. Close the dlt-ops evaluation decision — CLOSED

**Decision:** `logs/<date>/ledger.json` is the canonical join between the
make-level timing logs and the dlt-ops runs ledger. `pipeline/lib/run_ledger.py`
calls `dlt-ops pipeline status --json` at the end of the night, combines it
with DuckDB table row counts, and writes `ledger.json`; the dashboards and
MCP `night_stats` read `ledger.json` alongside `timing_env.log`. Rewiring
the site to query dlt-ops directly was rejected as redundant — the
projections keep reading static artifacts.

## 4. Slack interactivity — ruled out of scope

Recorded so it isn't re-litigated: slash commands / buttons that re-run
targets require a real HTTP endpoint with request verification (a server the
architecture deletes), and "run arbitrary make targets from chat" is a
footgun. Action-from-chat belongs behind the MCP write tools (item 1), not
Slack.
