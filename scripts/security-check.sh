#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(git rev-parse --show-toplevel)"

for tool in gitleaks semgrep osv-scanner npm; do
  command -v "$tool" >/dev/null || { printf 'Required scanner unavailable: %s\n' "$tool" >&2; exit 2; }
done

gitleaks git --config .gitleaks.toml --log-opts=--all --no-banner --redact=100 .
gitleaks dir --config .gitleaks.toml --no-banner --redact=100 .
semgrep scan --config .semgrep.yml --metrics=off --disable-version-check --error .

# Include development tools because build-time dependencies also execute in CI.
npm audit --audit-level=critical --ignore-scripts

# OSV cross-checks other reported advisory severities. An unavailable scan is an error.
osv_status=0
osv-scanner scan source --lockfile package-lock.json --verbosity error || osv_status=$?
case "$osv_status" in
  0) ;;
  1) printf '%s\n' 'OSV reported dependency advisories. Review their relevance and severity.' ;;
  *) exit "$osv_status" ;;
esac
