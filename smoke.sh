#!/usr/bin/env bash
# Checks a running service that has loaded the supplied files. Needs curl and jq.
#
#   set -a; source .env; set +a      # the three API keys
#   ./smoke.sh http://localhost:3000
#
# It ingests the bundled files twice, which changes nothing but the run history.
set -uo pipefail

BASE="${1:-http://localhost:3000}"
: "${HARBORVIEW_AGENT_KEY:?}" "${HARBORVIEW_ADMIN_KEY:?}" "${TENANT2_AGENT_KEY:?}"
failed=0

check() { # name, expected, actual
  if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: expected $2, got $3"; failed=1; fi
}
api() { # key, path, [json body]
  curl -s -H "Authorization: Bearer $1" ${3:+-H "Content-Type: application/json" -d "$3"} "$BASE$2" | tr -d '\r'
}
code() { # key, path, [json body]
  curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $1" ${3:+-H "Content-Type: application/json" -d "$3"} "$BASE$2"
}
json() { jq -c "$1" | tr -d '\r'; }
lookup() { api "$HARBORVIEW_AGENT_KEY" /v1/members/lookup "{\"mbr_id\":\"$1\"}"; }

check "ready" 200 "$(code none /readyz)"
check "status page is open" 200 "$(code none /admin)"
check "no valid key" 401 "$(code none /v1/members)"

totals() {
  api "$HARBORVIEW_ADMIN_KEY" /v1/admin/status |
    json '[.members.total, .members.not_contactable, .open_gaps.CBP, .open_gaps["BCS-E"], .claims.total, .rejected_rows.total]'
}
check "members, blocked, CBP, BCS-E, claims, rejected" "[114,10,98,27,8,0]" "$(totals)"
for run in 1 2; do
  check "ingest again ($run) changes nothing" "[0,0,0]" \
    "$(api "$HARBORVIEW_ADMIN_KEY" /v1/ingest '{"source":"bundled"}' | json '[.members.inserted, .claims.inserted, .golden_records_changed]')"
done
check "totals after both runs" "[114,10,98,27,8,0]" "$(totals)"

check "worklist counts" \
  '{"alvarez-r":16,"brooks-t":19,"engstrom-k":16,"gomez-l":18,"huang-j":15,"jackson-d":17}' \
  "$(api "$HARBORVIEW_AGENT_KEY" /v1/care-managers | json '[.data[] | {(.id): .worklist_count}] | add')"
check "Brooks's first three" '["SYN-M-381712","SYN-M-372299","SYN-M-225340"]' \
  "$(api "$HARBORVIEW_AGENT_KEY" '/v1/care-managers/brooks-t/priorities?limit=3' | json '[.data[].member.mbr_id]')"

check "v2 opt-out blocks a member v1 allowed" '[false,["do_not_contact"],null]' \
  "$(lookup SYN-M-028424 | json '[.contactable, .contact_block_reasons, .phone]')"
check "v2 death blocks a member only v2 has" '[false,["deceased"],null]' \
  "$(lookup SYN-M-900102 | json '[.contactable, .contact_block_reasons, .phone]')"
check "stale v2 row does not replace v1" '"atlasyn-v1"' "$(lookup SYN-M-106156 | json .record_source.source)"

check "second tenant: lookup" 404 "$(code "$TENANT2_AGENT_KEY" /v1/members/lookup '{"mbr_id":"SYN-M-028424"}')"
check "second tenant: search" 0 "$(api "$TENANT2_AGENT_KEY" /v1/members | json '.data | length')"

[ "$failed" = 0 ] && echo "ALL PASSED"
exit "$failed"
