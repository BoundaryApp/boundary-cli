# Known gaps (v0.0.1)

What Boundary CLI 0.0.1 doesn't do yet, or does only partly.

## Real deploys

No real `deploy` or `destroy` has been run from the 0.0.1 package yet. The test suite passes, and the Terraform it generates for the Hetzner example passes `terraform validate`. Read the plan before you confirm it, and check your provider's console after `destroy`.

## Provider surface

| Tier | Providers | Notes |
|------|-----------|-------|
| Supported | Hetzner, Vultr, DigitalOcean, Scaleway | Primary docs and examples |
| Experimental | OCI | Generators exist; CLI warns; import/repair coverage uneven |
| Unsupported | AWS, GCP, Azure | Stub Terraform comments only; CLI rejects |

Cloudflare is the supported DNS provider path for v0.0.1.

## Reserved IP allocation

[`src/services/ip-manager.ts`](../src/services/ip-manager.ts) still stubs provider-specific allocation for several paths. The `ip` command and `--allocate-reserved-ip` flows may throw or be incomplete outside Vultr-oriented pieces. Treat reserved-IP automation as incomplete.

## Deploy command complexity

[`src/commands/deploy.ts`](../src/commands/deploy.ts) is a large orchestration module (~2k lines). Behavior is covered by tests and docs, but refactoring for maintainability is deferred.

## Import / repair

Import address builders are strongest for Hetzner, Vultr, DigitalOcean and Scaleway. AWS/GCP/Azure return empty import target lists. Experimental providers may need `--mapping` with addresses from generated `main.tf`.

## Native SQLite dependency

`better-sqlite3` is a native addon, built for one Node version at a time. boundary keeps a copy per Node version under `node_modules/.cache/boundary-cli/better-sqlite3/`, so switching Node versions (nvm, Homebrew) needs no `npm rebuild`. The first run on a new Node version downloads a prebuilt binary or compiles one. Compiling needs Python and a C++ toolchain (Xcode Command Line Tools, build-essential), so platforms without a prebuilt binary may still hit compile issues on that first run.

## Remote state / team backends

v0.0.1 uses local Terraform state under `.boundary/<environment>/<provider>/`. Remote backends (Terraform Cloud, S3, etc.) are not first-class.

## Test suite gaps

Default `npm test` / CI runs with `pool: 'forks'` and `fileParallelism: false` to avoid cross-file `fs-extra` mock pollution.

Several legacy suites are excluded pending modernization for the cwd-centric layout / provider tiers:

- `__tests__/deploy-integration.test.ts`
- `__tests__/deploy-refactor.test.ts`
- `__tests__/credentials.test.ts`
- `__tests__/convert-json-config.test.ts`
- `__tests__/preflight.test.ts`
- `__tests__/provider-validation.test.ts`
- `__tests__/user-data-script-validation.test.ts`

## Packaging

The package isn't on the npm registry yet. Install from a clone, or build a tarball with `npm pack`.
