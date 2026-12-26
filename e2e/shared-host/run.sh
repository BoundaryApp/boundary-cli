#!/usr/bin/env bash
# End-to-end test for shared hosts (docs/SHARED_HOSTS.md) on a real Vultr server.
#
# Usage: e2e/shared-host/run.sh [--yes] [--keep] [--creds <file>]
#   --yes            don't ask before creating the server
#   --keep           leave the server running at the end (destroy it yourself, see README.md)
#   --creds <file>   read Vultr credentials from <file> (default e2e/shared-host/.env.vultr)
#
# Only the vultr_* lines of the credentials file are used.

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BOUNDARY="$REPO/boundary-cli"
ENVIRONMENT=e2e
PROVIDER=vultr

ASSUME_YES=0
KEEP=0
CREDS="$HERE/.env.vultr"
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) ASSUME_YES=1 ;;
    --keep) KEEP=1 ;;
    --creds) [ $# -ge 2 ] || { echo "--creds needs a file" >&2; exit 2; }; CREDS="$2"; shift ;;
    --creds=*) CREDS="${1#--creds=}" ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ ! -f "$CREDS" ]; then
  echo "Missing $CREDS. Copy env.vultr.example there and set vultr_api_key and vultr_region, or pass --creds <file>." >&2
  exit 2
fi
creds_value() { sed -n "s/^[[:space:]]*$1=//p" "$CREDS" | tail -1 | tr -d '"'"'"; }
API_KEY="$(creds_value vultr_api_key)"
REGION="$(creds_value vultr_region)"
if [ -z "$API_KEY" ] || [ "$API_KEY" = "your_vultr_api_key_here" ]; then
  echo "$CREDS has no vultr_api_key." >&2
  exit 2
fi
if [ -z "$REGION" ]; then
  echo "$CREDS has no vultr_region; deploy would prompt for one." >&2
  exit 2
fi
for tool in ssh ssh-keygen ssh-agent ssh-add terraform openssl; do
  command -v "$tool" >/dev/null || { echo "$tool not found" >&2; exit 2; }
done

ID="$(openssl rand -hex 3)"
HOST_PROJECT="e2e-host-$ID"
APP_PROJECT="e2e-app-$ID"
INTRUDER_PROJECT="e2e-intruder-$ID"
SUDO_USER_NAME=e2e
# BOUNDARY_PROJECT_DIR_<NAME>: upper-case, non-alphanumerics to _ (src/utils/host-registry.ts)
var_for() { echo "BOUNDARY_PROJECT_DIR_$(echo "$1" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9\n' '_')"; }
HOST_DIR_VAR="$(var_for "$HOST_PROJECT")"
APP_DIR_VAR="$(var_for "$APP_PROJECT")"

WORK="$HERE/.work/$ID"
LOGS="$WORK/logs"
mkdir -p "$LOGS"

echo "Run $ID: a vc2-1c-1gb server in $REGION on your Vultr account, project $HOST_PROJECT."
if [ "$KEEP" = 1 ]; then
  echo "--keep: the server stays up afterwards and keeps costing money until you destroy it."
else
  echo "The server is destroyed at the end, whether or not the checks pass."
fi
if [ "$ASSUME_YES" != 1 ]; then
  read -r -p "Create it? [y/N] " answer
  case "$answer" in y|Y|yes) ;; *) echo "Cancelled."; rm -rf "${WORK:?}"; exit 0 ;; esac
fi

# --- Workspaces -------------------------------------------------------------

ssh-keygen -q -t ed25519 -N '' -C "boundary-e2e-$ID" -f "$WORK/id_ed25519"
PUBKEY="$(cat "$WORK/id_ed25519.pub")"

for ws in host attached intruder; do
  cp -R "$HERE/templates/$ws" "$WORK/$ws"
  # Placeholders only appear in infra.json; ssh keys contain no "|".
  sed -i.bak \
    -e "s|__HOST_PROJECT__|$HOST_PROJECT|g" \
    -e "s|__APP_PROJECT__|$APP_PROJECT|g" \
    -e "s|__INTRUDER_PROJECT__|$INTRUDER_PROJECT|g" \
    -e "s|__HOST_DIR_VAR__|$HOST_DIR_VAR|g" \
    -e "s|__SSH_PUBLIC_KEY__|$PUBKEY|g" \
    "$WORK/$ws/infra.json"
  rm -f "${WORK:?}/${ws:?}/infra.json.bak"
done

# Only the host workspace gets credentials. The attached workspaces take sudo_username from it.
umask 077
grep -E '^[[:space:]]*vultr_[A-Za-z_]*=' "$CREDS" > "$WORK/host/.env.vultr"
cat > "$WORK/host/.env.user_data" <<EOF
sudo_username=$SUDO_USER_NAME
sudo_password=$(openssl rand -hex 16)
ssh_public_key=$PUBKEY
EOF
umask 022

