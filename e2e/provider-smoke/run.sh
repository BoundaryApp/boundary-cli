#!/usr/bin/env bash
# Provider smoke run: the checks a provider passes before it moves to the supported tier
# (deploy, update, migrate resize, migrate add-volume, cost, migrate --cleanup, destroy), on a
# real server in your account. See README.md.
#
# Usage: e2e/provider-smoke/run.sh <provider> [--creds <file>] [--yes] [--keep]
#   --creds <file>   read credentials from <file> (default e2e/provider-smoke/.env.<provider>)
#   --yes            don't ask before creating resources
#   --keep           leave the server running at the end (destroy it yourself, see README.md)
#
# Only the <provider>_* lines of the credentials file are used.

# Commands in single quotes run on the server and expand there.
# shellcheck disable=SC2016

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BOUNDARY="$REPO/boundary-cli"
ENVIRONMENT=e2e

PROVIDER=""
ASSUME_YES=0
KEEP=0
CREDS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) ASSUME_YES=1 ;;
    --keep) KEEP=1 ;;
    --creds) [ $# -ge 2 ] || { echo "--creds needs a file" >&2; exit 2; }; CREDS="$2"; shift ;;
    --creds=*) CREDS="${1#--creds=}" ;;
    -*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) [ -z "$PROVIDER" ] || { echo "Only one provider" >&2; exit 2; }; PROVIDER="$1" ;;
  esac
  shift
done
[ -n "$PROVIDER" ] || { echo "Usage: $0 <provider> [--creds <file>] [--yes] [--keep]" >&2; exit 2; }
CREDS="${CREDS:-$HERE/.env.$PROVIDER}"

if [ ! -f "$CREDS" ]; then
  echo "Missing $CREDS. Put the provider's credentials there (see README.md), or pass --creds <file>." >&2
  exit 2
fi
creds_value() { sed -n "s/^[[:space:]]*$1=//p" "$CREDS" | tail -1 | tr -d '"'"'"; }
for tool in ssh ssh-keygen ssh-agent ssh-add terraform openssl curl jq; do
  command -v "$tool" >/dev/null || { echo "$tool not found" >&2; exit 2; }
done

# --- Provider hooks -----------------------------------------------------------
# Each provider sets CRED_PREFIX, FIRST_TYPE / NEXT_TYPE (what compute 1/2 and 2/4 map to),
# SSH_USER (the user that holds the deploy key at first boot) and defines:
#   provider_setup                 read and check credentials
#   provider_snapshot_gone <id>    0 when the snapshot no longer exists
#   provider_leftovers <name> <ip> print any server, volume or IP left behind; nothing when clean

case "$PROVIDER" in
  scaleway)
    CRED_PREFIX=scaleway_
    FIRST_TYPE=PLAY2-PICO
    NEXT_TYPE=PLAY2-NANO
    SSH_USER=root
    provider_setup() {
      SCW_SECRET="$(creds_value scaleway_secret_key)"
      local region zone
      region="$(creds_value scaleway_region)"
      zone="$(creds_value scaleway_zone)"
      SCW_ZONE="${zone:-$region-1}"
      if [ -z "$SCW_SECRET" ] || [ "$SCW_SECRET" = "your_scaleway_secret_key_here" ] || [ -z "$region" ]; then
        echo "$CREDS needs scaleway_access_key, scaleway_secret_key, scaleway_organization_id, scaleway_project_id and scaleway_region." >&2
        exit 2
      fi
      REGION_LABEL="$SCW_ZONE"
    }
    # curl config on stdin keeps the secret key off the command line.
    scw_get() {
      printf 'header = "X-Auth-Token: %s"\n' "$SCW_SECRET" |
        curl -sS -K - -o "$WORK/api.json" -w '%{http_code}' "https://api.scaleway.com$1"
    }
    provider_snapshot_gone() {
      local code
      code="$(scw_get "/block/v1/zones/$SCW_ZONE/snapshots/$1")"
      [ "$code" = 404 ] && return 0
      [ "$code" = 200 ] && jq -e '.status == "deleted" or .status == "deleting"' "$WORK/api.json" >/dev/null
    }
    provider_leftovers() {
      local name="$1" ip="$2"
      [ "$(scw_get "/instance/v1/zones/$SCW_ZONE/servers?name=$name")" = 200 ] &&
        jq -r --arg n "$name" '.servers[] | select(.name | startswith($n)) | "server \(.id) \(.name)"' "$WORK/api.json"
      [ "$(scw_get "/block/v1/zones/$SCW_ZONE/volumes?name=$name&page_size=100")" = 200 ] &&
        jq -r --arg n "$name" '.volumes[] | select(.name | startswith($n)) | "volume \(.id) \(.name)"' "$WORK/api.json"
      if [ -n "$ip" ]; then
        [ "$(scw_get "/instance/v1/zones/$SCW_ZONE/ips?per_page=100")" = 200 ] &&
          jq -r --arg a "$ip" '.ips[] | select(.address == $a) | "ip \(.id) \(.address)"' "$WORK/api.json"
      fi
    }
    ;;
  *)
    echo "No smoke hooks for $PROVIDER yet. Add a case to $0 (see README.md)." >&2
    exit 2
    ;;
