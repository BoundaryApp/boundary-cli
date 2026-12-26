# Repair command

The `repair` command finds **drift** between deployment rows in the SQLite database and what exists under `.deployments/<project>/<environment>/<provider>/` (generated Terraform plus `terraform.tfstate`). It can optionally **regenerate** Terraform from `infrastructure-config.json`, run **`terraform init`**, and run the same **import** flow as `import-state` (API discovery plus IDs from `terraform_remote_ids`).

## Usage

```bash
boundary-cli repair [options]
```

## Options

| Option | Description |
|--------|-------------|
| `-p, --project <name>` | Only consider deployments for this project (default: workspace directory name). |
| `-e, --environment <name>` | Only consider this environment (e.g. `dev`). |
| `--provider <provider>` | Only consider this provider (canonical name or alias). |
| `--steps <csv>` | Comma-separated steps: `generate`, `init`, `import`. Default: `generate,init,import`. |
| `--statuses <csv>` | Deployment `status` values to scan. Default: `deployed,deploying,pending`. |
| `--apply` | Execute repair steps. Without this flag, the command **only lists drift** (dry run). |
| `--save-db` | When the import step runs: persist merged remote IDs to `terraform_remote_ids` (same as `import-state --save-db`). |

## How it works

1. **Query** — Loads rows from `deployments` joined to `projects` and `environments` so paths use **project and environment names** (not internal UUIDs). Rows must match `--statuses` and any filters.

2. **Classify** — For each row, inspects `.deployments/<project>/<env>/<provider>/`:
   - **missing_dir** — Directory does not exist.
   - **missing_config** — Required Terraform files are missing (`main.tf`, `variables.tf`, `providers.tf` per `hasConfigFiles` in `tools.ts`).
   - **missing_state_or_outputs** — Config exists but `terraform.tfstate` is missing or does not expose the usual “running infrastructure” outputs (same heuristic as status: `hasRunningInfrastructure`).

3. **Repair** (only with `--apply`) — For each row that still has drift, runs the selected `--steps` in order:
   - **generate** — `deploy --generate-only` (skips DB deployment creation; uses `DeployManager` with `skipPreflight` / `skipDnsChecks`).
   - **init** — `terraform init -upgrade -input=false` when `main.tf` exists.
   - **import** — `runImportStateCli` with `--discover` and `--from-db` (Cloudflare env vars required for discovery; see [import-state](../CLI_README.md)). If `repair` already ran `init`, import skips its own `terraform init`.

## Prerequisites

- **Database**: Not available when `SKIP_DB_INIT` is set; repair exits with a warning.
- **Project config**: `infra.json` (plus `infra.<environment>.json`, if present) in the workspace root must be valid for **generate**.
- **Import discovery**: Same as `import-state --discover` — see [CLI_README.md](../CLI_README.md) (`boundary-cli import-state`); requires e.g. `TF_VAR_cloudflare_api_token`, `TF_VAR_cloudflare_zone_id`, and provider tokens as documented for your stack.
- **Migrations**: `terraform_remote_ids` table must exist if you use `--from-db` / `--save-db`.

## Limitations (v1)

- Does not fix **orphan** directories under `.deployments/` with no matching DB row.
- Does not detect **cloud resources destroyed** while the DB still says `deployed`.
- Assumes **local** state under `.deployments/.../terraform.tfstate` (not remote backend–specific recovery).

## Examples

### List drift only (default)

```bash
./boundary-cli repair
./boundary-cli repair --project myapp --environment dev
```

### Apply full pipeline for filtered deployments

```bash
./boundary-cli repair --project myapp --environment dev --apply
```

### Regenerate and init only (no import)

```bash
./boundary-cli repair --apply --steps generate,init
```

### Only import (after you already regenerated and ran init)

```bash
./boundary-cli repair --apply --steps import --save-db
```

## Related commands

- `boundary-cli status` — Combined DB and filesystem view.
- `boundary-cli deploy --generate-only` — Regenerate Terraform only.
- `boundary-cli import-state` — Manual import with more flags (`--list`, `--dry-run`, `--mapping`, etc.).
- `boundary-cli preflight` — Validate generated files before apply.
