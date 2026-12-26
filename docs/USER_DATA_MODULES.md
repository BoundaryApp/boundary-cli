# User-data modules

Boundary can scaffold a project `user_data.tftpl` from opinionated shell modules. Generation is **scaffold-time only** — `deploy` still loads and substitutes an existing `user_data.tftpl` (or inline `startup_script`); it does not reassemble modules.

## Quick start

```bash
cd my-project
boundary-cli user-data list
boundary-cli user-data init --preset node-host
boundary-cli user-data generate
```

This writes:

- `infrastructure.initialization.user_data` in `infra.json` / `infrastructure-config.json` — which modules and options to use (scaffold-only; stripped before Terraform)
- `user_data.tftpl` — assembled script with module markers and a `BOUNDARY-CUSTOM` region

Provide template variables in `.env.user_data` (same substitution as today). `generate` prints the required variable names. See [`env.user_data.example`](../env.user_data.example).

Non-secret, per-environment values belong in infra.json `vars` instead. `{{vars.<name>}}`, `{{environment}}` and `{{project}}` work in module options and in `BOUNDARY-CUSTOM`. `generate` writes them into the template as-is, and `deploy` resolves them per environment. See [ENV_MANAGEMENT.md](./ENV_MANAGEMENT.md#in-user_datatftpl).

## Commands

| Command | Purpose |
|---------|---------|
| `boundary-cli user-data list` | Catalog modules and presets |
| `boundary-cli user-data init [--preset name] [--modules a,b] [--force]` | Write `initialization.user_data` into infra config (merges storage/networking hints by default) |
| `boundary-cli user-data generate [--no-preserve-custom]` | Assemble `user_data.tftpl`; refuses when an existing file's BOUNDARY-CUSTOM markers can't be found (see [Customization](#customization)) |
| `boundary-cli user-data diff` | Diff regenerated module regions vs current file (ignores CUSTOM) |

`user-data` commands don't open the workspace database or write log files, so running one outside a workspace creates no `.boundary/` directory.

## Spec (`infrastructure.initialization.user_data`)

Optional block next to `startup_script`:

```json
{
  "infrastructure": {
    "initialization": {
      "startup_script": "user_data",
      "user_data": {
        "preset": "node-host",
        "modules": ["base-apt", "git", "sudo-user", "fish", "ssh-keys", "node", "docker", "docker-compose", "ufw", "github-clone"],
        "options": {
          "node": { "version": "24" },
          "ufw": { "ports": [22, 80, 443, 2222] },
          "github-clone": {
            "url": "https://github.com/org/my-app.git",
            "path": "app",
            "branch": "main"
          }
        }
      }
    }
  }
}
```

`modules` is the source of truth after `init`. Presets:

- **docker-host** — base-apt, git, sudo-user, ssh-keys, docker, docker-compose, ufw
- **node-host** — docker-host + node + fish

Omit `user_data` entirely if you maintain `user_data.tftpl` by hand.

### Soft migration

If `initialization.user_data` is missing but `user-data.spec.json` exists at the workspace root, `generate` / `diff` still read that file and print a deprecation warning. Prefer moving the block into infra config.

### Infra hints

On `init` (unless `--no-infra-hints`):

- If `infrastructure.storage.external_volume.enabled` is true, adds `external-volume`
- If `networking.domains` is non-empty, defaults UFW ports to include 80 and 443

Hints never invent fish/node/docker from compute size.

## Sudo user (`sudo-user`)

Creates `sudo_username` with a home directory and `.ssh`, and adds it to the `sudo` group. The password never goes into user_data: deploy computes `sudo_password_hash`, a SHA-512 crypt hash of `sudo_password`, and the module sets it with `chpasswd -e`. The salt comes from the project, environment and username, so the rendered script is the same on every deploy and Terraform sees no change. To supply your own hash instead, set `sudo_password_hash` in `.env.user_data`. With an empty `sudo_password` the user gets no password, and `sudo` won't work.

The hash is still in the user_data the provider stores, and a weak password can be cracked from it. `boundary-cli init` generates a random 24-character one.

A `user_data.tftpl` generated before this module used the hash still contains `${sudo_password}`; deploy warns about it. Run `boundary-cli user-data generate` to update it.

## GitHub clone (`github-clone`)

Opt-in module (not in presets). Requires `git` and `sudo-user`.

| Option | Where | Notes |
|--------|--------|--------|
| `url` | `options.github-clone.url` **or** `.env.user_data` `github_repo_url` | Bake URL in infra.json when non-secret; otherwise set env at deploy |
| `path` | `options.github-clone.path` | Directory under `/home/${sudo_username}/` (default `app`) |
| `branch` | `options.github-clone.branch` **or** optional `github_repo_branch` | Omit for the repo default branch; when set, clone uses `--single-branch`. Use `{{vars.branch}}` when environments deploy different branches |
| token | `.env.user_data` `github_access_token` | Optional for public repos; use a fine-grained PAT with `contents:read` for private. Also required for `boundary-cli update` script steps that `git fetch`/`pull` private HTTPS remotes (token is injected ephemerally; not left in `origin`) |

If `options.github-clone` is present but `github-clone` is missing from `modules`, `init` / `generate` auto-append the module.

Behavior: first boot clones into `/home/${sudo_username}/<path>`; if `.git` already exists, fetch/checkout/`pull --ff-only` instead. After clone or update, `origin` is reset to a clean HTTPS URL so the PAT is not left in `.git/config`.

On first generate (empty CUSTOM), BOUNDARY-CUSTOM is seeded with `cd` into the clone dir and a commented stub for your app startup command (`docker compose up`, `npm start`, etc.). Re-running `generate` preserves that region.

**Security:** never commit `.env.user_data`. Prefer baking only the public HTTPS URL in infra.json; keep tokens in env.

The clone runs at first boot, before `initialization.files` arrive over SSH, so `github_access_token` is in the rendered user_data. The provider stores it and shows it in its panel and API, the metadata endpoint (`169.254.169.254`) serves it to any process on the server, Docker containers included, and Terraform keeps it in `terraform.tfstate`. Deploy warns about it on every run. Use a fine-grained token limited to this one repository with read-only **Contents** permission and an expiry, so a leak exposes only that repository's code. For a public repository, leave it empty.

## Local files (`initialization.files`)

Declare local→VPS path mappings in infra JSON. `deploy` pushes each `source` to a new server over SSH during its first boot, and user_data waits for them before your app bootstrap runs. The file contents never go into user_data or Terraform.

```json
{
  "infrastructure": {
    "initialization": {
      "startup_script": "user_data",
      "files": [
        {
          "source": "./.compose/.production/.django",
          "destination": ".compose/.production/.django",
          "relative_to": "github-clone",
          "mode": "0600",
          "owner": "${sudo_username}"
        },
        {
          "source": "./secrets/app.env",
          "destination": "/home/${sudo_username}/app/.env",
          "mode": "0600"
        }
      ]
    }
  }
}
```

| Field | Rules |
|--------|--------|
| `source` | Path relative to workspace root (or absolute under it). Path escape is rejected. |
| `destination` | Absolute Unix path after `${var}` expansion, **or** repo-relative when `relative_to` is set |
| `relative_to` | Optional `"github-clone"` — resolves under `/home/<sudo_username>/<github-clone.path>/` (default path `app`) |
| `mode` | Optional octal mode (default `0600`) |
| `owner` | Optional; defaults to `sudo_username` from `.env.user_data` |

### How files reach a new server

user_data carries a gate block (`# >>> BOUNDARY-FILES-GATE BEGIN`) listing each file's destination, mode and owner, but not its contents. At first boot, after the modules and before the `BOUNDARY-CUSTOM` region:

1. The gate creates `/var/lib/boundary/files-incoming/` (mode 0700, owned by `sudo_username`), writes a `wanted` marker in it, and waits.
2. After `terraform apply`, `deploy` connects as `sudo_username` (then `root`, then `ubuntu`), waits for the `wanted` marker, uploads each file into that directory, and writes `.ready`. This step runs even with `--skip-postflight`.
3. The gate installs each file as root: it creates missing directories owned by the file's `owner` (existing directories keep their owner and mode), writes the file, applies `owner` and `mode`, removes the staging directory and touches `/var/lib/boundary/files-ready`. Then the `BOUNDARY-CUSTOM` region runs.

The files land after `github-clone`, so `relative_to: "github-clone"` destinations go inside the cloned repo, and they can be root-owned paths such as `/etc/...` without root SSH or a sudo password.

If no files arrive within 30 minutes, the gate writes an error to `/var/log/cloud-init-output.log` and exits, and the `BOUNDARY-CUSTOM` region doesn't run. If `deploy` stopped before pushing, run `boundary-cli sync-files <environment>` while the gate is still waiting: it stages the files for the gate instead of writing them in place, and the boot continues.

When the apply doesn't create the server (it already existed), nothing is waiting, so `deploy` pushes nothing and prints the `sync-files` command.

**Placement:** `deploy` replaces an existing gate block, else a `# BOUNDARY-FILES-GATE` line, else inserts the gate right before `# >>> BOUNDARY-CUSTOM BEGIN`. A hand-written `user_data.tftpl` with none of these is refused, because the gate would otherwise run after the app bootstrap. Add one of those lines where the files must be in place.

**Size limit:** 10 MiB per file, the same as `sync-files`.

### Embedding files in user_data (`files_delivery: "user_data"`)

`"files_delivery": "user_data"` under `initialization` restores the earlier behavior: the contents are base64-embedded in user_data (`# >>> BOUNDARY-FILES BEGIN`) and written at first boot with no SSH step. Every deploy that uses it prints a warning, because user_data is readable in more places than the server:

- the provider stores it and shows it in its panel and API;
- the instance metadata endpoint (`169.254.169.254`) serves it, unauthenticated, to any process on the server, Docker containers included;
- Terraform keeps it in `terraform.tfstate`.

In this mode the block goes after `# <<< BOUNDARY-MODULE:github-clone END`, else before `# <<< BOUNDARY-CUSTOM END`, else at the end. Limits: 64 KiB per file, 128 KiB total, and on Hetzner the gzipped script must stay within 32 KiB.

**Rotate secrets that have been in user_data.** Servers deployed before files went over SSH, or with `files_delivery: "user_data"`, have their files in the provider's stored user_data and in `terraform.tfstate`. Redeploying doesn't remove them from the old server's metadata or from provider-side history. Rotate those secrets.

Never put secrets in infra JSON, only paths. Keep sources gitignored. Env-specific mappings can live in `infra.<env>.json` via the usual config merge.

### Updating files on a running VPS (`sync-files`)

First-boot delivery doesn't refresh files when you change them locally later. Use:

```bash
boundary-cli sync-files <environment> [provider]
boundary-cli sync-files production hetzner --dry-run
boundary-cli sync-files production hetzner --user deploy --identity ~/.ssh/id_ed25519
```

This reuses the same `initialization.files[]` mappings, resolves the instance IP from `terraform output public_ip` (fallback: state), and uploads each file over SSH stdin to a temp file, applies `chmod`/`chown`, then renames it into place.

The rename needs write access to the destination directory. At boot, boundary-cli creates missing directories for `initialization.files` owned by the file's `owner`; directories that already existed keep their owner and mode. On hosts built before that, where the directory is root-owned, `sync-files` overwrites an existing writable file in place instead, and fails with a `sudo chown` hint when the file doesn't exist yet.

| Detail | Behavior |
|--------|----------|
| SSH user | `--user` → `sudo_username` from `.env.user_data` → `root` → `ubuntu` |
| Identity | `--identity` or `BOUNDARY_SSH_IDENTITY`; otherwise agent/default keys |
| Size | Up to **10 MiB per file** |
| Auth | Key-based only (no password/`sshpass`) |

Host-key and agent issues: see [SSH_TROUBLESHOOTING.md](./SSH_TROUBLESHOOTING.md).

### Full app refresh (`boundary-cli update`)

To sync files **and** run a local update script / remote commands in one shot, declare `infrastructure.lifecycle.update` and run:

```bash
boundary-cli update production vultr
boundary-cli update production hetzner --dry-run
```

See [UPDATE_COMMAND.md](./UPDATE_COMMAND.md). A common first step is `{ "builtin": "sync-files" }` so secrets land before `git pull` / `docker compose up`.

## SSH keys (`ssh-keys`)

Collects public keys from `ssh_public_key` in `.env.user_data` and from the `authorized_keys` of root and every user in `/home` (where providers put the keys attached to the instance), and writes them to `sudo_username`'s `authorized_keys`. With no key anywhere, user_data stops there with an error.

It then writes `/etc/ssh/sshd_config.d/00-key-only.conf`:

```
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AuthenticationMethods publickey
LogLevel VERBOSE
```

sshd keeps the first value it reads for each option, and reads `sshd_config.d/*.conf` from an `Include` at the top of `sshd_config` (added if missing), so this file wins over cloud-init's `50-cloud-init.conf` and over `sshd_config`. Root keeps key login because `boundary-cli migrate` connects as root. The module checks the result with `sshd -t` and `sshd -T`. If sshd rejects the config, or reports root password login or password authentication still on, it stops SSH and user_data exits non-zero; use the provider's web console to fix it.

The module also creates `/var/lib/boundary/projects` (mode 1777), the host registry `update` and `sync-files` write when they connect as `sudo_username`.

| Option | Effect |
|--------|--------|
| `options.ssh-keys.allow_password` | `true` sets `PasswordAuthentication yes` and drops `AuthenticationMethods`, so non-root users can log in with a password. Root stays key-only. Default `false`. |

The user_data the provider stores has a hash of `sudo_password` (see [Sudo user](#sudo-user-sudo-user)), so with `allow_password` on, anyone who can read the provider account can try to crack it and log in. Use it for debugging only.

### Servers built before key-only SSH

Hosts built with the earlier module have `PermitRootLogin yes` and `PasswordAuthentication yes` appended to `sshd_config`, and regenerating user_data doesn't change a running server. To apply the settings there, connect with your key and run:

```bash
sudo tee /etc/ssh/sshd_config.d/00-key-only.conf > /dev/null << 'EOF'
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AuthenticationMethods publickey
EOF
sudo sshd -t && sudo sshd -T | grep -E '^(permitrootlogin|passwordauthentication) '
sudo systemctl restart ssh
```

Check that the second command prints `permitrootlogin without-password` (or `prohibit-password`) and `passwordauthentication no`, and keep your session open until a new key login works. Then rotate `sudo_password` and any other secret that has been in user_data.

## Swap (`swap`)

Opt-in module (not in presets). No dependencies — runs as root. Place it early in `modules` (after `base-apt`, before Docker) so low-memory builds have swap before heavy installs.

| Option | Where | Notes |
|--------|--------|--------|
| `size_gb` | `options.swap.size_gb` | Swapfile size in GiB (default `2`) |

Example:

```json
"user_data": {
  "modules": ["base-apt", "swap", "sudo-user", "docker", "docker-compose", "ufw"],
  "options": {
    "swap": { "size_gb": 2 }
  }
}
```

On first boot the fragment creates `/swapfile` (skips if swap is already active or the file exists), enables it, persists via `/etc/fstab`, and sets `vm.swappiness=10`.

### Swap vs RAM / disk validation

`user-data generate` / `diff` compare `size_gb` to `infrastructure.compute`:

| Condition | Severity |
|-----------|----------|
| `size_gb >= disk_gb` | error |
| `size_gb > disk_gb - 2` (when `disk_gb >= 3`) | warn |
| `size_gb > 2 × ram_gb` | error |
| `size_gb > ram_gb` | warn |
| `ram_gb` / `disk_gb` missing | warn (still generates) |

## Customization

Generated files use markers:

```bash
# >>> BOUNDARY-MODULE:fish BEGIN
...
# <<< BOUNDARY-MODULE:fish END

# >>> BOUNDARY-CUSTOM BEGIN
# Add project-specific bootstrap below this line.
# <<< BOUNDARY-CUSTOM END
```

Put app-specific setup (`.env` files, compose up, process managers) inside **BOUNDARY-CUSTOM**. Re-running `generate` preserves that region by default. Use `--no-preserve-custom` to reset it.

`generate` refuses to write, and names the file and the problem, when an existing `user_data.tftpl` has no `# >>> BOUNDARY-CUSTOM BEGIN` and `# <<< BOUNDARY-CUSTOM END` pair: neither marker, only one, END before BEGIN, or either one more than once. The file is left as it was. Fix the markers so the file has one of each around your bootstrap, or pass `--no-preserve-custom` to replace the region with the stub. An empty or missing file gets the stub. `boundary-cli init` doesn't rewrite an existing `user_data.tftpl`, so the markers don't matter to it.

Do not edit inside `BOUNDARY-MODULE` regions if you plan to regenerate; change the catalog or open a PR against `user-data-modules/` instead.

## Catalog location

Modules ship with the CLI package under `user-data-modules/<id>/`:

- `module.json` — id, description, requires, vars, conflicts
- `fragment.sh` — bash fragment using `${var}` placeholders

Platform modules: `base-apt`, `git`, `sudo-user`, `fish`, `ssh-keys`, `node`, `docker`, `docker-compose`, `ufw`, `external-volume`, `github-clone`, `swap`.

## Relation to deploy

1. `boundary-cli user-data generate` → committed `user_data.tftpl`
2. `boundary-cli deploy …` → resolve `{{vars.*}}` / `{{environment}}` / `{{project}}` → substitute `.env.user_data` → embed `initialization.files` (if any) → write `.boundary/<env>/<provider>/user_data.sh` → Terraform

`initialization` (including `user_data` and `files`) is not passed through as Terraform resource config.

See also [TEMPLATE_VALIDATION.md](./TEMPLATE_VALIDATION.md) for `${var}` validation.