esac

ID="$(openssl rand -hex 3)"
PROJECT="smoke-$ID"
NAME="$PROJECT-$ENVIRONMENT"
WORK="$HERE/.work/$ID"
WS="$WORK/ws"
LOGS="$WORK/logs"
mkdir -p "$LOGS"
provider_setup

echo "Run $ID: a $FIRST_TYPE server named $NAME in $REGION_LABEL on your $PROVIDER account,"
echo "resized to $NEXT_TYPE, with a 10 GB volume, two snapshots and a flexible IP."
if [ "$KEEP" = 1 ]; then
  echo "--keep: the server stays up afterwards and keeps costing money until you destroy it."
else
  echo "Everything is destroyed at the end, whether or not the checks pass."
fi
if [ "$ASSUME_YES" != 1 ]; then
  read -r -p "Create it? [y/N] " answer
  case "$answer" in y|Y|yes) ;; *) echo "Cancelled."; rm -rf "${WORK:?}"; exit 0 ;; esac
fi

# --- Workspace ----------------------------------------------------------------

ssh-keygen -q -t ed25519 -N '' -C "boundary-smoke-$ID" -f "$WORK/id_ed25519"
PUBKEY="$(cat "$WORK/id_ed25519.pub")"

cp -R "$HERE/templates" "$WS"
# Placeholders only appear in infra.json and site/; ssh keys contain no "|".
sed -i.bak -e "s|__PROJECT__|$PROJECT|g" -e "s|__SSH_PUBLIC_KEY__|$PUBKEY|g" "$WS/infra.json"
sed -i.bak -e "s|__MARKER__|smoke-v1-$ID|g" "$WS/site/index.html"
rm -f "$WS"/*.bak "$WS"/site/*.bak

umask 077
grep -E "^[[:space:]]*${CRED_PREFIX}[A-Za-z_]*=" "$CREDS" > "$WS/.env.$PROVIDER"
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
STEP=0
DEPLOY_ATTEMPTED=0
IP=""
LAST_LOG=""
LAST_STATUS=0

# boundary_run <log name> <args...>: run the CLI in the workspace, log its output.
boundary_run() {
  local name="$1"
  shift
  STEP=$((STEP + 1))
  LAST_LOG="$LOGS/$(printf '%02d' "$STEP")-$name.log"
  echo
  echo "=== [$name] boundary-cli $*"
  (cd "$WS" && "$BOUNDARY" "$@" </dev/null) >"$LAST_LOG" 2>&1
  LAST_STATUS=$?
  sed -i.bak $'s/\x1b\\[[0-9;]*m//g' "$LAST_LOG" && rm -f "${LAST_LOG:?}.bak"
  echo "    exit $LAST_STATUS, log: ${LAST_LOG#"$REPO"/}"
}

on_server() {
  ssh -i "$WORK/id_ed25519" -o BatchMode=yes -o ConnectTimeout=15 "$SSH_USER@$IP" "$@"
}

pass() { PASSED+=("$1"); echo "    PASS $1"; }
fail() { FAILED+=("$1"); echo "    FAIL $1${2:+: $2}"; }

expect_ok() {
  if [ "$LAST_STATUS" = 0 ]; then pass "$1"; else fail "$1" "exited $LAST_STATUS"; fi
}

check_server() {
  local check="$1"
  shift
  if on_server "$@" >>"$LOGS/server-checks.log" 2>&1; then pass "$check"; else fail "$check"; fi
}

# set_infra <jq filter>: edit the workspace's infra.json.
set_infra() {
  jq "$1" "$WS/infra.json" > "$WS/infra.json.tmp" && mv "$WS/infra.json.tmp" "$WS/infra.json"
}

SNAPSHOTS=()
collect_snapshots() {
  local id
  while read -r id; do [ -n "$id" ] && SNAPSHOTS+=("$id"); done < <(sed -n 's/^ *Snapshot \([^ ]*\) started$/\1/p' "$LAST_LOG")
}

teardown() {
  local status=$?
  trap - EXIT INT TERM
  # Set when a server or snapshot may be left behind; the workspace then stays in the workspace list.
  local KEEP_LISTED=0
  echo
  if [ "$DEPLOY_ATTEMPTED" = 1 ] && [ "$KEEP" = 0 ]; then
    boundary_run destroy destroy "$ENVIRONMENT" "$PROVIDER" --force
    if [ "$LAST_STATUS" = 0 ]; then
      echo "    Destroyed."
      local left
      left="$(provider_leftovers "$NAME" "$IP")"
      if [ -z "$left" ]; then
        pass "7 destroy leaves no server, volume or IP named $NAME"
        rm -f "${WS:?}/.env.$PROVIDER" "${WORK:?}/id_ed25519"
      else
        fail "7 destroy leaves no server, volume or IP named $NAME" "$(echo "$left" | tr '\n' ';')"
      fi
    else
      echo "!!! destroy failed. Resources may still be running and costing money." >&2
      echo "!!! Retry: cd ${WS#"$REPO"/} && $BOUNDARY destroy $ENVIRONMENT $PROVIDER --force" >&2
      fail "7 destroy" "exited $LAST_STATUS"
      KEEP_LISTED=1
    fi
  elif [ "$DEPLOY_ATTEMPTED" = 1 ]; then
    KEEP_LISTED=1
    echo "--keep: server $IP is still running. Destroy it with:"
    echo "  cd ${WS#"$REPO"/} && $BOUNDARY destroy $ENVIRONMENT $PROVIDER --force"
  fi
  if [ "$KEEP_LISTED" = 0 ]; then
    npx tsx "$REPO/e2e/forget-workspaces.ts" "$WORK" || echo "!!! Couldn't remove this run's workspaces from the workspace list." >&2
  fi
  ssh-agent -k >/dev/null 2>&1

  echo
  echo "Passed: ${#PASSED[@]}  Failed: ${#FAILED[@]}"
  local f
  for f in "${FAILED[@]+"${FAILED[@]}"}"; do echo "  FAIL $f"; done
  echo "Logs: ${LOGS#"$REPO"/}"
  if [ "${#FAILED[@]}" -gt 0 ] || [ "$status" != 0 ]; then exit 1; fi
  exit 0
}
trap teardown EXIT
trap 'echo "Interrupted"; exit 130' INT TERM

# --- 1. deploy ----------------------------------------------------------------

boundary_run user-data-generate user-data generate
[ "$LAST_STATUS" = 0 ] || { fail "user-data generate" "exited $LAST_STATUS"; exit 1; }

DEPLOY_ATTEMPTED=1
boundary_run deploy deploy "$ENVIRONMENT" "$PROVIDER" --force --skip-dns-checks
IP="$(terraform -chdir="$WS/.boundary/$ENVIRONMENT/$PROVIDER" output -raw public_ip 2>/dev/null)"
if [ "$LAST_STATUS" != 0 ] || [ -z "$IP" ]; then
  fail "1 deploy" "exited $LAST_STATUS"
  exit 1
fi
echo "    Server: $IP"
check_server "1 deploy serves the boot page on localhost:8080" \
  'for i in $(seq 1 30); do curl -fsS http://localhost:8080/ | grep -q smoke- && exit 0; sleep 10; done; exit 1'

# --- 2. update with a changed file --------------------------------------------

sed -i.bak "s|smoke-v1-$ID|smoke-v2-$ID|" "$WS/site/index.html" && rm -f "$WS/site/index.html.bak"
boundary_run update update "$ENVIRONMENT" "$PROVIDER"
if [ "$LAST_STATUS" = 0 ] && grep -qF "smoke-v2-$ID" "$LAST_LOG"; then
  pass "2 update delivers the changed file"
else
  fail "2 update delivers the changed file" "exited $LAST_STATUS or no smoke-v2-$ID in the log"
fi

# --- 3. migrate resize --------------------------------------------------------

set_infra '.infrastructure.compute.vcpus = 2 | .infrastructure.compute.ram_gb = 4'
boundary_run migrate-resize migrate "$ENVIRONMENT" "$PROVIDER" --confirm "$ENVIRONMENT"
collect_snapshots
expect_ok "3 migrate resizes $FIRST_TYPE to $NEXT_TYPE"
check_server "3 server has 2 CPUs after the resize" 'test "$(nproc)" = 2'
check_server "3 app answers after the resize" "curl -fsS http://localhost:8080/ | grep -q smoke-v2-$ID"

# --- 4. migrate add-volume ----------------------------------------------------

set_infra '.infrastructure.storage.external_volume.enabled = true'
boundary_run migrate-volume migrate "$ENVIRONMENT" "$PROVIDER" --confirm "$ENVIRONMENT"
collect_snapshots
expect_ok "4 migrate adds the volume and moves /srv/data"
check_server "4 volume is mounted at /mnt/data" 'findmnt -n /mnt/data'
# findmnt names a bind mount of a subdirectory as <device>[/<subdirectory>].
check_server "4 /srv/data is bind-mounted from the volume" \
  'findmnt -n -o SOURCE /srv/data | tee /dev/stderr | grep -qxF "$(findmnt -n -o SOURCE /mnt/data)[/data]"'
check_server "4 data survives the move" "curl -fsS http://localhost:8080/ | grep -q smoke-v2-$ID && grep -q smoke-v2-$ID /mnt/data/data/index.html"

# --- 5. cost ------------------------------------------------------------------

# --json prints the report on stdout and logs on stderr, so the report gets its own file.
COST_JSON="$WORK/cost.json"
STEP=$((STEP + 1))
LAST_LOG="$LOGS/$(printf '%02d' "$STEP")-cost.log"
echo
echo "=== [cost] boundary-cli cost --json --refresh --env $ENVIRONMENT"
(cd "$WS" && "$BOUNDARY" cost --json --refresh --env "$ENVIRONMENT" </dev/null) >"$COST_JSON" 2>"$LAST_LOG"
LAST_STATUS=$?
echo "    exit $LAST_STATUS, report: ${COST_JSON#"$REPO"/}"
if [ "$LAST_STATUS" != 0 ] || ! jq -e . "$COST_JSON" >/dev/null 2>&1; then
  fail "5 cost --json" "exited $LAST_STATUS or printed no JSON"
else
  # priced <type> <min count>: at least that many resources of the type have a month estimate,
  # or are named by a gap.
  priced() {
    jq -e --arg p "$PROVIDER" --arg t "$1" --argjson n "$2" '
      [.gaps[] | .remoteId // empty] as $gapIds
      | [.projects[].environments[] | select(.provider == $p) | .resources[] | select(.type == $t)
         | select((.month.amounts | length) > 0 or (.remoteId as $r | $gapIds | index($r)))]
      | length >= $n' "$COST_JSON" >/dev/null
  }
  if priced instance 1; then pass "5 cost estimates the server"; else fail "5 cost estimates the server"; fi
  if priced volume 2; then pass "5 cost estimates the root and data volumes"; else fail "5 cost estimates the root and data volumes"; fi
  if priced snapshot 1; then pass "5 cost lists the snapshots (estimate or named gap)"; else fail "5 cost lists the snapshots (estimate or named gap)"; fi
  if priced reserved_ip 1; then pass "5 cost lists the IP (estimate or named gap)"; else fail "5 cost lists the IP (estimate or named gap)"; fi
fi

# --- 6. migrate --cleanup -----------------------------------------------------

boundary_run migrate-cleanup migrate "$ENVIRONMENT" "$PROVIDER" --cleanup --confirm "$ENVIRONMENT"
expect_ok "6 migrate --cleanup"
if [ "${#SNAPSHOTS[@]}" = 0 ]; then
  fail "6 snapshots are gone" "no snapshot ids in the migrate logs"
else
  for s in "${SNAPSHOTS[@]}"; do
    if provider_snapshot_gone "$s"; then pass "6 snapshot $s is gone"; else fail "6 snapshot $s is gone"; fi
  done
fi

# --- 7. destroy runs in teardown ----------------------------------------------