# deploy's SSH probes pass no identity file, so the throwaway key goes in a private agent.
eval "$(ssh-agent -s)" >/dev/null
ssh-add -q "$WORK/id_ed25519"
export BOUNDARY_SSH_IDENTITY="$WORK/id_ed25519"
unset BOUNDARY_HOST_WORKSPACE BOUNDARY_WORKSPACE_ROOT

# --- Helpers ----------------------------------------------------------------

PASSED=()
FAILED=()
STEP=0
DEPLOY_ATTEMPTED=0
IP=""

# boundary <workspace> <log name> <args...>: run the CLI in a workspace, log its output.
boundary_in() {
  local ws="$1" name="$2"
  shift 2
  STEP=$((STEP + 1))
  LAST_LOG="$LOGS/$(printf '%02d' "$STEP")-$name.log"
  echo
  echo "=== [$name] boundary-cli $* (in $ws)"
  (cd "$WORK/$ws" && "$BOUNDARY" "$@" </dev/null) >"$LAST_LOG" 2>&1
  LAST_STATUS=$?
  # Strip colour codes so patterns match.
  sed -i.bak $'s/\x1b\\[[0-9;]*m//g' "$LAST_LOG" && rm -f "${LAST_LOG:?}.bak"
  echo "    exit $LAST_STATUS, log: ${LAST_LOG#"$REPO"/}"
  return 0
}

on_server() {
  ssh -i "$WORK/id_ed25519" -o BatchMode=yes -o ConnectTimeout=15 "$SUDO_USER_NAME@$IP" "$@"
}

pass() { PASSED+=("$1"); echo "    PASS $1"; }
fail() { FAILED+=("$1"); echo "    FAIL $1${2:+: $2}"; }

# expect_ok <check> [pattern...]: last command exited 0 and its log has every pattern.
expect_ok() {
  local check="$1"
  shift
  if [ "$LAST_STATUS" != 0 ]; then fail "$check" "exited $LAST_STATUS"; return; fi
  local p
  for p in "$@"; do
    grep -qF -- "$p" "$LAST_LOG" || { fail "$check" "log has no \"$p\""; return; }
  done
  pass "$check"
}

# expect_refused <check> <pattern...>: last command failed and its log has every pattern.
expect_refused() {
  local check="$1"
  shift
  if [ "$LAST_STATUS" = 0 ]; then fail "$check" "exited 0"; return; fi
  local p
  for p in "$@"; do
    grep -qF -- "$p" "$LAST_LOG" || { fail "$check" "log has no \"$p\""; return; }
  done
  pass "$check"
}

check_server() {
  local check="$1"
  shift
  if on_server "$@" >>"$LOGS/server-checks.log" 2>&1; then pass "$check"; else fail "$check"; fi
}

