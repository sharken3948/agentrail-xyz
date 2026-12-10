#!/usr/bin/env bash
set +x
set -euo pipefail

if (( $# )); then
  printf '%s\n' 'Usage: npm run validate:live' >&2
  exit 2
fi
if [[ -z ${AGENTRAIL_PHASE18_RPC_A:-} ]]; then
  IFS= read -rsp 'Provider A Base archive HTTPS URL: ' AGENTRAIL_PHASE18_RPC_A
  printf '\n'
fi
if [[ -z ${AGENTRAIL_PHASE18_RPC_B:-} ]]; then
  IFS= read -rsp 'Provider B Base archive HTTPS URL: ' AGENTRAIL_PHASE18_RPC_B
  printf '\n'
fi
export AGENTRAIL_PHASE18_RPC_A AGENTRAIL_PHASE18_RPC_B
export AGENTRAIL_PHASE18_VALIDATE=1 AGENTRAIL_X402_MODE=off AGENTRAIL_X402_LIVE_ENABLED=false
export AGENTRAIL_DEPLOYMENT=local AGENTRAIL_STORAGE=local AGENTRAIL_ORIGIN=http://127.0.0.1:3000
exec node --conditions=react-server --import tsx scripts/validate-live.ts
