# Boundary CLI

TypeScript CLI for deploying infrastructure across multiple cloud providers using Terraform.

**Supported providers (v0.0.1):** Hetzner Cloud, Vultr, DigitalOcean, Scaleway (+ Cloudflare DNS).  
**Experimental:** OCI. **Unsupported:** AWS, GCP, Azure (CLI rejects).  
See [docs/KNOWN_GAPS.md](docs/KNOWN_GAPS.md) and [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md).

## v0.0.1 command surface

These commands are the public surface for `0.0.x`:

| Command | Role |
|---------|------|
| `init` | Set up a workspace for its first deploy: env files, `user_data.tftpl`, `.gitignore` |
| `deploy` | Generate Terraform under `.boundary/` and optionally apply |
| `destroy` | Tear down an environment's infrastructure, or delete an instance picked from a provider account ([docs/DESTROY_COMMAND.md](docs/DESTROY_COMMAND.md)) |
| `status` | Deployment / workspace status |
| `preflight` | Pre-deploy checks |
| `validate` | Config / template validation |
| `user-data` | Scaffold `user_data.tftpl` from modules |
| `import-state` | Recover Terraform state from remote IDs |
| `repair` | DB vs `.boundary` / state drift + optional fix |
| `update` | Lifecycle update recipe on a running VPS |
| `migrate` | Resize in place, or add a volume and move data onto it ([docs/MIGRATE_COMMAND.md](docs/MIGRATE_COMMAND.md)) |
| `archive` | Copy an environment's data to an archive store and destroy its billed resources ([docs/ARCHIVE_COMMAND.md](docs/ARCHIVE_COMMAND.md)) |
| `restore` | Deploy an archived environment again and put its data back ([docs/ARCHIVE_COMMAND.md](docs/ARCHIVE_COMMAND.md)) |
| `snapshots` | List a provider account's snapshots, or delete one ([docs/SNAPSHOTS_COMMAND.md](docs/SNAPSHOTS_COMMAND.md)) |
| `sync-files` | Push `initialization.files` over SSH |
| `email` | Mailgun IP allowlist sync / list / remove |
| `dns` | DNS record management |
| `monitor` | Post-deploy / health monitoring |
| `clear-failed` | Clear failed deployment records |
| `config` | CLI / workspace config helpers |
| `projects` | The workspace's environments; `--json` reports topology and last deploys ([docs/PROJECTS_COMMAND.md](docs/PROJECTS_COMMAND.md)) |
| `cost` | What deployed resources cost, per project and environment ([docs/COST_COMMAND.md](docs/COST_COMMAND.md)) |
| `ip` | Reserved IP helpers (incomplete — see known gaps) |

Global: `--workspace-root`, `--debug`, `--verbose`, `--log-file`.

## External project layout (cwd-centric)

Run from (or point at) a **single project directory**. Project name is the directory basename.

```text
my-project/
  infra.json                   # preferred; or infrastructure-config.json
  infra.dev.json               # optional per-environment deep-merge override
  user_data.tftpl
  .env / .env.<provider>       # credentials
  .boundary/
    boundary.db
    logs/
    config.json
    <environment>/<provider>/  # generated Terraform + state
```

```bash
cd my-project
boundary-cli deploy <environment> [provider]
boundary-cli destroy <environment> [provider]
boundary-cli import-state <environment> [provider]
boundary-cli status
boundary-cli projects

# Or from elsewhere:
boundary-cli --workspace-root /path/to/my-project deploy dev hetzner --generate-only
# equivalent: BOUNDARY_WORKSPACE_ROOT=/path/to/my-project boundary-cli deploy dev hetzner
```

Storage (SQLite DB, logs, and Terraform working dirs) lives under `.boundary/`. The old monorepo `projects/` and `.deployments/` layouts are **not** supported.

### Per-environment config overrides

Base config is always `infra.json` or `infrastructure-config.json` at the workspace root.

