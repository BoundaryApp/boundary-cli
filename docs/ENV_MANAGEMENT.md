# Environment Variable Management

boundary-cli reads credentials and settings from `.env` files in the **workspace root**: the directory that holds `infra.json`. There are no per-project or per-environment subdirectories. Environment-specific files sit next to the base files and carry the environment name in the file name.

Non-secret, per-environment configuration (domains, branches, update steps) belongs in `infra.<env>.json` and its `vars` block instead. See [Per-environment config](#per-environment-config-infraenvjson-and-vars).

## File layout

```
my-project/                      # workspace root
├── infra.json                   # base infrastructure config
├── infra.staging.json           # optional per-environment override
├── .env                         # shared by every environment and provider
├── .env.hetzner                 # provider credentials (alias also works: .env.hcloud)
├── .env.staging                 # environment-specific
├── .env.staging.hetzner         # environment + provider
├── .env.cloudflare              # DNS credentials
├── .env.cloudflare.staging
├── .env.mailgun                 # Mailgun allowlist (optional)
├── .env.mailgun.staging
├── .env.user_data               # user_data / update placeholders
├── .env.user_data.staging
└── .boundary/                   # generated state, DB and logs (gitignored)
    └── <env>/<provider>/        # Terraform working directory per deployment
```

## Precedence

`boundary-cli deploy <env> <provider>` merges these files, later files winning (`src/utils/env.ts`):

1. `<user>/.env`
2. `<user>/.env.<provider>` (or alias)
3. `.env`
4. `.env.<provider>` (or the provider alias, e.g. `.env.hcloud` for `hetzner`, `.env.do` for `digitalocean`)
5. `.env.<env>`
6. `.env.<env>.<provider>` (or alias)

`<user>` is `$XDG_CONFIG_HOME/boundary/` when `XDG_CONFIG_HOME` is set, else `~/.config/boundary/`. Files there apply to every workspace, so a provider key stored once is found everywhere. Any workspace file overrides the same key from `<user>`. The directory is not created for you.

The merged file values are written to `process.env` when a command runs, replacing a variable of the same name exported in your shell. A key in a user-level file therefore takes precedence over the shell's value, including in a workspace that has no key file of its own and relied on the shell's value before. Remove the key from the user-level file, or set it in a workspace file, to keep the other value.

Then, on top of that:

- **Cloudflare:** `.env.cloudflare`, then `.env.cloudflare.<env>`.
- **Mailgun:** `.env.mailgun`, then `.env.mailgun.<env>` (see [EMAIL_MAILGUN.md](./EMAIL_MAILGUN.md)).

Missing files are skipped. Provider files are loaded only when a provider is given.

### `.env.user_data` (placeholders, not merged)

`.env.user_data*` supplies `${name}` placeholders for the startup script, `initialization.files` destinations and owners, and the `lifecycle.update` workdir. boundary-cli uses the **first file that exists**, not a merge:

1. `.env.user_data.<env>`
2. `.env.user_data.<alias>` (`production` ↔ `prod`, `staging` ↔ `stage`, `development` ↔ `dev`)
3. `.env.user_data`

`PROJECT_NAME`, `ENVIRONMENT` and `CLOUD_PROVIDER` are always added, and `sudo_password_hash` (a SHA-512 crypt hash of `sudo_password`) unless the file sets it. These files often hold secrets such as `github_access_token`, so `${name}` placeholders resolve only in the places listed above.

## Supported Variable Formats

The system supports standard `.env` file format:

```bash
# Comments start with #
VARIABLE_NAME=value
QUOTED_VARIABLE="quoted value"
MULTILINE_VARIABLE="line1\nline2"

# Empty lines are ignored
```

## Common Terraform Variables

You do **not** need the `TF_VAR_` prefix in `.env` files. Prefer clean names (e.g. `cloudflare_api_token`) or provider-native names (e.g. `HCLOUD_TOKEN`, `VULTR_API_KEY`). The CLI maps them to `TF_VAR_*` internally before writing `terraform.tfvars`. Existing `TF_VAR_*` keys still work and take precedence if both are set.

### Provider Credentials

**Vultr:**
```bash
vultr_api_key=your_api_key_here
vultr_region=ewr
# Also: VULTR_API_KEY, TF_VAR_vultr_api_key
```

**OCI:**
```bash
tenancy_ocid=ocid1.tenancy.oc1..
user_ocid=ocid1.user.oc1..
fingerprint=your_fingerprint
private_key_path=/path/to/private_key.pem
oci_region=us-ashburn-1
```

**Scaleway:**
```bash
scaleway_access_key=your_access_key
scaleway_secret_key=your_secret_key
scaleway_organization_id=your_org_id
scaleway_project_id=your_project_id
scaleway_region=fr-par
scaleway_zone=fr-par-1   # optional, defaults to <region>-1
# Also: SCW_ACCESS_KEY, SCW_SECRET_KEY, SCW_DEFAULT_PROJECT_ID, SCW_DEFAULT_ZONE, …
```

**DigitalOcean:**
```bash
digitalocean_token=your_api_token_here
digitalocean_region=nyc1
# Also: DIGITALOCEAN_TOKEN
```

**Hetzner:**
```bash
hcloud_token=your_hetzner_cloud_api_token_here
hetzner_location=fsn1
# Also: HCLOUD_TOKEN, TF_VAR_hcloud_token, TF_VAR_hetzner_token
```

### DNS Configuration

**Cloudflare** (often in `.env.cloudflare` or `.env.cloudflare.<environment>`):
```bash
cloudflare_api_token=your_api_token
cloudflare_zone_id=your_zone_id
# Also: CLOUDFLARE_API_TOKEN / CLOUDFLARE_ZONE_ID or TF_VAR_*
```

**Mailgun** (`.env.mailgun` or `.env.mailgun.<environment>` — for `infrastructure.email` IP allowlist; see [EMAIL_MAILGUN.md](./EMAIL_MAILGUN.md)):
```bash
mailgun_api_key=key-your_private_api_key
# Also: MAILGUN_API_KEY
```

**Route53:**
```bash
TF_VAR_aws_access_key_id=your_access_key
TF_VAR_aws_secret_access_key=your_secret_key
TF_VAR_route53_zone_id=your_zone_id
```


## Per-environment config (`infra.<env>.json` and `vars`)

`infra.<env>.json` (or `infrastructure-config.<env>.json`) is deep-merged onto `infra.json` when you deploy or update that environment. Objects merge key by key. **Arrays are replaced wholesale**, so overriding one value inside `domains`, `steps` or `files` would mean copying the whole array.

Use `vars` instead. Define placeholders once in `infra.json` and override only the values in each environment:

```json
// infra.json
{
  "vars": { "domain": "storefront.example", "branch": "main" },
  "infrastructure": {
    "networking": { "domains": ["api.{{vars.domain}}", "{{vars.domain}}"] },
    "lifecycle": {
      "update": {
        "workdir": { "relative_to": "github-clone" },
        "steps": [
          { "run": "git fetch && git checkout {{vars.branch}} && git pull" },
          { "script": "./scripts/migrate.sh", "env": { "APP_ENV": "{{environment}}" } }
        ]
      }
    }
  }
}
```

```json
// infra.staging.json
{ "vars": { "domain": "staging.storefront.example", "branch": "staging" } }
```

Placeholders work in every string value, after the merge:

| Placeholder | Value |
|-------------|-------|
| `{{environment}}` | The environment being deployed or updated |
| `{{project}}` | The project name: top-level `project` in infra.json, or the workspace directory name |
| `{{vars.<name>}}` | `vars.<name>` from the merged config |

Rules:

- `vars` values must be strings, numbers or booleans. They may use `{{environment}}` and `{{project}}`, but not other vars.
- An undefined `{{vars.x}}` or an unknown name such as `{{env}}` is an error that names the file and the key path.
- Anything that is not a bare name, such as Go templates like `{{.State.Running}}` or `{{json .}}`, is left as-is.
- Keep secrets out of `vars`: infra JSON is committed. Use `.env.user_data*` and `${name}` for secrets.

### Overriding a var for one run (`--var`)

`boundary-cli update` and `boundary-cli sync-files` accept `--var name=value`, repeatable. It beats `infra.json` and `infra.<env>.json` for that run only:

```bash
boundary-cli update production vultr --var ref=$(git rev-parse origin/staging)
```

- The name must already be defined in the merged `vars`, so give it a default in `infra.json` (for example `"ref": "origin/main"`). A name that isn't defined is an error, like an undefined `{{vars.x}}`.
- The value may use `{{environment}}` and `{{project}}`. Control characters such as newlines are rejected.
- Vars are pasted into step strings as-is. When a value ends up in a shell command, pass it through a step's `env` (which is quoted) rather than writing `{{vars.x}}` into a `run` or `local` command.
- `deploy` and `preflight` don't take `--var`.

### In `user_data.tftpl`

The same placeholders work in the startup script. `deploy` and `preflight` resolve them for the environment being deployed, before `${name}` values from `.env.user_data*`. One template then serves every environment:

```bash
# BOUNDARY-CUSTOM region of user_data.tftpl
echo "APP_DOMAIN={{vars.domain}}" > .env
docker compose up -d
```

- An undefined `{{vars.x}}` is an error that names the template line.
- Any other `{{…}}` is left for the shell, since scripts can contain mustache or Go templates.
- `user-data generate` keeps placeholders in module options as written. With `"branch": "{{vars.branch}}"` under `options.github-clone`, each environment clones its own branch.

The rendered script is what Terraform compares. If a template edit resolves to the same text for an existing environment, its instance sees no change. If the text does change, Vultr and DigitalOcean replace the instance unless `preserve_instance` is set; see [CLI_README.md](../CLI_README.md#keeping-long-lived-instances-preserve_instance).

If an environment ends up with the same domains as another deployed environment, `deploy` refuses to run. This happens, for example, when `infra.staging.json` is missing or doesn't override `vars.domain`. See [DNS_MANAGEMENT.md](./DNS_MANAGEMENT.md#domain-ownership-between-environments).

## Security

- Never commit `.env*` files. The default `.gitignore` excludes `.env` and `.env.*`. Commit `env.*.example` files that document the keys instead (see the examples in the repository root).
- Use separate credentials (and ideally separate DNS zones) for production and non-production environments.
- `ship-image` refuses to build if `.env*` files would be sent to Docker. See [UPDATE_COMMAND.md](./UPDATE_COMMAND.md).

## Troubleshooting

- **A value isn't picked up:** check the file name against the precedence list. A later file overrides an earlier one, and `.env.<env>.<provider>` wins over everything else.
- **`${name}` left unreplaced in user_data:** the key is not in the `.env.user_data*` file that was used. Only the first matching file is read.
- **`Invalid placeholder in infra.json + infra.staging.json: …`:** a `{{…}}` placeholder did not resolve. The message gives the key path.
- **`user_data.tftpl:<line>: {{vars.x}} is not defined in "vars"`:** the startup script uses a var that the merged config for this environment doesn't define.
- Run `boundary-cli validate --environment <env>` to check template variables before deploying.

## Object storage (Hetzner / S3-compatible API)

When `infrastructure.storage.object_storage.enabled` is `true` in `infra.json` or `infrastructure-config.json`, the Terraform stack can create a bucket using **Hetzner Object Storage**’s S3-compatible API. The CLI generates the **`hashicorp/aws` provider with a custom endpoint** for that API only; it does **not** provision resources in Amazon AWS.

### Infra JSON (intent only)

- `enabled`: turn object storage on or off.
- `bucket` (optional): explicit bucket name; if omitted, Terraform derives a name from project and environment.

Do **not** put endpoint, region/location, or credentials in infra JSON. Use environment variables (written into generated `terraform.tfvars` on deploy) instead.

### Terraform variables (via `TF_VAR_*` or `.env`)

Set these so the generated `terraform.tfvars` includes valid values (deploy reads them like other provider secrets):

| Variable | Purpose |
|----------|---------|
| `TF_VAR_object_storage_location` | **Preferred shortcut:** Hetzner Object Storage location only (e.g. `fsn1`, `nbg1`, `hel1`). Terraform builds the S3 URL as `https://<location>.your-objectstorage.com` when `TF_VAR_object_storage_s3_endpoint` is unset. |
| `TF_VAR_object_storage_s3_endpoint` | Optional **full** S3 API URL override. If set (non-empty), it wins over `object_storage_location`. |
| `TF_VAR_object_storage_region` | Region string for the Terraform AWS provider (often required even with a custom endpoint; default in generated tfvars is `eu-central-1` if unset) |
| `TF_VAR_object_storage_access_key` | Hetzner Object Storage access key |
| `TF_VAR_object_storage_secret_key` | Hetzner Object Storage secret key |

You must set **at least one** of `TF_VAR_object_storage_s3_endpoint` or `TF_VAR_object_storage_location` (plus keys) so the provider has a valid endpoint.

Provider compatibility: object storage provisioning is only wired for **`hetzner`** in this CLI version. Other providers will fail validation if object storage is enabled.
