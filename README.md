# Boundary CLI

Boundary CLI turns a JSON file into Terraform, deploys it to Hetzner, Vultr, DigitalOcean or Scaleway, and then updates, resizes, archives and restores the server. You run it from (or point it at) a single project directory.

This is an early release (0.0.1). Commands and config fields may change between versions.

## Quick Start

Follow the **[Getting started](docs/GETTING_STARTED.md)** guide (Hetzner, ~10 minutes), or copy [`examples/minimal-hetzner`](examples/minimal-hetzner).

### Project layout

```text
my-project/
  infra.json                 # or infrastructure-config.json (may include initialization.user_data)
  user_data.tftpl
  .env / .env.<provider>     # credentials (never commit)
  .boundary/                 # DB, logs, generated Terraform + state
    <environment>/<provider>/
```

Project name is the directory basename. Commands take `<environment> [provider]` — there is no separate project argument.

In a directory with an `infra.json`, `boundary init <provider>` writes the provider's `.env` file, `.env.user_data` and `user_data.tftpl`, then lists the values you still need to fill in before `boundary deploy`.

To scaffold only `user_data.tftpl` from opinionated modules (spec lives under `infrastructure.initialization.user_data`):

```bash
boundary user-data init --preset node-host
boundary user-data generate
```

See [docs/USER_DATA_MODULES.md](docs/USER_DATA_MODULES.md).

### Install & run

**From source:**

```bash
git clone https://github.com/BoundaryApp/boundary-cli.git
cd boundary-cli
npm install
npm run build          # emits dist/ + migrations + versions.tf
./boundary projects    # or: npx tsx src/index.ts …
# or after build:
node dist/index.js --help
```

**As a package (external project):**

```bash
# from a built checkout
npm pack
cd /path/to/my-project
npm install /path/to/boundary-cli-0.0.1.tgz

npx boundary-cli deploy dev hetzner
# or for a project in another directory:
npx boundary-cli --workspace-root /path/to/my-project deploy dev hetzner --generate-only
```

The package is `boundary-cli` and the command is `boundary`. HashiCorp Boundary also installs a `boundary` command. If you have both, the one first on your `PATH` runs, and `npm install -g` refuses to overwrite HashiCorp's when both would go in the same folder. `npx boundary-cli` always runs this one.

Requires **Node.js ≥ 22** and **Terraform ≥ 1.0**. The CLI depends on the native module `better-sqlite3` and builds it once per Node version on first run, so switching Node versions needs no `npm rebuild`.

### Makefile shortcuts

```bash
make install
make build
make deploy ENV=dev PROVIDER=hetzner
make status
make projects
# optional: WORKSPACE=/path/to/project make deploy ENV=dev PROVIDER=hetzner EXTRA='--generate-only'
```

### More detail

See [CLI_README.md](CLI_README.md) for command reference and packaging notes.
See [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) for a 10-minute Hetzner walkthrough.

## Providers

**Supported (v0.0.1):** Hetzner Cloud, Vultr, DigitalOcean, Scaleway. DNS via Cloudflare is supported with those providers.

**Experimental:** OCI (generators exist; use at your own risk — see [docs/experimental/](docs/experimental/)).

**Unsupported:** AWS, GCP, Azure (stub templates only; the CLI rejects them).

Guides: [Hetzner](docs/HETZNER_PROVIDER_GUIDE.md) · [Vultr](docs/VULTR_PROVIDER_GUIDE.md) · [DigitalOcean](docs/DIGITALOCEAN_PROVIDER_GUIDE.md) · [Scaleway](docs/SCALEWAY_PROVIDER_GUIDE.md)

## Configuration

`infra.json` (preferred) or `infrastructure-config.json` at the workspace root is the source of truth. Optional per-environment overrides: `infra.<environment>.json` (deep-merged onto the base). Example shape:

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
        "mount_directory": "/mnt/data"
      }
    },
    "access": {
      "ssh_public_key": "ssh-ed25519 AAAA… comment"
    },
    "networking": {
      "domains": ["example.com"]
    }
  }
}
```

Credentials live in `.env` / `.env.<provider>` (and optional `.env.<environment>`). See [docs/ENV_MANAGEMENT.md](docs/ENV_MANAGEMENT.md) and provider guides under `docs/`. Optional Mailgun IP allowlist: [docs/EMAIL_MAILGUN.md](docs/EMAIL_MAILGUN.md).

## Development

```bash
npm test
npm run typecheck
npm run lint
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Known limitations: [docs/KNOWN_GAPS.md](docs/KNOWN_GAPS.md).

Storage under `.boundary/` is gitignored. Do not commit `.env*` or Terraform state.

## License

MIT. See [LICENSE](LICENSE).