Optional override files (same basename + `.<environment>`):

- `infra.dev.json`
- `infrastructure-config.production.json`

Objects are deep-merged (override wins). Arrays are replaced wholesale. To avoid copying whole arrays (`domains`, update `steps`, `files`) into each override, put the values that differ in a top-level `vars` object and reference them as `{{vars.<name>}}`. `{{environment}}` and `{{project}}` also work in any string. See [docs/ENV_MANAGEMENT.md](docs/ENV_MANAGEMENT.md#per-environment-config-infraenvjson-and-vars).

`deploy` refuses to run when an environment's domains are already served by another deployed environment, or by DNS records it doesn't manage. Pass `--allow-shared-domains` to share them on purpose. See [docs/DNS_MANAGEMENT.md](docs/DNS_MANAGEMENT.md#domain-ownership-between-environments).

### Migrating from `projects/<name>/…`

1. Create a new directory (name = project basename).
2. Copy the chosen env’s `infrastructure-config.json` → root `infra.json` (or keep env-specific diffs as `infra.<env>.json`).
3. Copy `user_data.tftpl` and `.env` / `.env.<provider>` to the new root.
4. Re-generate with `boundary-cli deploy <env> <provider> --generate-only`, or recover state with `boundary-cli import-state …`.
5. Do not expect the CLI to read nested `projects/` paths.

## Installation

**Prerequisites:** Node.js ≥ 22, Terraform ≥ 1.0. Optional: cloud provider CLIs.

**Development (this repo):**

```bash
npm install
npm run build    # dist/ + SQL migrations + versions.tf; rewrites ESM .js imports
./boundary-cli --help
# or: npx tsx src/index.ts --help
```

**Install from a packed tarball:**

```bash
npm pack
cd /path/to/my-project
npm install /path/to/boundary-cli-0.0.1.tgz
npx boundary-cli --help
```

`better-sqlite3` is a native addon, built for one Node version at a time. boundary-cli keeps a copy per Node version under `node_modules/.cache/boundary-cli/better-sqlite3/`, so switching Node versions (nvm, Homebrew) needs no `npm rebuild`. The first run on a new Node version downloads a prebuilt binary or compiles one.

Published `files` include `dist/`, root `versions.tf`, and the READMEs. Migrations ship inside `dist/db/migrations/`.

## Usage

### `boundary-cli import-state` (Terraform recovery)

When local `terraform.tfstate` is missing, import existing resources using the same credentials as deploy:

```bash
boundary-cli import-state <environment> [provider] --discover [--dry-run] [--save-db]
boundary-cli import-state <environment> [provider] --discover-only [-m partial.json] [--save-db]
boundary-cli import-state <environment> [provider] --from-db
```

- **`--discover`**: Provider + Cloudflare APIs as applicable (`TF_VAR_hcloud_token`, `TF_VAR_cloudflare_api_token`, `TF_VAR_cloudflare_zone_id`, …).
- **`--discover-only`**: Prints the merged import map as JSON on **stdout** (messages on stderr). Does **not** require a Terraform working dir. Combine with **`-m`** to merge manual IDs. Implies `--discover`.
- **`--from-db`**: Load IDs saved after a successful deploy (`terraform show -json`).
- **`-m file.json`**: Overrides API/DB (highest precedence).
- Addresses **already in local state** are **skipped** so a partial import can be resumed.
- If the **remote object does not exist**, that import is **skipped** with a warning unless **`--strict-imports`** is set.

### `boundary-cli repair` (DB vs `.boundary/` / state)

Detect drift for deployments stored in SQLite versus generated Terraform and local state; optionally regenerate, `terraform init`, and import (same discovery model as `import-state`).

```bash
boundary-cli repair [--environment <name>] [--provider <provider>]
boundary-cli repair --apply [--steps generate,init,import] [--save-db]
```

- **Without `--apply`**: prints a table of drift only (dry run).
- **With `--apply`**: runs `generate` (deploy `--generate-only`), `init`, and/or `import` per `--steps`.
- Full details: [docs/REPAIR_COMMAND.md](docs/REPAIR_COMMAND.md).

### `boundary-cli user-data` (scaffold `user_data.tftpl`)

Assemble an opinionated `user_data.tftpl` from catalog modules. The module list lives in `infrastructure.initialization.user_data` inside `infra.json` (scaffold-time only; deploy does not regenerate):

```bash
boundary-cli user-data list
boundary-cli user-data init --preset node-host
boundary-cli user-data generate
boundary-cli user-data diff
```

See [docs/USER_DATA_MODULES.md](docs/USER_DATA_MODULES.md) (includes `initialization.files` for embedding local files into user_data at deploy, and `boundary-cli sync-files` to push updates to a running VPS). For app refresh recipes (`git pull`, compose restart, etc.), see [docs/UPDATE_COMMAND.md](docs/UPDATE_COMMAND.md) (`boundary-cli update`).

### Common commands

```bash
boundary-cli deploy <environment> [provider] [--generate-only] [--dry-run] [--force] [--allow-replace] [--allow-shared-domains]
boundary-cli destroy <environment> [provider] [--force]
boundary-cli destroy <provider> [--pick] [--instance <label or id>] [--skip-snapshot] [--snapshot-timeout <minutes>] [--destroy-volumes] [--confirm <label>] [--dry-run] [--json] [--resume] [--cleanup]
boundary-cli sync-files <environment> [provider] [--dry-run] [--user <name>] [--identity <path>] [--host <address>] [--break-lock]
boundary-cli update <environment> [provider] [--dry-run] [--user <name>] [--identity <path>] [--host <address>] [--break-lock]
boundary-cli email sync <environment> [provider] [--dry-run]
boundary-cli email list [-e <environment>] [-r us|eu]
boundary-cli email remove <ip> [-e <environment>] [--force]
boundary-cli status
boundary-cli projects
boundary-cli user-data init|generate|list|diff
boundary-cli validate [--provider <provider>] [--environment <env>]
boundary-cli preflight <provider> [--environment <env>]
```

Makefile (from this repo): `make deploy ENV=dev PROVIDER=hetzner`, optional `WORKSPACE=` / `EXTRA=`.

### `boundary-cli update` (app refresh on a running VPS)

Runs `infrastructure.lifecycle.update` over SSH: optional `sync-files` builtin, ephemeral local script upload/run/cleanup, short remote `run` steps, `local` steps on your machine (with `BOUNDARY_HOST`/`BOUNDARY_USER`/`BOUNDARY_SSH` set), and a `ship-image` builtin that builds a Docker image locally and loads it on servers too small to build. Does **not** apply Terraform.

```bash
boundary-cli update production vultr
boundary-cli update production hetzner --dry-run
```

Full details: [docs/UPDATE_COMMAND.md](docs/UPDATE_COMMAND.md). To run a project on another project's server with `attach_to`, see [docs/SHARED_HOSTS.md](docs/SHARED_HOSTS.md).

### `boundary-cli email` (Mailgun IP allowlist)

When `infrastructure.email.provider` is `mailgun` and `options.manage_ip_allowlist` is true, deploy/destroy sync the VPS public IP with Mailgun’s allowlist. Use these commands for repair:

```bash
boundary-cli email sync production hetzner
boundary-cli email list
boundary-cli email remove 203.0.113.10 -e production
```

Full details: [docs/EMAIL_MAILGUN.md](docs/EMAIL_MAILGUN.md).

## Configuration

### Infrastructure Configuration

The CLI reads `infra.json` or `infrastructure-config.json` at the workspace root:

```json
{
  "infrastructure": {
    "compute": {
      "ubuntu_version": "24.04",
      "vcpus": 2,
      "ram_gb": 8,
      "disk_gb": 20
    },
    "storage": {
      "external_volume": {
        "enabled": false,
        "size_gb": 80,
        "mount_directory": "/mnt/atlas_volume"
      }
    },
    "access": {
      "ssh_public_key": "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ... test-key"
    },
    "networking": {
      "domains": [
        "api.atlas.example",
        "docs.atlas.example"
      ]
    },
    "initialization": {
      "startup_script": "#!/bin/bash\necho 'Test setup complete'"
    }
  }
}
```

### Project name

Every command names the project after the workspace directory unless infra.json (or infrastructure-config.json) sets a top-level `project`:

```json
{
  "project": "my-site",
  "infrastructure": { ... }
}
```

The name is used for server and volume labels (`<project>-<environment>`), Terraform's `project_name`, `{{project}}` placeholders and the project records in `.boundary/boundary.db`. It must be 1-63 letters, digits, `.`, `_` or `-`, starting with a letter or digit. Set it in the base file only; `infra.<env>.json` cannot change it.

**Warning:** setting or changing `project` on a deployed workspace renames its resources on the next deploy, and a rename can force Terraform to replace a resource. An object storage bucket named after the project (no `bucket` set) is always replaced, and a user_data template that uses `{{project}}` changes, which replaces the instance unless `preserve_instance` is set. Run `boundary-cli deploy <env> <provider> --dry-run` first: it shows planned instance and volume replacements (see below), but it does not flag buckets.

### Keeping long-lived instances (`preserve_instance`)

`user_data` only runs when an instance is first created, but Vultr, DigitalOcean, and Hetzner all **replace** the instance when `user_data` changes. Replacing an instance gives it a new IP and wipes its disk. Set `"preserve_instance": true` under `infrastructure.compute` to add a Terraform `lifecycle { ignore_changes = [...] }` for `user_data`, the OS image, and SSH keys on the compute instance. Edits to the user_data template then apply only to future rebuilds. (The older `ignore_import_drift` flag has the same effect.)

`boundary-cli deploy` also inspects every plan. If it would replace or destroy a compute instance or block volume, it prints which attributes force the replacement and does not apply unless you either:

- pass `--allow-replace`, or
- type the environment name at the prompt (interactive runs only).

`--force` alone does **not** bypass this, so CI can't silently rebuild production. `--dry-run` shows the same warning without blocking.

### Provider-Specific Configuration

**Supported (v0.0.1):** Hetzner, Vultr, DigitalOcean, Scaleway (+ Cloudflare DNS). Copy the matching example env file and fill in real values (never commit `.env*`):

| Provider | Example file | Guide |
|----------|--------------|-------|
| Hetzner | [`env.hetzner.example`](env.hetzner.example) | [docs/HETZNER_PROVIDER_GUIDE.md](docs/HETZNER_PROVIDER_GUIDE.md) |
| Vultr | [`env.vultr.example`](env.vultr.example) | [docs/VULTR_PROVIDER_GUIDE.md](docs/VULTR_PROVIDER_GUIDE.md) |
| DigitalOcean | [`env.digitalocean.example`](env.digitalocean.example) / [`env.do.example`](env.do.example) | [docs/DIGITALOCEAN_PROVIDER_GUIDE.md](docs/DIGITALOCEAN_PROVIDER_GUIDE.md) |
| Scaleway | [`env.scaleway.example`](env.scaleway.example) | [docs/SCALEWAY_PROVIDER_GUIDE.md](docs/SCALEWAY_PROVIDER_GUIDE.md) |

```bash
cp env.hetzner.example .env.hetzner
# edit tokens + SSH-related values, then:
boundary-cli deploy dev hetzner
```

**Experimental:** OCI — see [docs/experimental/](docs/experimental/). The CLI warns but still runs.

**Unsupported:** AWS, GCP, Azure — the CLI rejects these (stub templates only).

Full credential and env-file behavior: [docs/ENV_MANAGEMENT.md](docs/ENV_MANAGEMENT.md).

## License

MIT. See [LICENSE](LICENSE).
