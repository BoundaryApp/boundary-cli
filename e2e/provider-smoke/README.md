# Provider smoke run

`run.sh` is the check a provider passes before it moves from the experimental tier to supported. It deploys one real server in your account, runs `update`, a `migrate` resize, a `migrate` that adds a volume and moves a directory onto it, `cost`, `migrate --cleanup` and `destroy`, and prints PASS or FAIL for each check. Everything is destroyed at the end, whether or not the checks pass.

Only Scaleway has hooks so far. A run takes about 20 minutes and costs a few cents: the server is billed per hour, and the volume, two snapshots and flexible IP exist for part of that hour.

## Running it

Put credentials in `e2e/provider-smoke/.env.<provider>` (gitignored, same format as the provider's `env.*.example`). For Scaleway, `e2e/provider-smoke/.env.scaleway`:

```
scaleway_access_key=...
scaleway_secret_key=...
scaleway_organization_id=...
scaleway_project_id=...
scaleway_region=fr-par
scaleway_zone=fr-par-1
```

The API key needs Instances, Block Storage and IAM SSH key permissions for the project. Use a project with no other SSH keys if you can: Scaleway installs every enabled key in the project on the server. Then, from the repo root:

```bash
e2e/provider-smoke/run.sh scaleway
```

`--creds <file>` reads credentials from elsewhere; only its `<provider>_*` lines are copied into the run. `--yes` skips the question before anything is created. `--keep` leaves the server up and prints the `destroy` command. Each boundary-cli command adds its workspace to the workspace list (`~/.config/boundary/workspaces.json`), and teardown removes the run's entries unless a server may be left behind. After destroying a kept server, remove them with `npx tsx e2e/forget-workspaces.ts <run folder>`.

You need `terraform`, OpenSSH (`ssh`, `ssh-keygen`, `ssh-agent`), `openssl`, `curl` and `jq`. Cloudflare credentials aren't needed: the project has no domains.

## What a run does

Each run gets a random id and works in `e2e/provider-smoke/.work/<id>/`, which holds the workspace (`ws/`), a throwaway SSH key and `logs/`. The key is loaded into an `ssh-agent` only the run uses. The server starts an nginx container on port 8080 serving `/srv/data` (the `BOUNDARY-CUSTOM` region of `templates/user_data.tftpl`), and `user-data generate` adds the `sudo-user`, `ssh-keys` and `docker` modules around it.

| Check | How |
|-------|-----|
| 1. Deploy, and the app answers on `localhost:8080` | `deploy`, then `curl` over SSH |
| 2. `update` delivers a changed file | `site/index.html` changes from `smoke-v1-<id>` to `smoke-v2-<id>`; the update's last step prints the page |
| 3. `migrate` resizes to the next type (compute 1/2 to 2/4) | `migrate`, then `nproc` and `curl` over SSH |
| 4. `migrate` adds a volume and moves `/srv/data` onto it | `external_volume.enabled` set to `true`; `findmnt` for `/mnt/data` and the bind mount at `/srv/data`; the page still has `smoke-v2-<id>` |
| 5. `cost --json` covers every billed resource | The server and both volumes (root and data) have a month estimate; the snapshots and the IP have an estimate or a gap naming them |
| 6. `migrate --cleanup` deletes the snapshots | Each snapshot id from the migrate logs is looked up through the provider API |
| 7. `destroy` leaves nothing behind | The provider API lists no server or volume named `smoke-<id>-e2e`, and no IP with the server's address |

Each command's output is in `logs/NN-<name>.log`, the SSH checks append to `logs/server-checks.log`, and the cost report is `cost.json`.

## Adding a provider

Add a case to the provider hooks in `run.sh`: the credential prefix, the types compute 1/2 and 2/4 map to, the SSH user that holds the deploy key at first boot, and three functions. `provider_setup` reads the credentials, `provider_snapshot_gone <id>` checks a snapshot is deleted, and `provider_leftovers <name> <ip>` prints anything `destroy` left behind.

## Cleaning up

After a clean `destroy`, the script deletes the run's credentials copy and private key and keeps the workspace and logs. Delete `e2e/provider-smoke/.work/` when you no longer need them. If `destroy` fails, it prints the command to retry from `ws/`; keep that directory until the resources are gone, since it holds the Terraform state.
