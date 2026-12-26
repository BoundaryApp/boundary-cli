#!/usr/bin/env bash
# Archive smoke run: deploy a Docker host on Scaleway, load test data, archive it (interrupting
# the copy once and resuming), check the server's resources are gone, restore it and compare
# every file's checksum and metadata with the listing taken before the archive. See README.md.
#
# Usage: e2e/archive-smoke/run.sh [--creds <file>] [--yes] [--keep]
#   --creds <file>   read credentials from <file> (default e2e/archive-smoke/.env.scaleway)
#   --yes            don't ask before creating resources
#   --keep           leave the restored server running at the end

# Commands in single quotes run on the server and expand there.
# shellcheck disable=SC2016

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BOUNDARY="$REPO/boundary-cli"
ENVIRONMENT=e2e
PROVIDER=scaleway

ASSUME_YES=0
KEEP=0
CREDS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) ASSUME_YES=1 ;;
    --keep) KEEP=1 ;;
    --creds) [ $# -ge 2 ] || { echo "--creds needs a file" >&2; exit 2; }; CREDS="$2"; shift ;;
    --creds=*) CREDS="${1#--creds=}" ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
CREDS="${CREDS:-$HERE/.env.scaleway}"
[ -f "$CREDS" ] || { echo "Missing $CREDS (see README.md), or pass --creds <file>." >&2; exit 2; }
creds_value() { sed -n "s/^[[:space:]]*$1=//p" "$CREDS" | tail -1 | tr -d '"'"'"; }
for tool in ssh ssh-keygen ssh-agent ssh-add terraform openssl curl jq pgrep; do
  command -v "$tool" >/dev/null || { echo "$tool not found" >&2; exit 2; }
done

SCW_SECRET="$(creds_value scaleway_secret_key)"
SCW_REGION="$(creds_value scaleway_region)"
SCW_ZONE="$(creds_value scaleway_zone)"
SCW_ZONE="${SCW_ZONE:-$SCW_REGION-1}"
if [ -z "$SCW_SECRET" ] || [ -z "$SCW_REGION" ]; then
  echo "$CREDS needs scaleway_access_key, scaleway_secret_key, scaleway_organization_id, scaleway_project_id and scaleway_region." >&2
  exit 2
fi

ID="$(openssl rand -hex 3)"
PROJECT="archsmoke-$ID"
NAME="$PROJECT-$ENVIRONMENT"
WORK="$HERE/.work/$ID"
WS="$WORK/ws"
LOGS="$WORK/logs"
mkdir -p "$LOGS"

echo "Run $ID: a PLAY2-PICO server named $NAME in $SCW_ZONE on your Scaleway account, archived"
echo "and restored once, with a flexible IP and a root volume snapshot."
[ "$KEEP" = 1 ] && echo "--keep: the restored server stays up and keeps costing money until you destroy it."
if [ "$ASSUME_YES" != 1 ]; then
  read -r -p "Create it? [y/N] " answer
  case "$answer" in y|Y|yes) ;; *) echo "Cancelled."; rm -rf "${WORK:?}"; exit 0 ;; esac
fi

# --- Workspace ----------------------------------------------------------------

