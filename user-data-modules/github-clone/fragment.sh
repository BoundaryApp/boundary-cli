# Clone (or update) a GitHub repository into the sudo user's home
echo "=== Cloning GitHub repository ==="

APP_REL_DIR="__BOUNDARY_APP_DIR__"
APP_ABS_DIR="/home/${sudo_username}/${APP_REL_DIR}"
REPO_URL_RAW="__BOUNDARY_GITHUB_REPO_URL__"
__BOUNDARY_GITHUB_BRANCH_SETUP__

# Normalize to host/path (strip scheme and optional credentials)
REPO_HOST_PATH="$(echo "${REPO_URL_RAW}" | sed -E 's#^https?://##' | sed -E 's#^[^@]+@##')"
CLEAN_URL="https://${REPO_HOST_PATH}"

if [ -n "${github_access_token}" ]; then
  CLONE_URL="https://x-access-token:${github_access_token}@${REPO_HOST_PATH}"
  echo "Using authenticated HTTPS remote"
else
  CLONE_URL="${CLEAN_URL}"
  echo "Using public HTTPS remote"
fi

if [ -d "${APP_ABS_DIR}/.git" ]; then
  echo "=== Repo already present at ${APP_ABS_DIR}; updating ==="
  # Temporarily use authenticated URL for fetch/pull when a token is set
  if [ -n "${github_access_token}" ]; then
    sudo -u "${sudo_username}" git -C "${APP_ABS_DIR}" remote set-url origin "${CLONE_URL}"
  fi
  if [ -n "${REPO_BRANCH}" ]; then
    if ! sudo -u "${sudo_username}" git -C "${APP_ABS_DIR}" fetch origin "${REPO_BRANCH}"; then
      echo "ERROR: git fetch failed for ${REPO_HOST_PATH} (${REPO_BRANCH})"
      exit 1
    fi
    if ! sudo -u "${sudo_username}" git -C "${APP_ABS_DIR}" checkout "${REPO_BRANCH}"; then
      echo "ERROR: git checkout failed for ${REPO_BRANCH}"
      exit 1
    fi
    if ! sudo -u "${sudo_username}" git -C "${APP_ABS_DIR}" pull --ff-only origin "${REPO_BRANCH}"; then
      echo "ERROR: git pull --ff-only failed for ${REPO_BRANCH}"
      exit 1
    fi
  else
    if ! sudo -u "${sudo_username}" git -C "${APP_ABS_DIR}" fetch origin; then
      echo "ERROR: git fetch failed for ${REPO_HOST_PATH}"
      exit 1
    fi
    if ! sudo -u "${sudo_username}" git -C "${APP_ABS_DIR}" pull --ff-only; then
      echo "ERROR: git pull --ff-only failed"
      exit 1
    fi
  fi
  # Scrub token from remote URL if it was embedded
  sudo -u "${sudo_username}" git -C "${APP_ABS_DIR}" remote set-url origin "${CLEAN_URL}"
  echo "✅ Updated repository at ${APP_ABS_DIR}"
else
  sudo -u "${sudo_username}" mkdir -p "$(dirname "${APP_ABS_DIR}")"
  # shellcheck disable=SC2086
  if ! sudo -u "${sudo_username}" git clone ${BRANCH_ARGS} "${CLONE_URL}" "${APP_ABS_DIR}"; then
    echo "ERROR: git clone failed for ${REPO_HOST_PATH}"
    exit 1
  fi
  # Scrub token from remote URL if it was embedded
  sudo -u "${sudo_username}" git -C "${APP_ABS_DIR}" remote set-url origin "${CLEAN_URL}"
  echo "✅ Cloned repository to ${APP_ABS_DIR}"
fi
