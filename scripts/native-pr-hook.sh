#!/usr/bin/env bash
set -euo pipefail

# Temporary verification for #210, never part of a release or a local check.
if [[ "$1" == before && "${RUNNER_OS:-}" == Windows &&
      "${GITHUB_HEAD_REF:-}" == codex/verify-210-windows ]]; then
  pwsh -NoProfile -NonInteractive -File tests/windows-210.ps1
fi
