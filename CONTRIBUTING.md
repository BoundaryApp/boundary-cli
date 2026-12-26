# Contributing to Boundary CLI

Thanks for contributing. This project is a TypeScript CLI that turns JSON infrastructure config into per-environment Terraform working directories under `.boundary/`.

## Prerequisites

- Node.js ≥ 22
- Terraform ≥ 1.0
- npm (CI uses `npm ci` with a lockfile)

## Setup

```bash
npm install
npm run build
npm test
npm run typecheck
npm run lint
```

Run the CLI from a built tree:

```bash
./boundary-cli --help
# or
node dist/index.js --help
```

Point at an external project with `--workspace-root` or `BOUNDARY_WORKSPACE_ROOT`.

## Provider tiers (v0.0.1)

| Tier | Providers | Expectation |
|------|-----------|-------------|
| Supported | `hetzner`, `vultr`, `digitalocean`, `scaleway` | Documented; CI-covered generators |
| Experimental | `oci` | Generators exist; CLI warns |
| Unsupported | `aws`, `gcp`, `azure` | CLI rejects; stubs only |

DNS via **Cloudflare** is the supported DNS path for v0.0.1.

Prefer fixing or documenting supported providers before expanding experimental ones. Do not advertise unsupported providers as ready.

## Pull requests

1. Keep changes focused; match existing TypeScript and command patterns under `src/commands/` and `src/utils/`.
2. Add or update tests under `__tests__/` for behavior changes.
3. Update docs when changing public CLI flags or provider claims (`README.md`, `CLI_README.md`, `docs/`).
4. Never commit secrets: `.env*`, `*.pem`, Terraform state, `.boundary/`, or live project trees under `projects/`.
5. Ensure `npm run typecheck`, `npm test`, and `npm run build` pass locally.

## Code of conduct

Be respectful. Report security issues privately (see [SECURITY.md](SECURITY.md)), not in public issues.
