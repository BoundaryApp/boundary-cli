# Shared-host end-to-end test

`run.sh` deploys one real Vultr server and checks [shared hosts](../../docs/SHARED_HOSTS.md) on it with three workspaces: a host project, a project attached to it, and an attached project that conflicts with the host. It destroys the server at the end, whether or not the checks pass.

The server is `vc2-1c-1gb`, the smallest plan boundary-cli maps to. A run takes about as long as one deploy plus a few minutes of updates, so it costs a few cents at Vultr's hourly rate.

## Running it

Put Vultr credentials in `e2e/shared-host/.env.vultr` (gitignored, same format as [`env.vultr.example`](../../env.vultr.example)):

```
vultr_api_key=...
vultr_region=ewr
```

If the API key has an access control list, allow this machine's IP. Then, from the repo root:

```bash
e2e/shared-host/run.sh
```

To use credentials kept elsewhere, pass `--creds <file>`. Only its `vultr_*` lines are copied into the run.

It asks before creating the server. `--yes` skips the question. `--keep` leaves the server up and prints the `destroy` command to run when you're done. Each boundary-cli command adds its workspace to the workspace list (`~/.config/boundary/workspaces.json`), and teardown removes the run's entries unless a server may be left behind. After destroying a kept server, remove them with `npx tsx e2e/forget-workspaces.ts <run folder>`.

You need `terraform`, OpenSSH (`ssh`, `ssh-keygen`, `ssh-agent`) and `openssl`. Credentials for Cloudflare or any other provider aren't needed: the host project has no domains.

## What a run does

Each run gets a random id and works in `e2e/shared-host/.work/<id>/` (gitignored), which holds the three workspaces, a throwaway SSH key and `logs/`. The key never leaves that directory. It is loaded into an `ssh-agent` that only the run uses, because deploy's SSH checks don't pass an identity file. Only the host workspace gets the `vultr_*` lines of the credentials file. The attached workspaces have no credentials and take `sudo_username` from the host workspace.

The host project's `user_data.tftpl` creates `/var/lib/boundary/projects` in its `BOUNDARY-CUSTOM` region, the way a host project serving attached projects would. `user-data generate` rebuilds the module regions around it on each run.

| Check | How |
|-------|-----|
| The host deploys, and the registry exists after boot with mode 1777 | `deploy`, then `stat` over SSH |
| The host update registers the host and starts a server on `127.0.0.1:8080` | `update` in `host/` |
| The attached update finds the server through the host workspace and runs in `/home/e2e/app` | `update` in `attached/` |
| The attached project reaches the host project on localhost, through `../host`, and through `BOUNDARY_PROJECT_DIR_<HOST>` | Steps in `attached/infra.json` print a line each on success |
| A `local` step in the attached project reaches the server | `"$BOUNDARY_SSH"` from the step |
| The registry lists both projects as `succeeded`, and the attached one with `attached_to` | `grep` over SSH |
| A second host update sees the attached project and gets its `BOUNDARY_PROJECT_DIR_*` | `update` in `host/` |
| An update with an overlapping workdir and port is refused before any step, and leaves no registry entry | `update` in `intruder/` |
| `sync-files` into the host project's workdir is refused and uploads nothing | `sync-files` in `intruder/` |
| A held lock stops an update; `--break-lock` takes it over; the lock is released afterwards | The script creates `/run/lock/boundary-update` over SSH |
| `deploy`, `destroy` and `migrate` refuse in the attached workspace | Each one run in `attached/` |

The run prints PASS or FAIL per check and exits non-zero if any check fails. Each command's output is in `logs/NN-<name>.log`, and the SSH checks append to `logs/server-checks.log`.

## Cleaning up

After a successful `destroy`, the script deletes the run's copy of `.env.vultr` and the private key. It keeps the workspaces and logs. Delete `e2e/shared-host/.work/` when you no longer need them.

If `destroy` fails, the script prints the command to retry from the run's `host/` directory. The Terraform state is in `host/.boundary/e2e/vultr/`, so keep that directory until the server is gone.

`deploy` adds the server's host key to `~/.ssh/known_hosts`, and `destroy` removes it.
