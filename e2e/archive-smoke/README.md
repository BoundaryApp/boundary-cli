# Archive smoke run

`run.sh` checks `archive` and `restore` against a real Scaleway server. It deploys a Docker host, loads test data, archives it with one Ctrl-C during `copy` and a `--resume`, checks the server's resources are gone, restores it, and compares every file with a listing taken before the archive. It prints PASS or FAIL for each check. The restored server, its IP and the snapshot are deleted at the end, whether or not the checks pass.

A run takes about 15 minutes and costs a few cents: a PLAY2-PICO server billed by the hour, a flexible IP, and a 20 GB snapshot that exists for a few minutes. The archive, about 305 MB, is written to the run's workspace on this machine.

## Running it

Put credentials in `e2e/archive-smoke/.env.scaleway` (gitignored, same format as [`env.scaleway.example`](../../env.scaleway.example)), or pass `--creds <file>`; only its `scaleway_*` lines are copied into the run. Then, from the repo root:

```bash
e2e/archive-smoke/run.sh
```

`--yes` skips the question before anything is created. `--keep` leaves the restored server up and prints the `destroy` command. Each boundary-cli command adds its workspace to the workspace list (`~/.config/boundary/workspaces.json`), and teardown removes the run's entries unless a server or a snapshot may be left behind. After destroying a kept server, remove them with `npx tsx e2e/forget-workspaces.ts <run folder>`.

You need `terraform`, OpenSSH, `openssl`, `curl`, `jq` and `pgrep`.

## The fixture

The server runs a compose stack from the `BOUNDARY-CUSTOM` region of `templates/user_data.tftpl`: nginx serving the bind-mounted `/srv/site` on port 8080, and an Alpine writer appending a line to the named volume `appdata` every second. `infra.json` archives `docker-volume:appdata` and `/srv/site` with the Docker defaults (no `stop` or `start` steps), plus `/opt/app/secret.env` as an `extra_paths` file.

After deploy, `server/fixture.sh` loads the data over SSH, so a restored server starts with only what user_data creates:

- in the volume: 300 MB of random blobs, a hard-link pair, a relative symlink, a 0600 file owned by uid 1234, and 200 small files owned by uid 1234;
- in `/srv/site`: a page with the run id, a 1 MB file with mode 0640 owned by uid 1234, and a symlink;
- `/opt/app/secret.env`, mode 0600.

`server/listing.sh` prints every path's type, mode, owner, link count, symlink target, size and sha256, leaving out the writer's `ticks.log`, which keeps growing.

## Checks

| Check | How |
|-------|-----|
| 1. Deploy, and the stack is healthy | `deploy`, then the nginx healthcheck over SSH |
| 2. `archive --dry-run` changes nothing | Exit 0, the dry-run line, and nginx still running |
| 3. Ctrl-C during `copy` stops the run | SIGINT to every process of the run once `copy` starts, as a terminal does; a non-zero exit, and the app's containers running again afterwards |
| 3. `--resume` finishes | Exit 0, and resume runs `stop` again rather than skipping it |
| 4. Nothing is left | The Scaleway API lists no server or volume named for the run, and no IP with the old address |
| 4. `archive --list` and `deploy` | One archive listed; `deploy` refuses with "is archived" |
| 5. `restore` finishes | Exit 0 |
| 6. The data matches | The listing after restore equals the one before; the page has the run id; the writer appends to the restored `ticks.log`; user_data's boot page is in `/srv/site.pre-restore-<id>` |
| Cleanup | `archive --cleanup` deletes the snapshot, and `destroy` leaves nothing |

If `--cleanup` doesn't delete a snapshot (it only deletes those of finished archives), the script deletes it through the API so it doesn't keep billing.

Each run works in `e2e/archive-smoke/.work/<id>/`: the workspace (`ws/`, which holds the archive store and the CLI's run logs under `.boundary/`), a throwaway SSH key, the two listings and `logs/`. Delete `.work/` when you no longer need it. If `destroy` fails, the script prints the command to retry from `ws/`; keep that directory until the resources are gone, since it holds the Terraform state.
