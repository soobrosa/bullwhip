# bullwhip: standalone batch pipeline CLI

> Nightly batch data pipelines built from cron, GNU Make, dlt-ops, and SQLMesh
> — where task success is not data success.

Read live daily GitHub Trending results as JSON or run the offline demo
with `uvx`. No manual clone, PyPI release, or credentials required.

## Daily GitHub Trending JSON

```bash
uvx --python 3.12 --from git+https://github.com/soobrosa/bullwhip.git@main bullwhip daily
```

`daily` prints one JSON object with the snapshot's UTC `date`, its `source`,
and `repos` in GitHub Trending rank order. Each repo has its rank, name
(`full_name`), total stars, stars gained that day, and language. It reads the
latest successful live snapshot published by the nightly workflow, scheduled
for 03:00 UTC. Unlike `demo`, it needs an internet connection but doesn't run
the pipeline or use a GitHub token.

Use `daily --date YYYY-MM-DD` to read a specific published day. If a nightly
run fails or hasn't published yet, `daily` still reports the last published
date. A missing requested date exits nonzero. History begins when this export
is first deployed and is retained with the nightly logs (best effort).

## Try it with `uvx`

From any directory on Linux or macOS with [uv](https://docs.astral.sh/uv/),
Git, GNU Make, and Bash:

```bash
uvx --python 3.12 --from git+https://github.com/soobrosa/bullwhip.git@main bullwhip demo --json
```

`uvx` installs the CLI from GitHub into its own environment. There is no
checkout to manage and no PyPI release to install. The first invocation needs
network access to install dependencies. The demo itself uses local fixture
data, runs Make, dlt-ops, and SQLMesh, and writes a DuckDB warehouse and logs
in a new temporary directory. It does not use GitHub credentials or start a
service.

For an LLM or script, `--json` returns one object on stdout. Check
`ledger.records_loaded`, `ledger.errors`, and `repos` for the data outcome.
`dag.targets` describes the executed pipeline's dependency graph, and `logs`
points to the attempt, timing, and per-target logs. To read the same result
without rerunning the pipeline:

```bash
uvx --python 3.12 --from git+https://github.com/soobrosa/bullwhip.git@main bullwhip inspect "<directory from demo JSON>" --json
```

Omit `--json` for a short human-readable summary. Pass `demo --directory PATH`
to choose where the demo writes files; the directory must not already exist.
The workspace is kept for inspection. Failures exit nonzero and report
diagnostics on stderr. To use a fixed version, replace `@main` with a Git
commit SHA.

## Why

Bullwhip combines **cron, GNU Make, dlt-ops, and SQLMesh** for nightly
batch pipelines. It keeps the scheduling design of the
[original night-shift](https://github.com/soobrosa/night-shift)
(6Wunderkinder, 2013) and replaces its workers with modern tools.

Every data team eventually needs a nightly batch pipeline: pull data,
transform it, publish it. The default choices are heavyweight orchestrators
(Airflow, Dagster) that demand their own infra and a dedicated operator, or a
lone cron job that fails silently at 3am. bullwhip is for the space between:
a small, boring, ownable pipeline one person can fully understand — and that
tells you when the *data* is wrong, not just when the *code* is.

## What it is, what it isn't

It is:

- A framework composing proven tools — cron + GNU Make + dlt-ops + SQLMesh +
  DuckDB — no new runtime to learn.
- Three honest ledgers (*what ran*, *what data arrived*, *what transforms
  completed*); the dashboards and agent access are read-only projections of
  them, never new state.
- Built on the idea that **task success is not data success**: after every
  run it records real row counts and load errors, so a green build with zero
  records shows up as a failure.
- Hygienic by default: content-hash fingerprints (re-running with edited
  logic can't silently no-op against yesterday's marker) and
  critical-path-aware scheduling (slow targets start first).

It isn't:

- An orchestrator platform — no UI for authoring; the DAG is a Makefile you
  edit by hand.
- For streaming or intra-day data — strictly nightly batch.
- A distributed system — one machine, one DuckDB file.
- A product or SaaS — the demo runs locally, and you own your production
  configuration and data.

The rest of this README is the reference.

## Architecture

```
cron (every 30 min, 00:00–06:00)
  └─ run_workflow.sh          single-flight, bounded attempts, attempt logs
       └─ make -k -j N        the ONLY place cross-system edges exist
            ├─ dlt ingest targets ────▶ warehouse tables (dlt state in destination)
            ├─ sqlmesh.done marker ───▶ sqlmesh run (interval state in warehouse)
            ├─ exports / backups      (fingerprint-gated markers)
            └─ notifications
```

### Division of labor

| Concern | Owner |
|---|---|
| Cadence, retries, locking, attempt logs | cron + `run_workflow.sh` |
| DAG across heterogeneous steps | make |
| Dependency graph inside the warehouse | SQLMesh |
| Incremental state, backfills, restatements | dlt-ops (ingest) / SQLMesh (transform) |
| Data quality | dlt-ops assertions + SQLMesh audits |
| EL ops (validate, gates, ledger, checkpoints, drift) | dlt-ops |
| Metaprogramming | SQLMesh macros + Python models |
| Priority + content sensitivity at the make layer | the three Mara organs |
| Observability / notification / agent access | projections of the ledgers |

## Configure a production pipeline from the source tree

### 1. Install dependencies

```bash
pip install -e ".[dev]"                # Python: dlt, dlt-ops, SQLMesh, DuckDB
cd mcp && npm install && npm run build  # MCP server: @modelcontextprotocol/sdk
# The dashboards in web/ are plain HTML + vanilla JS — nothing to install or build.
```

### 2. Configure

```bash
cp config/bullwhip.sh.sample config/bullwhip.sh
cp config/duckdb.sh.sample config/duckdb.sh
# Edit config/bullwhip.sh: set BULLWHIP_TARGETS, parallel jobs, etc.
# Edit config/duckdb.sh: set DUCKDB_PATH and DATABASE
```

The ingested data ships as Parquet under `pipeline/data/` (a few KiB, committed).  The
DuckDB warehouse is ephemeral — gitignored, rebuilt from `pipeline/data/` whenever it
is missing — so the first `make imports` in `pipeline/examples/github-health/` (or
`make restore`) recreates it and `query.py` works immediately. `logs/` is
ignored, so the dashboards need at least one local or Actions night.

### 3. Run

```bash
# Run the workflow manually:
bash pipeline/lib/run_workflow.sh

# Or set up cron:
# */30 0-5 * * * bash /path/to/project/pipeline/lib/run_workflow.sh

# Or let GitHub Actions be the cron: .github/workflows/nightly.yml runs the
# same script at 03:00 UTC daily, keeps dlt state + logs in the Actions cache
# (rebuilding warehouse.duckdb from pipeline/data/*.parquet), and publishes
# web/ + logs/ to GitHub Pages when Pages is enabled (Settings → Pages →
# Source: GitHub Actions).  Push and it runs.
```

### 4. Watch

The dashboards are live on GitHub Pages, rebuilt from the latest night's
artifacts by every run of `nightly.yml`:

[picker](https://soobrosa.info/bullwhip/web/index.html?project=pipeline/examples/github-health)
· [a](https://soobrosa.info/bullwhip/web/a.html)
· [b](https://soobrosa.info/bullwhip/web/b.html)
· [c](https://soobrosa.info/bullwhip/web/c.html)
· [d](https://soobrosa.info/bullwhip/web/d.html)
· [e](https://soobrosa.info/bullwhip/web/e.html)
· [f](https://soobrosa.info/bullwhip/web/f.html)

Locally:

```bash
# Serve the repo root (dashboards + logs + artifacts):
python -m http.server 8765 -d .
# Open: http://localhost:8765/web/index.html
```

Six dashboards read the same night's artifacts (`status.json`,
`timing_env.log`, `ledger.json`, `dag.json`, per-target logs); pick one in the
browser via `?project=<dir>&date=<date>`:

| Dashboard | Idea |
|---|---|
| `web/a.html` | Faithful port of the original Flask look: command Gantt + log debugging |
| `web/b.html` | Observable Plot Gantt + ELK-laid-out DAG with the critical path highlighted |
| `web/c.html` | Mara-style outcome ledger: make exits vs the dlt-ops runs ledger vs warehouse row counts |
| `web/d.html` | Dataroom-style monochrome dashboard: progress/NOW hero, vitals, activity feed, log tree |
| `web/e.html` | A's command Gantt + log debugging views in D's monochrome language |
| `web/f.html` | E with every redundant or non-informative element removed |

`BULLWHIP_LIVE_UI=1` starts the same server automatically during the night.
The pages use relative paths and `logs/index.json` for the night picker, so
`web/build_site.sh` can drop them on any static host (the Action does this
for GitHub Pages). Real screenshots from genuine runs are in `docs/visuals/`.

### 5. Agent access

```json
{
  "mcpServers": {
    "bullwhip": {
      "command": "node",
      "args": ["/path/to/bullwhip/mcp/dist/src/index.js"]
    }
  }
}
```

Defaults to `pipeline/examples/github-health` (set `BULLWHIP_PROJECT_DIR` to point
at another project).

Write tools are off by default. Set `BULLWHIP_MCP_WRITE=1` and
`BULLWHIP_MCP_ALLOW_TARGETS=imports,backup` to expose `run_target` (runs one
allowlisted `make` target) and `reset_marker` (deletes that target's dated
marker / fingerprint so make re-runs it). `nuke` is never allowed, and
`run_target` refuses while the project is locked.

## The components

### Scheduler skeleton (`pipeline/lib/`)

- **`run_workflow.sh`** — cron entry point. Single-flight, bounded attempts (default 23), attempt logs, `status.json` heartbeat.
- **`boilerplate.mk`** — included by user Makefiles. Dated targets, the tracking shell, extensible `scaffold`/`nuke`/`cleanup`/`backup` targets.
- **`tracking_shell.py`** — vendored, self-contained. Wraps every make recipe: tees output to per-target logs, writes BEGIN/END JSON to `timing_env.log`. No external dependencies.

### Workers (`pipeline/lib/`)

- **`run_pipeline.py`** — thin dlt wrapper CLI, kept as a fallback for simple cases. The primary EL path is `dlt-ops pipeline run`.
- **`connections.py`** — connector registry. DuckDB, MotherDuck, BigQuery, ClickHouse. One config file per connector, same `export KEY="VAL"` convention.
- **`dlt_ops_fallback.py`** — escape hatch only. If `dlt-ops` ever breaks, swap `dlt-ops pipeline run` for this in the makefile. Deliberately incomplete — the full feature set is why we depend on `dlt-ops`.
- **`warehouse_parquet.py`** — export/restore. `export` writes the dataset's raw tables to `pipeline/data/*.parquet` (the durable copy, run nightly as `backup`); `restore` rebuilds the ephemeral warehouse from them when the file is missing.

### Mara organs (`pipeline/lib/`)

- **`critical_path.py`** — parses the make DAG (`make -pnr`), reads historical durations from `timing_env.log` (summed per target per night), computes longest-downstream-path per target, emits `dag.json` (shared with the UI) and `.WAIT` waves (requires gmake >= 4.4).
- **`fingerprint.py`** — SHA-256 over (recipe + content deps). Stored beside each dated marker. A boilerplate helper refreshes the marker and exits 0 when unchanged. Fixes the silent failure where re-running with edited logic no-ops against yesterday's marker.
- **`run_ledger.py`** — the outcome record. After make finishes, snapshots `dlt-ops pipeline status --json` (runs, records extracted/loaded, errors) and DuckDB row counts into `logs/<date>/ledger.json`. Answers "did the data arrive", not just "did make exit 0".

### Transform layer (`pipeline/sqlmesh/`)

- **`config.yaml`** — one gateway per connector, reusing config files for credentials. The nightly recipe runs `plan --no-prompts --auto-apply` (bootstrap, no-op when unchanged) followed by `run` (evaluate completed intervals).
- **`models/`** — SQL models with audits. Replace the old ERB SQL templates.
- **`macros/`** — Python macros, replacing the old `post_process` Ruby blocks.

### Dashboards (`web/`)

Plain HTML + vanilla JS modules, no build step, no dependencies (option B pulls
Observable Plot + elkjs from the CDN). All six consume `web/shared.js`, which
loads one night's artifacts and derives a single view model: commands from
`timing_env.log` BEGIN/END pairs, per-target state, night state, ledger runs
matched to make targets, and the critical chain from `dag.json`.

- **Live mode** — `a/b/d.html` re-fetch every 3s while the night is running.
- **Archive mode** — pass `?date=<past night>` to inspect history.
- The original Flask UI's Gantt and log-debugging views survive as option A.

### MCP server (`mcp/`)

TypeScript, stdio transport. Six read-only tools, plus two opt-in write tools
(`run_target`, `reset_marker`, see Agent access above):

| Tool | What it answers |
|---|---|
| `night_status` | Is the scheduler alive? What attempt are we on? |
| `night_stats` | How many records were extracted/loaded? What are the table row counts and data-layer errors? |
| `list_targets` | What ran, what's running, what failed? |
| `night_summary` | Give me the digest: counts, runtime, failures, data stats, critical path |
| `get_target_log` | Show me the log for target X |
| `explain_critical_path` | Why is the night ordered the way it is? |

The status and stats surfaces have direct parity:

| Static JSON API | MCP |
|---|---|
| `logs/<date>/status.json` | `night_status(date?)` (same fields, plus derived heartbeat age and liveness) |
| `logs/<date>/ledger.json` | `night_stats(date?)` (same runs, record counts, table counts, and errors) |

### Notifications (`pipeline/lib/`)

- **`notify_slack.py`** — v0 failure ping (stdlib webhook, zero deps) + v1 morning digest with per-target duration vs. historical average. The webhook URL is the credential: locally set `SLACK_WEBHOOK_URL` in `config/bullwhip.sh`; on GitHub Actions it comes from the `SLACK_WEBHOOK_URL` secret (already wired in `nightly.yml`, a silent no-op until the secret exists).

## The three ledgers

| Ledger | What it answers | Where |
|---|---|---|
| `timing_env.log` | What ran at 3am and how long | `logs/<date>/timing_env.log` |
| dlt-ops state | Which source window is loaded + runs ledger | destination `_dlt_loads`/`_dlt_state`/`_dlt_ops_runs` |
| SQLMesh state | Which transform intervals are complete | warehouse `.sqlmesh/` |

None subsumes another. The UI and Slack are read-only projections of these ledgers. MCP is read-only by default; its opt-in write tools act through the same make markers and never add a state store.

## Docker

```bash
docker compose build
docker compose run bullwhip bash    # interactive
docker compose up bullwhip          # run the workflow
```

The Dockerfile builds GNU Make 4.4.1 from source (for `.WAIT` wave support).

## Deployment

Three ways to schedule the night; the container image builds itself.

| Scheduler | Status | Needs |
|---|---|---|
| GitHub Actions (`.github/workflows/nightly.yml`) | primary, verified locally | just push; optionally the `SLACK_WEBHOOK_URL` secret |
| Host cron | works as documented | a crontab line |
| Kubernetes CronJob (`config/k8s/cronjob.yaml`) | written, not applied | an image in a registry |

`.github/workflows/ci.yml` runs `tests/run.sh` (pytest, makefile checks, and
MCP tests) plus `tests/test_uvx_cli.py` on every pull request and push to `main`
(`main` requires a pull request with a passing `test` check before merging).

`.github/workflows/docker.yml` runs on every push to `main`: it checks whether
`ghcr.io/<owner>/<repo>:latest` exists and, only when missing, builds and
pushes it (plus a SHA-pinned tag) using the workflow's own `GITHUB_TOKEN` with
`packages: write`. Nothing to configure. Keep the `image:` in
`config/k8s/cronjob.yaml` pointing at the same `ghcr.io/<owner>/<repo>` name.

`pipeline/data/*.parquet` is the durable copy of the ingested data; `warehouse.duckdb`
is rebuilt from it whenever missing, so a cache eviction or fresh clone costs
a re-ingest (the sources merge on primary keys, so it's idempotent) plus a
model refresh — not data loss.

## Lineage

What bullwhip descends from and what it took:

| Ancestor | What bullwhip took | Link |
|---|---|---|
| **night-shift** (soobrosa) | The whole shape: cron + make, `run_workflow.sh` (single-flight, bounded attempts, attempt logs), `boilerplate.mk`, dated `intermediate/<date>/` markers, `timing_env.log`, `attempt_log_sizes.py`, the Flask UI's Gantt and log-debugging views (option A, carried into E and F) | https://github.com/soobrosa/night-shift |
| **trackingshell** (Wunderlist) | `pipeline/lib/tracking_shell.py` is a self-contained rewrite of its make-shell idea: wrap every recipe, tee per-target logs, BEGIN/END records | https://github.com/wunderlist/trackingshell |
| **Mara** (mara-pipelines) | The three "organs": critical-path priority for make (`critical_path.py`), content-hash cache keys (`fingerprint.py`), and the outcome record "task success is not data success" (`run_ledger.py`, dashboard C) | https://github.com/mara/mara-pipelines |
| **dataroom** (soobrosa) | The monochrome dashboard language of D, E and F: tokens, hairline grid, progress/NOW hero, vitals cells, hatched running bars, tree + preview | https://github.com/soobrosa/dataroom |

## Built on

Runtime, Python (`pyproject.toml`):

| Dependency | By | Role here |
|---|---|---|
| **dlt** (`dlt[duckdb]`) | dltHub | Extract + load; the `github_health` source, schema inference, merge loads |
| **dlt-ops** | [Earlybird](https://github.com/earlybirdvc/dlt-ops) | Project validation, `pipeline run`, runs ledger `_dlt_ops_runs`, schema-drift reconcile, backfill |
| **SQLMesh** (`sqlmesh[duckdb]`) | Tobiko Data | Transform models, intervals, audits, `plan`/`run` |
| **DuckDB** | DuckDB Foundation / DuckDB Labs | The single warehouse file both tools share |
| Optional extras | | `dlt[postgres]`, `dlt[bigquery]` + `google-cloud-bigquery`, `dlt[clickhouse]` + `clickhouse-connect` |

Runtime, non-Python:

| Dependency | Role here |
|---|---|
| **GNU Make** | The DAG. 3.81 (macOS) works; 4.4+ for `.WAIT` waves (Docker image, Ubuntu runners) |
| **bash** + **cron**, or **GitHub Actions** | Cadence. Actions used: `actions/checkout`, `actions/setup-python`, `astral-sh/setup-uv`, `actions/cache`, `actions/upload-artifact`, `actions/upload-pages-artifact`, `actions/configure-pages`, `actions/deploy-pages` |
| **uv** (Astral) | Dependency install in the Action |
| **GitHub REST API** | The example's data source (`GITHUB_TOKEN` in the Action, a PAT locally, or `GITHUB_HEALTH_FIXTURE=1` for none) |
| **Slack incoming webhooks** | Optional failure ping / morning digest |
| **Python 3.11–3.13** | The runtime (Python 3.12 recommended for `uvx`) |

Dashboards and agent access:

| Dependency | Role here |
|---|---|
| **Observable Plot** (`@observablehq/plot@0.4`, jsDelivr) | Dashboard B's Gantt |
| **elkjs** (`elkjs@0.8.2`, jsDelivr) | Dashboard B's DAG layout |
| **@modelcontextprotocol/sdk** | `mcp/` server (TypeScript) |
| Any static file server / GitHub Pages | The dashboards are plain HTML + vanilla JS; `python3 -m http.server` locally |

Dev only: `pytest`, `pytest-cov`, TypeScript + `@types/node` (mcp), Homebrew
`make` (GNU 4.4 on macOS), headless Chrome (the screenshots in `docs/visuals/`).

## Project docs

- [Kickoff prompt](docs/kickoff-prompt.md): What to paste into a coding agent
  to start from an empty repo.
- [Build specification](docs/build-spec.md): Requirements and acceptance
  checks for building Bullwhip from scratch.
- [AGENTS.md](AGENTS.md): Instructions for coding agents working in this repo.

For usage, see the [LLM-readable guide](llms.txt) or the
[pipeline tutorial](docs/tutorial.md).

## Testing

```bash
uv run --no-project --python 3.12 --with '.[dev]' bash tests/run.sh                          # unit tests + makefile checks + MCP tests
BULLWHIP_TEST_UVX=1 uv run --no-project --python 3.12 --with '.[dev]' python -m pytest tests/test_uvx_cli.py -q  # uvx packaging smoke test
npm test --prefix mcp                                                                        # MCP build + stdio tests only
```

## License

MIT
