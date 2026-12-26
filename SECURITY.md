# Security Policy

## Supported versions

Security fixes are accepted against the latest `0.0.x` release line of `boundary-cli`.

## Reporting a vulnerability

Report security issues through [GitHub's private vulnerability reporting](https://github.com/BoundaryApp/boundary-cli/security/advisories/new).

Do **not** open a public issue with exploit details, credentials, or private keys.

Include:

- Affected version or commit
- Reproduction steps (local / lab only)
- Impact assessment if known

## Secrets and local state

Never commit:

- `.env`, `.env.*`, credential backups
- `*.pem`, `*.key`, cloud private keys
- Terraform state (`*.tfstate*`)
- Workspace storage under `.boundary/`
- SQLite DBs under `data/`
- Personal project configs under `projects/`

Use the `env.*.example` files as templates only.

## Native dependencies

`better-sqlite3` is a native addon, built for one Node version at a time. boundary-cli keeps a copy per Node version under `node_modules/.cache/boundary-cli/better-sqlite3/`, so switching Node versions (nvm, Homebrew) needs no `npm rebuild`. The first run on a new Node version downloads a prebuilt binary or compiles one. Report install/runtime failures with Node and OS versions.
