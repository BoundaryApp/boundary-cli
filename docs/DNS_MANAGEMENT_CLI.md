# DNS Management CLI

`boundary-cli dns` inspects and changes A records outside a deploy: checking a domain, pointing domains at an IP, and resolving domains that have several A records. During a deploy, DNS is handled for you; see [DNS_MANAGEMENT.md](./DNS_MANAGEMENT.md).

Records that a deployment manages are usually better changed with `boundary-cli deploy <env>`. Terraform owns those records, and the next deploy of that environment changes a manual edit back.

## Options

These work before or after the subcommand name (`boundary-cli dns check --domains …` and `boundary-cli dns --domains … check` are the same):

| Option | Meaning |
|--------|---------|
| `-p, --provider <provider>` | `cloudflare` or `route53` (required) |
| `--domains <list>` | Comma-separated domains (required except for `detect-deployments`). There is no `-d` alias: `-d` is the global `--debug`. |
| `-i, --ip <ip>` | Target IP for `update` and the bare `dns` command |
| `-e, --environment <env>` | The environment you are acting for. Its own Terraform-managed records may be changed, and `.env.cloudflare.<env>` is loaded. |
| `--allow-shared-domains` | Allow changing records managed by **another** environment's Terraform state |
| `-y, --yes` | Skip the confirmation prompt (required when not running in a terminal) |
| `-z, --zone-id` / `-r, --hosted-zone-id` / `-a, --aws-profile` | Provider settings (otherwise read from the environment) |

Use the global `--workspace-root <path>` when running outside the workspace directory.

## Safety

Every command that changes DNS first prints the exact changes it will make, one line per record, noting which environment manages each record:

```
Planned DNS changes:
  delete  api.example.com A 203.0.113.10 (managed by 'production')
  delete  api.example.com A 203.0.113.20 (managed by 'staging')
  create  api.example.com A 203.0.113.30
```

- **Ownership.** A record is managed by an environment when its ID is in `.boundary/<env>/<provider>/terraform.tfstate`. Changes to records managed by any environment other than `-e <env>` are refused unless you pass `--allow-shared-domains`.
- **Confirmation.** You are asked to confirm before anything is applied. Pass `--yes` in scripts; without a terminal, the command refuses to run unless `--yes` is given.
- **Exact records.** Updates and deletes target specific record IDs, so other records with the same name are left alone.

## Commands

### `dns check`

Lists each domain's A records and which environment manages them, and reports domains with more than one A record.

```bash
boundary-cli dns check --provider cloudflare --domains api.example.com,www.example.com
```

### `dns update`

Points each domain at an IP. The command updates the domain's existing A record, or creates one if there is none. Domains that already point at the IP are skipped.

```bash
boundary-cli dns update --provider cloudflare --domains api.example.com --ip 203.0.113.30
```

### `dns resolve-conflicts`

Resolves domains that have more than one A record.

```bash
boundary-cli dns resolve-conflicts --provider cloudflare --domains api.example.com \
  --new-ip 203.0.113.30 --strategy keep_first -e staging
```

| Strategy | Changes |
|----------|---------|
| `remove_all` | Delete every A record for the domain |
| `replace_all` | Delete every A record, then create one for `--new-ip` |
| `keep_first` | Keep the first record, delete the others |
| `update_all` | Change every record to `--new-ip` |

### `dns detect-deployments`

Lists deployments from the local database and the domains each was deployed with, and reports domains that more than one deployment uses. With `--interactive`, it offers to resolve them, asking for a strategy and an IP.

```bash
boundary-cli dns detect-deployments --provider cloudflare --interactive
```

### `dns` (no subcommand)

Checks the domains. With `--interactive`, it prompts for a strategy when conflicts are found. With `--ip`, it then points the domains at that IP.

```bash
boundary-cli dns --provider cloudflare --domains api.example.com --ip 203.0.113.30
```

## Credentials

**Cloudflare:** the command loads `.env.cloudflare`, and `.env.cloudflare.<env>` when `-e` is given, from the workspace root, the same files `deploy` uses. It also reads the environment variables `CLOUDFLARE_API_TOKEN` / `cloudflare_api_token` / `TF_VAR_cloudflare_api_token` and `CLOUDFLARE_ZONE_ID` / `cloudflare_zone_id` / `TF_VAR_cloudflare_zone_id`, or `--zone-id`.

**Route53:** requires the AWS CLI, plus `--hosted-zone-id` or `AWS_ROUTE53_HOSTED_ZONE_ID`. Route53 records are never managed by boundary-cli's Terraform, so ownership checks don't apply to them.

## Migration from the shell script

| Shell script | CLI |
|-------------|-----|
| `dns-management.sh check` | `boundary-cli dns check` |
| `dns-management.sh update` | `boundary-cli dns update` |
| `dns-management.sh resolve-conflicts` | `boundary-cli dns resolve-conflicts` |
| `dns-management.sh detect-deployments` | `boundary-cli dns detect-deployments` |

The CLI now asks for confirmation (or `--yes`) before changing records, and refuses to change records another environment manages.
