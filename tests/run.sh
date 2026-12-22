#!/bin/bash
# tests/run.sh — master test runner.
#
# Runs the Python test suite and the makefile hygiene checks.

set -e

cd "$(dirname "$0")/.."

if command -v python >/dev/null 2>&1; then
    PYTHON=python
else
    PYTHON=python3
fi

# Python unit tests.
"$PYTHON" -m pytest tests/ -v
pytest_exit=$?

# Makefile hygiene: verify the example makefiles parse.
make_parse_exit=0
for example in pipeline/examples/github-health pipeline/examples/incremental_load; do
    if [ -f "$example/makefile" ]; then
        make -C "$example" -n imports SHELL=/bin/bash >/dev/null 2>&1 || make_parse_exit=1
    fi
done

# Critical path DAG generation on the primary example (if make is available).
if command -v make >/dev/null 2>&1; then
    dag_tmp="$(mktemp)"
    trap 'rm -f "$dag_tmp"' EXIT
    "$PYTHON" pipeline/lib/critical_path.py \
        --makefile-dir pipeline/examples/github-health \
        --targets "imports backup cleanup" \
        --dag-output "$dag_tmp" \
        --print-waves >/dev/null
fi

# MCP server build and stdio tests (when node and mcp dependencies are present).
mcp_exit=0
if command -v node >/dev/null 2>&1 && [ -d mcp/node_modules ]; then
    npm test --prefix mcp || mcp_exit=1
fi

exit $((pytest_exit + make_parse_exit + mcp_exit))