ssh-keygen -q -t ed25519 -N '' -C "boundary-archsmoke-$ID" -f "$WORK/id_ed25519"
PUBKEY="$(cat "$WORK/id_ed25519.pub")"
cp -R "$HERE/templates" "$WS"
sed -i.bak -e "s|__PROJECT__|$PROJECT|g" -e "s|__SSH_PUBLIC_KEY__|$PUBKEY|g" "$WS/infra.json"
rm -f "$WS"/*.bak

umask 077
grep -E '^[[:space:]]*scaleway_[A-Za-z_]*=' "$CREDS" > "$WS/.env.scaleway"
cat > "$WS/.env.user_data" <<EOF
sudo_username=smoke
sudo_password=$(openssl rand -hex 16)
ssh_public_key=$PUBKEY
EOF
umask 022

eval "$(ssh-agent -s)" >/dev/null
ssh-add -q "$WORK/id_ed25519"
export BOUNDARY_SSH_IDENTITY="$WORK/id_ed25519"
unset BOUNDARY_HOST_WORKSPACE BOUNDARY_WORKSPACE_ROOT

# --- Helpers ------------------------------------------------------------------

PASSED=()
FAILED=()
TIMINGS=()
STEP=0
DEPLOYED=0
IP=""
LAST_LOG=""
LAST_STATUS=0
SNAPSHOTS=()

next_log() {
  STEP=$((STEP + 1))
  LAST_LOG="$LOGS/$(printf '%02d' "$STEP")-$1.log"
}
strip_colors() { sed -i.bak $'s/\x1b\\[[0-9;]*m//g' "$1" && rm -f "${1:?}.bak"; }

# boundary_run <log name> <args...>: run the CLI in the workspace, log its output and time.
boundary_run() {
  local name="$1" start=$SECONDS
  shift
  next_log "$name"
  echo
  echo "=== [$name] boundary-cli $*"
  (cd "$WS" && "$BOUNDARY" "$@" </dev/null) >"$LAST_LOG" 2>&1
  LAST_STATUS=$?
  strip_colors "$LAST_LOG"
  TIMINGS+=("$name: $((SECONDS - start))s")
  echo "    exit $LAST_STATUS in $((SECONDS - start))s, log: ${LAST_LOG#"$REPO"/}"
}

on_server() {
  ssh -i "$WORK/id_ed25519" -o BatchMode=yes -o ConnectTimeout=15 \
    -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$WORK/known_hosts" "root@$IP" "$@"
}

pass() { PASSED+=("$1"); echo "    PASS $1"; }
fail() { FAILED+=("$1"); echo "    FAIL $1${2:+: $2}"; }
expect_ok() { if [ "$LAST_STATUS" = 0 ]; then pass "$1"; else fail "$1" "exited $LAST_STATUS"; fi; }
check_server() {
  local check="$1"
  shift
  if on_server "$@" >>"$LOGS/server-checks.log" 2>&1; then pass "$check"; else fail "$check"; fi
}

read_ip() { IP="$(terraform -chdir="$WS/.boundary/$ENVIRONMENT/$PROVIDER" output -raw public_ip 2>/dev/null)"; }

collect_snapshots() {
  local id
  while read -r id; do [ -n "$id" ] && SNAPSHOTS+=("$id"); done < <(sed -n 's/^ *Snapshot \([^ ]*\) started$/\1/p' "$LAST_LOG")
}

# curl config on stdin keeps the secret key off the command line.
scw_get() {
  printf 'header = "X-Auth-Token: %s"\n' "$SCW_SECRET" |
    curl -sS -K - -o "$WORK/api.json" -w '%{http_code}' "https://api.scaleway.com$1"
}
leftovers() {
  local ip="$1"
  [ "$(scw_get "/instance/v1/zones/$SCW_ZONE/servers?name=$NAME")" = 200 ] &&
    jq -r --arg n "$NAME" '.servers[] | select(.name | startswith($n)) | "server \(.id) \(.name)"' "$WORK/api.json"
  [ "$(scw_get "/block/v1/zones/$SCW_ZONE/volumes?name=$NAME&page_size=100")" = 200 ] &&
    jq -r --arg n "$NAME" '.volumes[] | select(.name | startswith($n)) | "volume \(.id) \(.name)"' "$WORK/api.json"
  if [ -n "$ip" ]; then
    [ "$(scw_get "/instance/v1/zones/$SCW_ZONE/ips?per_page=100")" = 200 ] &&
      jq -r --arg a "$ip" '.ips[] | select(.address == $a) | "ip \(.id) \(.address)"' "$WORK/api.json"
  fi
}
snapshot_gone() {
  local code
  code="$(scw_get "/block/v1/zones/$SCW_ZONE/snapshots/$1")"
  [ "$code" = 404 ] && return 0
  [ "$code" = 200 ] && jq -e '.status == "deleted" or .status == "deleting"' "$WORK/api.json" >/dev/null
}

# descendants <pid>: the pid and every process under it, deepest first.
descendants() {
  local child
  for child in $(pgrep -P "$1"); do descendants "$child"; done
  echo "$1"
}

teardown() {
  local status=$?
  trap - EXIT INT TERM
  # Set when a server or snapshot may be left behind; the workspace then stays in the workspace list.
  local KEEP_LISTED=0
  echo
  if [ "${#SNAPSHOTS[@]}" -gt 0 ]; then
    boundary_run archive-cleanup archive "$ENVIRONMENT" "$PROVIDER" --cleanup --confirm "$ENVIRONMENT"
    local s
    for s in "${SNAPSHOTS[@]}"; do
      if snapshot_gone "$s"; then
        pass "archive --cleanup deletes snapshot $s"
      else
        fail "archive --cleanup deletes snapshot $s"
        # A failed archive's snapshot isn't cleanup's to delete; don't leave it billing.
        printf 'header = "X-Auth-Token: %s"\n' "$SCW_SECRET" |
          curl -sS -K - -o /dev/null -X DELETE "https://api.scaleway.com/block/v1/zones/$SCW_ZONE/snapshots/$s"
        if snapshot_gone "$s"; then echo "    Deleted snapshot $s through the API"; else echo "!!! Snapshot $s is still there. Delete it in the console." >&2; KEEP_LISTED=1; fi
      fi
    done
  fi
  if [ "$DEPLOYED" = 1 ] && [ "$KEEP" = 0 ]; then
    boundary_run destroy destroy "$ENVIRONMENT" "$PROVIDER" --force
    if [ "$LAST_STATUS" = 0 ]; then
      local left
      left="$(leftovers "$IP")"
      if [ -z "$left" ]; then
        pass "destroy leaves no server, volume or IP named $NAME"
        rm -f "${WS:?}/.env.scaleway" "${WORK:?}/id_ed25519"
      else
        fail "destroy leaves no server, volume or IP named $NAME" "$(echo "$left" | tr '\n' ';')"
      fi
    else
      echo "!!! destroy failed. Resources may still be running and costing money." >&2
      echo "!!! Retry: cd ${WS#"$REPO"/} && $BOUNDARY destroy $ENVIRONMENT $PROVIDER --force" >&2
      fail "destroy" "exited $LAST_STATUS"
      KEEP_LISTED=1
    fi
  elif [ "$DEPLOYED" = 1 ]; then
    KEEP_LISTED=1
    echo "--keep: server $IP is still running. Destroy it with:"
    echo "  cd ${WS#"$REPO"/} && $BOUNDARY destroy $ENVIRONMENT $PROVIDER --force"
  fi
  if [ "$KEEP_LISTED" = 0 ]; then
    npx tsx "$REPO/e2e/forget-workspaces.ts" "$WORK" || echo "!!! Couldn't remove this run's workspaces from the workspace list." >&2
  fi
  ssh-agent -k >/dev/null 2>&1

  echo
  echo "Timings:"
  local t
  for t in "${TIMINGS[@]+"${TIMINGS[@]}"}"; do echo "  $t"; done
  echo "Passed: ${#PASSED[@]}  Failed: ${#FAILED[@]}"
  local f
  for f in "${FAILED[@]+"${FAILED[@]}"}"; do echo "  FAIL $f"; done
  echo "Logs: ${LOGS#"$REPO"/}"
  if [ "${#FAILED[@]}" -gt 0 ] || [ "$status" != 0 ]; then exit 1; fi
  exit 0
}
trap teardown EXIT
trap 'echo "Interrupted"; exit 130' INT TERM

# --- 1. Deploy and load the data ----------------------------------------------

boundary_run user-data-generate user-data generate
[ "$LAST_STATUS" = 0 ] || { fail "user-data generate" "exited $LAST_STATUS"; exit 1; }

DEPLOYED=1
boundary_run deploy deploy "$ENVIRONMENT" "$PROVIDER" --force --skip-dns-checks
read_ip
if [ "$LAST_STATUS" != 0 ] || [ -z "$IP" ]; then fail "1 deploy" "exited $LAST_STATUS"; exit 1; fi
FIRST_IP="$IP"
echo "    Server: $IP"
check_server "1 app stack is up and healthy" \
  'for i in $(seq 1 60); do [ "$(docker inspect -f "{{.State.Health.Status}}" app-web-1 2>/dev/null)" = healthy ] && exit 0; sleep 10; done; exit 1'
check_server "1 fixture data loaded" bash -s -- "$ID" < "$HERE/server/fixture.sh"
on_server bash -s < "$HERE/server/listing.sh" > "$WORK/before.txt" 2>"$LOGS/listing-before.err" ||
  { fail "1 listing before archive"; exit 1; }
echo "    Listing: $(wc -l < "$WORK/before.txt" | tr -d ' ') lines in ${WORK#"$REPO"/}/before.txt"

# --- 2. archive --dry-run -----------------------------------------------------

boundary_run archive-dry-run archive "$ENVIRONMENT" "$PROVIDER" --dry-run
if [ "$LAST_STATUS" = 0 ] && grep -q 'Dry run: nothing was changed' "$LAST_LOG"; then
  pass "2 archive --dry-run plans without changing anything"
else
  fail "2 archive --dry-run" "exited $LAST_STATUS"
fi
check_server "2 app still running after the dry run" '[ "$(docker inspect -f "{{.State.Running}}" app-web-1)" = true ]'

# --- 3. archive, interrupted during copy --------------------------------------

next_log archive-interrupted
echo
echo "=== [archive-interrupted] boundary-cli archive $ENVIRONMENT $PROVIDER --confirm $ENVIRONMENT, Ctrl-C during copy"
start=$SECONDS
set -m
(cd "$WS" && exec "$BOUNDARY" archive "$ENVIRONMENT" "$PROVIDER" --confirm "$ENVIRONMENT" </dev/null) >"$LAST_LOG" 2>&1 &
ARCHIVE_PID=$!
set +m
interrupted=""
while kill -0 "$ARCHIVE_PID" 2>/dev/null; do
  if grep -q '\] copy$' "$LAST_LOG" 2>/dev/null; then
    sleep 2
    # What a terminal does on Ctrl-C: SIGINT to every process of the foreground job.
    # shellcheck disable=SC2046
    kill -INT $(descendants "$ARCHIVE_PID") 2>/dev/null
    interrupted=yes
    break
  fi
  sleep 0.5
done
wait "$ARCHIVE_PID"
LAST_STATUS=$?
strip_colors "$LAST_LOG"
collect_snapshots
TIMINGS+=("archive-interrupted: $((SECONDS - start))s")
echo "    exit $LAST_STATUS in $((SECONDS - start))s, log: ${LAST_LOG#"$REPO"/}"
if [ "$interrupted" = yes ] && [ "$LAST_STATUS" != 0 ]; then
  pass "3 archive stops on Ctrl-C during copy"
else
  fail "3 archive stops on Ctrl-C during copy" "interrupted=${interrupted:-no}, exit $LAST_STATUS"
fi
on_server 'docker ps --format "{{.Names}} {{.Status}}"' >>"$LOGS/server-checks.log" 2>&1
RUNNING_AFTER_INTERRUPT="$(on_server 'docker ps -q | wc -l' 2>/dev/null | tr -d ' ')"
echo "    Containers after the interrupt: $RUNNING_AFTER_INTERRUPT running"

boundary_run archive-resume archive "$ENVIRONMENT" "$PROVIDER" --resume --confirm "$ENVIRONMENT"
collect_snapshots
expect_ok "3 archive --resume finishes"
# An interrupt during copy starts the app again, so the streams copied before it are stale:
# resume must stop the app again rather than copy it while it writes.
if [ "${RUNNING_AFTER_INTERRUPT:-0}" -eq 0 ]; then
  fail "3 the interrupt starts the app again" "no containers running"
else
  pass "3 the interrupt starts the app again"
fi
if grep -q 'stop: done earlier' "$LAST_LOG"; then
  fail "3 resume stops the app again" "it skipped stop"
else
  pass "3 resume stops the app again"
fi
[ "$LAST_STATUS" = 0 ] || exit 1

# --- 4. Everything is gone, and the environment is archived ---------------------

left="$(leftovers "$FIRST_IP")"
if [ -z "$left" ]; then pass "4 no server, volume or IP named $NAME after archive"; else fail "4 resources gone after archive" "$(echo "$left" | tr '\n' ';')"; fi
STORE="$WS/.boundary/archives/$PROJECT/$ENVIRONMENT"
echo "    Store: $(du -sh "$STORE" 2>/dev/null | cut -f1) in ${STORE#"$REPO"/}"

boundary_run archive-list archive "$ENVIRONMENT" "$PROVIDER" --list
if [ "$LAST_STATUS" = 0 ] && [ "$(grep -c "  $ENVIRONMENT  $PROVIDER  " "$LAST_LOG")" = 1 ]; then pass "4 archive --list shows one archive"; else fail "4 archive --list shows one archive"; fi

boundary_run deploy-refused deploy "$ENVIRONMENT" "$PROVIDER" --force --skip-dns-checks
if [ "$LAST_STATUS" != 0 ] && grep -q 'is archived' "$LAST_LOG"; then
  pass "4 deploy refuses while archived"
else
  fail "4 deploy refuses while archived" "exited $LAST_STATUS"
fi

# --- 5. restore ---------------------------------------------------------------

boundary_run restore restore "$ENVIRONMENT" "$PROVIDER" --confirm "$ENVIRONMENT"
expect_ok "5 restore finishes"
read_ip
echo "    Server: $IP"
[ "$LAST_STATUS" = 0 ] || exit 1
# Scaleway can hand the restored server the same address; its host key is new.
ssh-keygen -q -R "$IP" -f "$WORK/known_hosts" >/dev/null 2>&1

# --- 6. Compare ---------------------------------------------------------------

on_server bash -s < "$HERE/server/listing.sh" > "$WORK/after.txt" 2>"$LOGS/listing-after.err"
if diff "$WORK/before.txt" "$WORK/after.txt" > "$WORK/listing.diff"; then
  pass "6 every path, mode, owner, link count, symlink target and checksum matches"
else
  fail "6 listing matches" "see ${WORK#"$REPO"/}/listing.diff"
fi
check_server "6 app answers with the restored page" "curl -fsS http://localhost:8080/ | grep -qx site-$ID"
check_server "6 writer appends to the restored ticks.log" \
  'f="$(docker volume inspect -f "{{.Mountpoint}}" app_appdata)/live/ticks.log"; a=$(wc -l < "$f"); sleep 3; [ "$(wc -l < "$f")" -gt "$a" ] && [ "$a" -gt 10 ]'
check_server "6 the boot page is kept beside the restored one" 'grep -qx boot /srv/site.pre-restore-*/index.html'
