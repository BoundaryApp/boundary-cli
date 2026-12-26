# Update command

The `update` command refreshes a **running** VPS using a declarative recipe in infra config (`infrastructure.lifecycle.update`). It does **not** change Terraform infrastructure — use `boundary-cli deploy` for that.

When `compute.vcpus` / `compute.ram_gb` in `infra.json` map to a different instance type than the one in the deployment's local `terraform.tfstate`, `update` prints a warning that it won't resize the server and names `boundary-cli migrate`, then continues. It reads only local files for this check. Attached workspaces skip it.

Typical flow: sync local secret/config files, upload and run a local shell script on the box, optionally run short remote one-liners.

## Usage

```bash
boundary-cli update <environment> [provider]
boundary-cli update production vultr
boundary-cli update production hetzner --dry-run
boundary-cli update production vultr --user deploy --identity ~/.ssh/id_ed25519
```

| Option | Description |
|--------|-------------|
| `-u, --user <name>` | SSH username (default: `sudo_username` from `.env.user_data`, then `root`, `ubuntu`) |
| `-i, --identity <path>` | SSH private key (or set `BOUNDARY_SSH_IDENTITY`) |
| `--dry-run` | Print resolved host/workdir/steps without remote mutations |
| `--var <name=value>` | Override a `vars` value for this run (repeatable). See [ENV_MANAGEMENT.md](./ENV_MANAGEMENT.md#overriding-a-var-for-one-run---var). |
| `--host <address>` | Server to update. Skips reading the IP from Terraform output. |
| `--break-lock` | Remove an update lock left on the server by a run that was killed. See [SHARED_HOSTS.md](./SHARED_HOSTS.md#what-boundary-cli-checks). |

Provider defaults to `vultr` when omitted (same as `sync-files` / `deploy`).

## Config (`infrastructure.lifecycle.update`)

CLI-only block (stripped before Terraform, same as `initialization`):

```json
{
  "infrastructure": {
    "lifecycle": {
      "update": {
        "workdir": { "relative_to": "github-clone" },
        "steps": [
          { "builtin": "sync-files" },
          { "script": "./scripts/update.sh" },
          { "run": "docker compose ps" }
        ]
      }
    }
  }
}
```

### `workdir`

| Form | Behavior |
|------|----------|
| `{ "relative_to": "github-clone" }` | `/home/<sudo_username>/<github-clone.path>` (default path `app`). Requires `sudo_username` in `.env.user_data`. |
| Absolute string | After `${var}` expansion from `.env.user_data` (e.g. `/home/${sudo_username}/app`) |
| Relative string | Resolved under `/home/<sudo_username>/` |

### `ports`

Optional list of TCP ports this update's processes listen on. `update` stops when another project on the same server declares one of them. See [SHARED_HOSTS.md](./SHARED_HOSTS.md).

### `steps`

Non-empty array. Each step is **exactly one** of:

| Step | Behavior |
|------|----------|
| `{ "builtin": "sync-files" }` | Runs the same logic as `boundary-cli sync-files`. Errors if `initialization.files` is missing/empty. |
| `{ "script": "./scripts/update.sh" }` | Local workspace script (max 1 MiB). Uploaded to `/tmp/boundary-update-<env>-<nonce>.sh`, run with `bash` in `workdir`, then **always** deleted (success or failure). |
| `{ "run": "…" }` | Remote one-liner run with `bash -c` in `workdir` (no upload). |
| `{ "local": "…" }` | Command run on **your machine** with `bash -c`, in the workspace root. See [Local steps](#local-steps). |
| `{ "builtin": "ship-image", "image": "…" }` | Build a Docker image locally and load it on the server. See [Shipping images](#shipping-images-small-servers). |

Prefer `script` for non-trivial update logic; keep `run` for short checks.

`script`, `run` and `local` steps accept an optional `env` object. Its values are exported before the command runs:

```json
{ "script": "./scripts/deploy-app.sh", "env": { "BRANCH": "{{vars.branch}}", "APP_ENV": "{{environment}}" } }
```

Names must be valid shell variable names, values must be strings, and `BOUNDARY_*` names are reserved. Remote `script` and `run` steps also get `BOUNDARY_ENV`, `BOUNDARY_PROVIDER`, `BOUNDARY_PROJECT` and `BOUNDARY_WORKDIR`, plus `BOUNDARY_DEPLOY_SHA` when the [commit resolves](#deploy-records), and `BOUNDARY_PROJECT_DIR_<NAME>` for each project registered on the server ([SHARED_HOSTS.md](./SHARED_HOSTS.md#finding-other-projects-from-steps)). `{{…}}` placeholders work in every step string (see [ENV_MANAGEMENT.md](./ENV_MANAGEMENT.md#per-environment-config-infraenvjson-and-vars)). Override `vars` in `infra.<env>.json` rather than copying the `steps` array.

Steps run in the order listed, so local and remote steps can be mixed, for example: sync files, build and ship locally, then restart remotely.

### Local steps

A `local` step runs before or after remote steps according to its position in `steps`. It inherits your environment, plus the target boundary-cli already resolved:

| Variable | Value |
|----------|-------|
| `BOUNDARY_HOST` | Instance public IP |
| `BOUNDARY_USER` | SSH user that passed the probe |
| `BOUNDARY_SSH_TARGET` | `user@host` |
| `BOUNDARY_SSH_IDENTITY` | Private key path (only when `--identity` / `BOUNDARY_SSH_IDENTITY` is set) |
| `BOUNDARY_SSH` | Path to a temporary `ssh` wrapper with boundary-cli's options and target preset. It is deleted after the step. |
| `BOUNDARY_WORKDIR` | Resolved remote workdir |
| `BOUNDARY_ENV` / `BOUNDARY_PROVIDER` / `BOUNDARY_PROJECT` | Deployment identity |
| `BOUNDARY_WORKSPACE` | Workspace root (also the working directory) |
| `BOUNDARY_DEPLOY_SHA` | Commit being deployed, when one [resolves](#deploy-records) |

```bash
# inside a local step script
"$BOUNDARY_SSH" "cd $BOUNDARY_WORKDIR && docker compose ps"
rsync -az -e "ssh -i $BOUNDARY_SSH_IDENTITY" ./dist/ "$BOUNDARY_SSH_TARGET:$BOUNDARY_WORKDIR/dist/"
```

A non-zero exit stops the update, like any other step. `--dry-run` prints local steps without running them.

### Shipping images (small servers)

On servers too small to run `docker build`, build on your machine and ship the image:

```json
{
  "workdir": { "relative_to": "github-clone" },
  "steps": [
    { "builtin": "sync-files" },
    { "builtin": "ship-image", "image": "myapp:latest", "build": { "from": "git", "ref": "origin/main" } },
    { "run": "docker compose up -d --no-build" }
  ]
}
```

| Field | Description |
|-------|-------------|
| `image` | Image reference. It is loaded on the server under the same name, so compose should reference it with `image:` and should not `build:` on the server. |
| `build` | `true` builds the workspace root with its `Dockerfile`. An object accepts `from`, `ref`, `context`, `dockerfile` (both paths relative to the workspace root), `target`, `args` (build args) and `allow_secret_files`. If omitted, the existing local image is shipped. |
| `build.from` | `worktree` (default) builds the files on disk. `git` builds a clean `git archive` of `build.ref` (default `HEAD`) in a temp directory, so untracked files can't reach the image and the image matches a commit. Uncommitted changes aren't included, and neither are submodules or Git LFS content. Run `git fetch` first if `ref` is a remote branch. |
| `platform` | For example `linux/amd64`. By default it is read from the server's Docker daemon, so builds on an Apple Silicon Mac target an amd64 VPS correctly. A prebuilt image for the wrong platform is rejected. |
| `method` | `auto` (default) uses `docker pussh` from [unregistry](https://github.com/psviderski/unregistry) if the plugin is installed (detected from `docker info`), and otherwise `save-load`. `save-load` runs `docker save \| gzip \| ssh … 'gzip -dc \| docker load'` and needs only Docker on both ends. `pussh` sends only layers the server is missing. |

> **Secrets in the build context.** A boundary-cli workspace holds files a server-side clone never has: `.env.<provider>`, `.env.user_data*` (including `github_access_token`), `.boundary/` (Terraform vars and state) and your `initialization.files` sources. A Dockerfile with `COPY . .` copies everything `.dockerignore` doesn't exclude.
>
> Before every build, boundary-cli applies `.dockerignore` (or `<Dockerfile>.dockerignore`) to the build context. It refuses to build if any of these would be sent: `.env` or `.env.*` (except `*.example`, `*.sample`, `*.template` and `*.dist`), `.boundary/`, `.terraform/`, `*.tfvars`, `*.tfstate`, `tfplan` and `*.pem`, at any depth, plus your `initialization.files` sources. `--dry-run` runs the same check. To fix it, either use `"from": "git"` or add these lines to `.dockerignore`:
>
> ```
> .env*
> !.env.example
> .boundary
> .terraform
> *.tfvars
> *.tfstate*
> ```
>
> If a flagged file belongs in the image (a public CA certificate, for example), list its context-relative path in `build.allow_secret_files`.
| `platform` | For example `linux/amd64`. By default it is read from the server's Docker daemon, so builds on an Apple Silicon Mac target an amd64 VPS correctly. A prebuilt image for the wrong platform is rejected. |
| `method` | `auto` (default) uses `docker pussh` from [unregistry](https://github.com/psviderski/unregistry) if it is installed, and otherwise `save-load`. `save-load` runs `docker save \| gzip \| ssh … 'gzip -dc \| docker load'` and needs only Docker on both ends. `pussh` sends only layers the server is missing. |

Requirements: Docker locally (BuildKit; cross-platform builds with `RUN` steps need QEMU emulation, which Docker Desktop includes), and Docker on the server, usable by the SSH user without `sudo` (that is, in the `docker` group). `save-load` transfers the full compressed image every time. Install unregistry if that's too slow.

## Deploy records

Every update that reaches the steps writes a row to the workspace's `.boundary/boundary.db`: the commit it ships, the ref it came from, when it started and finished, and whether it ended in `success`, `failure` or `interrupted` (Ctrl-C). `boundary-cli projects --json` reports the latest one per environment ([PROJECTS_COMMAND.md](./PROJECTS_COMMAND.md)). `--dry-run` writes none.

The commit comes from the first of these that resolves:

1. `github_deployment.ref`, resolved as described [below](#recording-github-deployments). If it doesn't resolve, the update stops.
2. The first `ship-image` step with `build.from: "git"`: its `build.ref`, or `HEAD` without one, resolved with `git rev-parse` in the workspace. This is the commit the images are built from, even when it was never pushed.
3. The `github-clone` module's `branch`, resolved with `git ls-remote` against its `url` when the update starts. This is the branch head at that moment; a `git pull` in a step may deploy a later commit. The call runs with `GIT_TERMINAL_PROMPT=0`, ssh in batch mode and a 15-second timeout, so a private repo without credentials gives no commit instead of a prompt.

If sources 2 and 3 fail, boundary-cli prints a warning and records no commit; the update goes on. When sources 1 and 2 both resolve to different commits, boundary-cli records source 1, so `boundary.db` matches the GitHub Deployment, and warns with both SHAs. The record also notes whether the commit was on any remote-tracking branch of the workspace checkout (`git branch -r --contains`), which shows a deploy built from a local commit.

Whichever source resolves, steps get the commit as `BOUNDARY_DEPLOY_SHA` and the server's project registry gets it as `deploy_sha`.

If `boundary.db` can't be written (locked, read-only, missing directory), boundary-cli prints `Warning: could not record this deploy in boundary.db` and the update's result and exit code are unchanged.

## Recording GitHub Deployments

Updates run from your machine, so GitHub never sees them. With `github_deployment`, each `boundary-cli update` creates a [GitHub Deployment](https://docs.github.com/en/rest/deployments/deployments) for the exact commit it deploys and reports how it went. Deployment dashboards and promotion checks ("did this commit deploy to staging successfully?") can then read it from GitHub.

```json
{
  "vars": { "ref": "origin/main", "domain": "example.com" },
  "infrastructure": {
    "lifecycle": {
      "update": {
        "workdir": { "relative_to": "github-clone" },
        "github_deployment": {
          "ref": "{{vars.ref}}",
          "environment_url": "https://api.{{vars.domain}}"
        },
        "steps": [
          { "builtin": "sync-files" },
          { "script": "./scripts/update.sh" }
        ]
      }
    }
  }
}
```

| Field | Description |
|-------|-------------|
| `ref` | Required. The commit to record: a full SHA, a branch or tag, or a remote-tracking ref such as `origin/main`. A remote-tracking ref is fetched first. It is resolved with `git rev-parse` in the workspace, so the workspace must be a clone of the app repo. |
| `repo` | `owner/name`. Default: read from the `github-clone` module's `url`. |
| `environment` | GitHub environment name. Default: the boundary-cli environment (`staging`, `production`, …). |
| `environment_url` | Shown on GitHub as the deployment's link. |
| `description` | Default: `boundary-cli update <env> <provider>`. |
| `required_contexts` | Commit status checks GitHub must see as passing first. Default: `[]`, so GitHub records the deployment whatever CI says. |
| `production_environment`, `transient_environment` | Passed to GitHub when set. GitHub treats an environment named `production` as production by default. |

What happens during an update:

1. Before anything touches the server, boundary-cli resolves the ref to a SHA and creates the deployment with that SHA and `auto_merge: false`. If GitHub refuses, the update stops. A commit that was never pushed is refused this way.
2. It marks the deployment `in_progress`. Every step gets the SHA as `BOUNDARY_DEPLOY_SHA`.
3. When the update finishes, it posts `success`. If the SSH connection or any step fails, it posts `failure` with the failed step, for example `Failed at step 2/3 (script ./scripts/update.sh)`. Command text is left out of the status. Ctrl-C posts `error`.

If the final status can't be posted after a few tries, boundary-cli warns with the deployment ID, and the update's own result is unchanged.

`--dry-run` resolves the SHA (fetching it) and checks that the token can see the repo, but doesn't create a deployment.

### Token

Put a token in `.env.github`, or in `.env.github.<env>`, which wins. Use `GH_TOKEN`, `GITHUB_TOKEN` or `github_token` as the key. Without either file, `GH_TOKEN` or `GITHUB_TOKEN` from your shell is used. Use a fine-grained token for the app repo with **Deployments: read and write**. See `env.github.example`.

This is a separate token from `github_access_token` in `.env.user_data`. That one is sent to the server to clone the repo, so it shouldn't also be able to write deployments.

### Deploying one exact commit

When steps resolve the ref one by one (8 `ship-image` steps for `origin/main`, then `git pull` on the server), a push during the update can leave the images, the server and the recorded deployment on different commits. Pin them all to one SHA:

- Give `ship-image` `build.ref` and `github_deployment.ref` the same `{{vars.ref}}`, and check out `$BOUNDARY_DEPLOY_SHA` on the server instead of pulling a branch:

  ```bash
  git fetch origin
  git checkout --detach "$BOUNDARY_DEPLOY_SHA"
  ```

- To deploy a commit other than the configured ref, for example a tested staging commit to production before `main` moves, override the var for that run:

  ```bash
  boundary-cli update production vultr --var ref=$(git rev-parse origin/staging)
  ```

## How it works

1. Load workspace infra config (including the `infra.<env>.json` merge and `{{…}}` placeholders).
2. Require `lifecycle.update`; resolve remote workdir.
3. Resolve public IP from `--host`, else from `terraform output public_ip` (fallback: state) under `.boundary/<env>/<provider>/`, in the host project's workspace for an [attached project](./SHARED_HOSTS.md).
4. Probe SSH users (key auth only; same as `sync-files`).
5. Take the server-wide update lock, read the project registry and stop on a workdir or port conflict with another project. Record this project as `running`.
6. Run steps in order; **fail-fast** on the first non-zero exit. With `github_deployment`, the deployment is created before step 4 and gets its final status after step 6.
7. Record `succeeded` or `failed` and release the lock.
8. For `script` steps: upload → run → `rm -f` in a `finally` block.

Every remote command boundary-cli sends, including `run` steps and the `env` exports in front of them, is run by `bash -c`, not by the SSH user's login shell. `run` steps can use bash syntax even when the login shell is fish. Files are written by piping them over SSH into a temp file that is renamed into place, not with scp, so output from the login shell's startup files can't corrupt them.

`--dry-run` prints the plan (and runs `sync-files --dry-run` when that builtin is listed) without uploading or executing remote commands.

## Prerequisites

- A prior successful deploy (deployment dir + reachable IP).
- SSH key access to the instance (`BOUNDARY_SSH_IDENTITY` or agent/default keys).
- For `relative_to: "github-clone"`: `sudo_username` and (optionally) github-clone path in user-data options.
- For `builtin: sync-files`: `infrastructure.initialization.files` must be configured.
- For private GitHub repos pulled during a `script` step: set `github_access_token` in `.env.user_data` (same PAT as deploy). The CLI injects ephemeral HTTPS auth for the script process only; `origin` stays scrubbed.

## Security

- Update scripts live in the **Boundary workspace**, not necessarily in the app git repo.
- Ephemeral remote copies use unique names under `/tmp` and are removed after each run.
- Do not put secrets in step strings or step `env` (both are committed in infra JSON); sync secret files via `initialization.files` / `sync-files`, or read them from paths already on the box.
- Key-based SSH only (no password / `sshpass`).
- `github_access_token` is never written into remote `git remote` config during update (uses `GIT_CONFIG_*` `insteadOf` for the script session).

## Related

- [`USER_DATA_MODULES.md`](./USER_DATA_MODULES.md) — `initialization.files` and `sync-files`
- [`SHARED_HOSTS.md`](./SHARED_HOSTS.md) — running a project on another project's server
- [`SSH_TROUBLESHOOTING.md`](./SSH_TROUBLESHOOTING.md) — host keys, agent, identity
- [`CLI_README.md`](../CLI_README.md) — command overview
