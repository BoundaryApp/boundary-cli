# Mailgun IP Allowlist

Optional Boundary integration that keeps Mailgun’s account IP allowlist in sync with your VPS public IP when deployments change address.

This is **not** Terraform-managed. Boundary calls Mailgun’s REST API (`/v2/ip_whitelist`) after deploy and before destroy.

## Config (`infra.json`)

```json
{
  "infrastructure": {
    "email": {
      "provider": "mailgun",
      "options": {
        "manage_ip_allowlist": true,
        "remove_on_destroy": true,
        "region": "us",
        "description": "boundary:{{project}}:{{environment}}"
      }
    }
  }
}
```

| Field | Default | Meaning |
|-------|---------|---------|
| `provider` | — | Only `mailgun` is supported |
| `manage_ip_allowlist` | `false` | Must be `true` to enable mutations |
| `remove_on_destroy` | `true` | Delete this env’s tagged entry on destroy |
| `region` | `us` | `us` or `eu` API endpoint |
| `description` | `boundary:{{project}}:{{environment}}` | Ownership tag; only tagged entries are pruned |

The `email` block is **CLI-only** (stripped before Terraform), same as `lifecycle`.

Absent block / `manage_ip_allowlist: false` → no-op.

## Credentials

Copy [`env.mailgun.example`](../env.mailgun.example) to `.env.mailgun` (or `.env.mailgun.<environment>`):

```bash
mailgun_api_key=key-your-private-api-key
# Also accepted: MAILGUN_API_KEY
```

Use a **private** Mailgun API key (not a domain sending key).

## Behavior

### Deploy

After a successful `terraform apply`:

1. Resolve `public_ip` from Terraform output/state
2. `GET` allowlist
3. `POST` the new IP with the ownership description (if missing)
4. `DELETE` other entries that share the same description (not foreign/untagged IPs)

Mailgun failures are **non-fatal**: infra stays up; repair with `boundary-cli email sync`.

### Destroy

Before `terraform destroy`, if `manage_ip_allowlist` and `remove_on_destroy` are true, Boundary deletes tagged allowlist entries for this project/env. Failures are warned; destroy continues.

## CLI

```bash
# Sync current deployment IP (same as post-deploy)
boundary-cli email sync production hetzner

boundary-cli email sync production hetzner --dry-run

# Inspect account allowlist
boundary-cli email list
boundary-cli email list -e production -r eu

# Remove one IP (warns if description is not this project/env tag)
boundary-cli email remove 203.0.113.10 -e production
boundary-cli email remove 203.0.113.10 -e production --force
```

## Safety

- Entries are scoped by **description tag**, so shared Mailgun accounts do not wipe unrelated allowlist IPs.
- Cutover is **add new, then delete old** so SMTP/API keep working during IP changes.
- Prefer a reserved/floating IP when possible so Mailgun never needs an update.

## Related

- [ENV_MANAGEMENT.md](./ENV_MANAGEMENT.md) — credential loading
- [IP_MANAGEMENT.md](./IP_MANAGEMENT.md) — reserved IPs (reduces allowlist churn)