teardown() {
  local status=$?
  trap - EXIT INT TERM
  # Set when a server or snapshot may be left behind; the workspace then stays in the workspace list.
  local KEEP_LISTED=0
  echo
  if [ "$DEPLOY_ATTEMPTED" = 1 ] && [ "$KEEP" = 0 ]; then
    boundary_in host destroy destroy "$ENVIRONMENT" "$PROVIDER" --force
    if [ "$LAST_STATUS" = 0 ]; then
      echo "    Server destroyed."
      rm -f "${WORK:?}/host/.env.vultr" "${WORK:?}/id_ed25519"
    else
      echo "!!! destroy failed. The server may still be running and costing money." >&2
      echo "!!! Retry: cd ${WORK#"$REPO"/}/host && $BOUNDARY destroy $ENVIRONMENT $PROVIDER --force" >&2
      FAILED+=("destroy")
      KEEP_LISTED=1
    fi
  elif [ "$DEPLOY_ATTEMPTED" = 1 ]; then
    KEEP_LISTED=1
    echo "--keep: server $IP is still running. Destroy it with:"
    echo "  cd ${WORK#"$REPO"/}/host && $BOUNDARY destroy $ENVIRONMENT $PROVIDER --force"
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

# --- Run --------------------------------------------------------------------

boundary_in host user-data-generate user-data generate
expect_ok "user-data generate keeps the registry setup" "Wrote"
grep -q "install -d -m 1777 /var/lib/boundary/projects" "$WORK/host/user_data.tftpl" \
  || fail "BOUNDARY-CUSTOM region survived generate"

DEPLOY_ATTEMPTED=1
boundary_in host deploy deploy "$ENVIRONMENT" "$PROVIDER" --force --skip-dns-checks
expect_ok "host deploy"
IP="$(terraform -chdir="$WORK/host/.boundary/$ENVIRONMENT/$PROVIDER" output -raw public_ip 2>/dev/null)"
if [ "$LAST_STATUS" != 0 ] || [ -z "$IP" ]; then
  echo "Deploy failed; skipping the remaining checks." >&2
  exit 1
fi
echo "    Server: $IP"

check_server "registry created at boot with mode 1777" \
  'test "$(stat -c %a /var/lib/boundary/projects)" = 1777'

boundary_in host host-update update "$ENVIRONMENT" "$PROVIDER"
expect_ok "host update" "Update completed" "server started" "$HOST_DIR_VAR=/home/$SUDO_USER_NAME/host"

boundary_in attached attached-update update "$ENVIRONMENT" "$PROVIDER"
expect_ok "attached update reaches the host's server" \
  "Attached to: $HOST_PROJECT" \
  "Target IP: $IP ($HOST_PROJECT's deployment)" \
  "Remote workdir: /home/$SUDO_USER_NAME/app" \
  "Other projects on this server: $HOST_PROJECT"
expect_ok "attached project calls the host project on localhost" "localhost call to host project: ok"
expect_ok "attached project reads the host project through a relative path" "relative path to host project: ok"
expect_ok "attached project gets $HOST_DIR_VAR" "$HOST_DIR_VAR: ok"
expect_ok "local step in attached project reaches the server" "local step reached the server: ok"

check_server "registry lists both projects as succeeded" \
  "for p in $HOST_PROJECT $APP_PROJECT; do grep -q '\"status\":\"succeeded\"' /var/lib/boundary/projects/\$p.json || exit 1; done; grep -q '\"attached_to\":\"$HOST_PROJECT\"' /var/lib/boundary/projects/$APP_PROJECT.json"

boundary_in host host-update-again update "$ENVIRONMENT" "$PROVIDER"
expect_ok "host update sees the attached project" \
  "server already running" \
  "Other projects on this server: $APP_PROJECT" \
  "$APP_DIR_VAR=/home/$SUDO_USER_NAME/app"

boundary_in intruder intruder-update update "$ENVIRONMENT" "$PROVIDER"
expect_refused "overlapping workdir and port are refused" \
  "overlaps $HOST_PROJECT's workdir /home/$SUDO_USER_NAME/host" \
  "port 8080 already used by $HOST_PROJECT"
# update lists its steps before the conflict check; a step that ran has a "[1/1]" header.
if grep -qF "[1/1] run:" "$LAST_LOG"; then fail "refused update ran no steps"; else pass "refused update ran no steps"; fi
check_server "refused project left no registry entry" "test ! -e /var/lib/boundary/projects/$INTRUDER_PROJECT.json"

boundary_in intruder intruder-sync-files sync-files "$ENVIRONMENT" "$PROVIDER"
expect_refused "sync-files into another project's workdir is refused" \
  "Refusing to sync into another project's workdir" \
  "inside $HOST_PROJECT's workdir"
check_server "refused sync-files uploaded nothing" "test ! -e /home/$SUDO_USER_NAME/host/www/intruder.txt"

check_server "server lock is free after the runs" "test ! -e /run/lock/boundary-update"

on_server "mkdir /run/lock/boundary-update && printf '%s' '{\"project\":\"e2e-fake-holder\",\"environment\":\"e2e\",\"user\":\"e2e\",\"started_at\":\"2026-01-01T00:00:00Z\",\"token\":\"fake\"}' > /run/lock/boundary-update/owner" \
  >>"$LOGS/server-checks.log" 2>&1
boundary_in attached attached-update-locked update "$ENVIRONMENT" "$PROVIDER"
expect_refused "a held lock stops the update" "being updated by e2e-fake-holder" "--break-lock"
boundary_in attached attached-update-break-lock update "$ENVIRONMENT" "$PROVIDER" --break-lock
expect_ok "--break-lock takes over a leftover lock" \
  "Broke the update lock held by e2e-fake-holder" "Update completed"
check_server "lock is released after --break-lock run" "test ! -e /run/lock/boundary-update"

boundary_in attached attached-deploy deploy "$ENVIRONMENT" "$PROVIDER" --force
expect_refused "deploy refuses in the attached workspace" "attached to $HOST_PROJECT"
boundary_in attached attached-destroy destroy "$ENVIRONMENT" "$PROVIDER" --force
expect_refused "destroy refuses in the attached workspace" "attached to $HOST_PROJECT"
boundary_in attached attached-migrate migrate "$ENVIRONMENT" "$PROVIDER" --dry-run
expect_refused "migrate refuses in the attached workspace" "attached to $HOST_PROJECT"
