# Migrate command

`boundary-cli migrate` takes a running deployment to the infrastructure `infra.json` now describes, and moves data where that needs it. Edit `infra.json` to the target state, then run it. Two kinds of change are supported, on Vultr, Hetzner, DigitalOcean and Scaleway:

- **Resize in place.** `compute.vcpus` / `compute.ram_gb` changed. migrate snapshots the server, stops the app, applies the new size, waits for the reboot and starts the app again.
- **Add a volume.** `storage.external_volume.enabled` changed to `true`. migrate creates and attaches the volume, mounts it at `mount_directory`, and moves the directories listed in `lifecycle.migrate.move_to_volume` onto it.

A plan that does both runs the resize first, in its own stop/start window. On Scaleway the server's `additional_volume_ids` attaches the volume, so that resize apply also creates and attaches it; adding a volume alone doesn't restart a Scaleway server. SBS volumes can grow but not shrink. Replacing the server is not supported yet.

## Usage

```bash
boundary-cli migrate <environment> [provider]
boundary-cli migrate production vultr --dry-run
boundary-cli migrate production vultr
boundary-cli migrate production vultr --resume
boundary-cli migrate production vultr --rollback
boundary-cli migrate production vultr --cleanup
```

| Option | Description |
|--------|-------------|
| `--dry-run` | Generate Terraform, plan, and print the migration. Changes nothing on the server or in the cloud account. |
| `--resume` | Continue a failed or interrupted migration from the first phase that didn't finish. |
| `--rollback` | Undo a failed or interrupted migration (see [Rolling back](#rolling-back)). |
| `--cleanup` | Delete what a finished migration kept: the original directories and the snapshot. |
| `--confirm <environment>` | Confirm by naming the environment on the command line instead of at a prompt. Required without a terminal. |
| `--skip-snapshot` | Don't snapshot the server first. |
| `--snapshot-timeout <minutes>` | How long to wait for the snapshot before the run stops, default 30. A live snapshot of a large disk can take longer. The snapshot carries on at the provider after a timeout, and `--resume` waits for the same one. |
| `--break-lock` | Remove a server-wide update lock left behind by a killed `update` or `migrate`, then take it. |
| `-u, --user <name>` | SSH user for `stop` / `start` / `verify` steps (default: `sudo_username`, then `root`, `ubuntu`). |
| `-i, --identity <path>` | SSH private key (or set `BOUNDARY_SSH_IDENTITY`). |

Provider defaults to `vultr`, as for `deploy` and `update`.

migrate also needs SSH as `root`, because it mounts filesystems and edits `/etc/fstab`. The `ssh-keys` user-data module lets root log in with a key, never a password.

## Config (`infrastructure.lifecycle.migrate`)

```json
{
  "infrastructure": {
    "compute": { "vcpus": 2, "ram_gb": 4, "preserve_instance": true },
    "storage": {
      "external_volume": { "enabled": true, "size_gb": 40, "mount_directory": "/mnt/data" }
    },
    "lifecycle": {
      "migrate": {
        "workdir": { "relative_to": "github-clone" },
        "data_paths": ["/home/app/app/uploads"],
        "move_to_volume": ["/home/app/app/uploads"],
        "stop": [{ "run": "docker compose stop" }],
        "start": [{ "run": "docker compose up -d" }],
        "verify": [{ "run": "curl -fsS http://localhost:8080/health" }]
      }
    }
  }
}
```

| Field | Description |
|-------|-------------|
| `workdir` | Directory for the steps; same forms as [`lifecycle.update.workdir`](./UPDATE_COMMAND.md#workdir). Defaults to `lifecycle.update.workdir`. |
| `data_paths` | Absolute server paths that hold data, or `docker-volume:<name>` (see below). Used by `deploy` to refuse plans that would leave it behind. |
| `move_to_volume` | Entries from `data_paths` to move onto the volume. Each path `P` is copied to `<mount_directory>/<basename of P>` and bind-mounted back at `P`, so the app keeps using the same path. A Docker volume's copy goes to `<mount_directory>/<volume name>`. Two entries that would land in the same directory are an error. |
| `stop`, `start`, `verify` | [`lifecycle.update` steps](./UPDATE_COMMAND.md#steps). `stop` must leave the moved paths unchanging, for example by stopping the containers that write them. `verify` fails the migration with a non-zero exit. |

Without `stop` and `start`, a resize or a data move uses the [Docker defaults](#docker-defaults). Set both or neither; migrate refuses one without the other. Use `{ "run": "true" }` when there's nothing to stop. Paths may contain letters, digits and `._@+-/`.

Set `compute.preserve_instance` to `true` before adding a volume. If enabling the volume changes the generated `user_data`, for example by adding the `external-volume` module, then without `preserve_instance` the plan replaces the server, and migrate refuses it.

The block is CLI-only: it's removed with the rest of `lifecycle` before Terraform sees the config.

`docker-volume:<name>` names a Docker volume instead of its path. migrate looks it up on the server as root while planning: a volume with exactly that name, or else the one compose created for a volume of that name in any project, so `docker-volume:production_data` finds a volume compose named `myapp_production_data`. It refuses a name that matches more than one volume (name the volume exactly), a volume that doesn't exist, and a volume whose driver isn't `local`. The volume's `_data` directory is what moves, so the original kept by `switch` stays inside the volume's directory, where Docker doesn't list it as a volume. The plan prints the path each reference resolved to and the containers that mount it.

## Docker defaults

When `lifecycle.migrate` has no `stop` and `start` steps, a resize or a data move stops and starts the server's Docker containers itself. migrate checks the server as root while planning, including with `--dry-run`, and again just before it stops anything.

It refuses the defaults, before anything changes, when:

- Docker isn't running, or no containers are running
- the server is a Swarm node, or a k3s, microk8s or kubelet service, or podman containers, are running
- a container is removed when it stops (`docker run --rm`, `compose run`), since it couldn't be started again
- a container is restarting, unhealthy or paused

It warns, and continues after the confirmation, when processes outside Docker listen on a port (other than sshd, systemd-resolved, Docker's own and a few other system services), when no container has a Docker healthcheck and `lifecycle.migrate` has no `verify` steps, and when the domains can't be checked because curl isn't installed. The warnings and the containers are printed with the phases.

**Stop.** migrate records each running container, its health, the HTTPS status code of each domain in `networking.domains` (wildcards skipped, requested on the server through `127.0.0.1`), and the number of log lines matching `error|exception|traceback|fatal|panic` in the last 10 minutes. It then runs `docker stop` on the containers, compose dependents before the services they depend on, so each container gets its own stop timeout (`stop_grace_period`; Docker's default is 10 seconds). All running containers are stopped, including other projects' on a shared server, since the resize reboots it anyway.

**Start.** `docker start` on the same containers, dependencies first. Before starting the next group it waits up to two minutes for the previous group's healthchecks.

**Verify.** migrate waits up to five minutes until every recorded container is running, every container with a healthcheck is healthy, and every domain that answered below 500 before answers below 500 again. A container that exits, disappears or is killed for running out of memory fails the run at once. Once everything is up it waits 20 seconds and fails if any container restarted. On failure it prints the last lines of each container that isn't up and saves 40 lines of each to the run log. It doesn't fail on a domain whose status changed but stays below 500, or on a container logging error-looking lines at more than three times its earlier rate (and at least 5 lines); it prints these as notes. Then any `lifecycle.migrate.verify` steps run.

These checks can't tell whether the app works. A Django site that serves its error page with status 200, or a worker that runs but can't reach its broker, passes. Add `verify` steps for a check of the app itself:

```json
"lifecycle": {
  "migrate": {
    "verify": [{ "run": "curl -fsS --retry 12 --retry-delay 5 --retry-all-errors https://api.example.com/health" }]
  }
}
```

## What a run does

migrate generates Terraform as `deploy` does, plans, and reads the plan. A plan with changes it can't place (anything to a server or volume besides a resize or a new volume) stops the run before anything changes. Changes to other resources, such as DNS records, are left for `boundary-cli deploy` afterwards and listed at the end.

It prints the phases, marks the ones where the app is stopped, and asks you to type the environment name. Then it runs the phases in order, recording each one in `.boundary/boundary.db` as it finishes:

| Phase | What happens |
|-------|--------------|
| `preflight` | Each path in `move_to_volume` is a directory and not a mount point, all of them fit in 90% of `size_gb`, and `rsync` is installed. |
| `snapshot` | Snapshot the server through the provider API and wait until it's available. |
| `resize-stop` | Run `stop`, or the default Docker stop. |
| `resize-apply` | `terraform apply` with `-target` on the instance. |
| `resize-wait` | Wait until SSH answers with a new boot id (up to 10 minutes). |
| `resize-start` | Run `start`, then `verify`; or the default Docker start and verify, then `verify`. |
| `volume-apply` | `terraform apply` with `-target` on the volume and its attachment. |
| `volume-mount` | Find the volume by its `/dev/disk/by-id/` name. Format it as ext4 only if it has no filesystem and is the expected size. Replace any provider automount with a mount at `mount_directory`, add an fstab entry by UUID with `nofail`, and write `/etc/boundary/volume_path`. |
| `copy` | `rsync -aHAX --numeric-ids` each path onto the volume while the app runs. |
| `stop` | Run `stop`. |
| `sync` | Fail if a running container mounts a moved path or a directory holding one, or a process has a file open for writing under one (from `/proc/*/fd` and each fd's open flags). Then the same rsync with `--delete`, so the copy matches the original exactly. Two seconds later, rsync compares again without copying and fails if anything changed. A failure here leaves the originals in place and starts the app again. |
| `switch` | Rename each path to `<path>.pre-migrate-<id>`, create an empty directory with the same owner and mode, add a bind entry to fstab, and mount it. For paths inside Docker's root directory, add `/etc/systemd/system/docker.service.d/boundary-volume-<id>.conf` with `RequiresMountsFor=` the mount directory and those paths. fstab entries with `nofail` aren't ordered before `local-fs.target`, so without it Docker could start before the volume is mounted after a reboot and write beneath the bind mount. |
| `start` | Run `start`, then `verify`. |

Before each `terraform apply`, migrate plans with `-target` and checks the plan. Terraform includes a target's dependencies in a targeted apply, so if that plan would change anything besides the targets, migrate stops without applying.

`/etc/fstab` is backed up to `/etc/fstab.boundary-<id>.bak` before migrate first changes it.

If `resize-stop`, `stop` or `sync` fails, the original data hasn't moved, and migrate runs `start` and `verify` again before exiting. A failure in any other phase leaves the server as it is.

While a migration is running or failed, `boundary-cli deploy` and `boundary-cli update` refuse to run for that environment and provider, except with `--dry-run`.

On a server that other projects share through `attach_to`, migrate also takes the server-wide lock that `boundary-cli update` takes ([`SHARED_HOSTS.md`](./SHARED_HOSTS.md#what-boundary-cli-checks)), so their updates wait until it finishes. It takes the lock as the `stop` / `start` / `verify` SSH user before the first phase, and again after the resize reboot clears it. It releases the lock when the run ends, fails, or is interrupted with Ctrl-C. Before the first phase it stops if a `move_to_volume` path is inside or contains another registered project's workdir. Steps get `BOUNDARY_PROJECT_DIR_<NAME>` for every registered project. `--rollback` takes the lock too, and so does `--cleanup` when it deletes the kept originals on the server. migrate refuses to run in an attached workspace, since that project has no infrastructure of its own.

## Logs

Every run, including `--dry-run`, `--resume`, `--rollback` and `--cleanup`, writes to its own directory, `.boundary/logs/migrate/<date>-<time>-<environment>-<provider>-<mode>/`. migrate prints the path when it starts and again in any error. It writes each entry as it happens, so a crash or Ctrl-C keeps everything up to that point.

| File | Contents |
|------|----------|
| `events.jsonl` | One JSON object per line: tool versions, the classified plan, the start and end of each timed span with its duration and any error and stack, every provider API call made for snapshots (method, URL, status, time, response body), each SSH poll while waiting for a reboot, the CPU and memory count after a resize, and the volume's Terraform state before mounting. |
| `output.log` | Every line printed by Terraform, the server scripts and the `stop` / `start` / `verify` steps, with a timestamp and its source. Also the text of each server script before it runs, and the server's state (CPUs, memory, disks, `/dev/disk/by-id/`, mounts, fstab, failed units, recent kernel messages) before the first phase, after a resize, after the volume attaches, after any failed phase, and at the end. |
| `terraform-NN-<command>.log` | Terraform's debug log for each Terraform command (`TF_LOG=DEBUG`), which includes the provider's API requests and responses. If `TF_LOG` is already set, migrate leaves Terraform's logging as you configured it and writes no file. |
| `plan.json`, `plan-targeted-*.json` | The plans migrate read. |

Values of at least 8 characters, of variables whose names end in `key`, `token`, `secret`, `password`, `passwd`, `pass` or `credential` (in the environment, which includes the provider `.env` files, or in `.env.user_data`), are replaced with `[redacted]` in all of these. Terraform writes its own debug log, so it's scrubbed when each command exits. If migrate is killed while Terraform is running, that file may still hold the provider token. The directory is readable only by you.

Lines a server script prints as `@@boundary begin <name>` and `@@boundary end <name>` become timed spans; the scripts use them around each rsync, `du`, `mkfs.ext4` and the wait for the volume device. When the innermost span prints nothing for a minute, migrate prints a `still running` line with the elapsed time.

At the end of a run, whether it succeeded or failed, migrate prints the duration of each phase and its main steps, and how long the app was stopped (from the end of `stop` to the end of `start`). The same totals are stored with the migration in `.boundary/boundary.db`, one entry per run.

## Resuming

`--resume` skips the phases already recorded and reruns the one that failed. Each server-side phase checks what's already done, so rerunning one after a crash doesn't repeat finished work: a path that's already bind-mounted is left alone, and a snapshot that was started is waited on instead of taken again.

`infra.json` must be unchanged since the migration started. migrate stores a hash of the loaded config and refuses to resume if it differs.

## Rolling back

`--rollback` undoes what a failed or interrupted migration did on the server, and marks it rolled back so `deploy` runs again:

- **After `switch` started:** run `stop` if the app is running, unmount the bind mounts, remove their fstab lines and the Docker drop-in, move each `<path>.pre-migrate-<id>` back, then run `start` and `verify`.
- **After `stop` or `resize-stop` without a matching start:** run `start` and `verify`.

Rollback doesn't change cloud resources. A volume that was created stays attached and mounted; set `external_volume.enabled` back to `false` and run `deploy` to remove it. A resize that was applied stays applied. Set `compute` back and run `deploy` where the provider allows a smaller size, or restore the snapshot in the provider's console. Vultr plans can't be downgraded. Copies on the volume are left in place.

## Cleaning up

After a completed migration, check the app, then run `--cleanup`. It lists what it will delete and asks for the environment name:

- each `<path>.pre-migrate-<id>` on the server, only while `<path>` is still bind-mounted from the volume
- the snapshot

After a rollback, `--cleanup` deletes only the snapshot. It also deletes snapshots that earlier completed or rolled-back migrations of the same environment still hold, and treats a snapshot that's already gone as deleted. It doesn't need the server when there are no originals to delete, so it works after the server is destroyed. Providers bill for snapshot storage until it's deleted.

## Resizes through `deploy`

When the plan's only server changes are a resize, a new volume, or both, `boundary-cli deploy` asks whether to run them through migrate instead. Answering yes applies nothing and starts `boundary-cli migrate` for the same environment and provider, which plans again, prints its phases and asks for the environment name. Other changes in the plan, such as DNS records, are left for a `deploy` afterwards. deploy doesn't ask with `--force`, `--dry-run` or `--generate-only`, without a terminal, or when the plan has server changes migrate can't carry out.

Answering no applies the resize as before. deploy prints a warning first: the provider powers the server off and on, and on Vultr the change can't be reversed. `deploy` refuses Vultr downgrades, since the API rejects them.

`compute.grow_disk` controls whether a resize also grows the root disk on Hetzner (`keep_disk`) and DigitalOcean (`resize_disk`). It defaults to `false`, which keeps the disk size so the server can move back to a smaller type later. A grown disk can't shrink.

`deploy` refuses a plan that adds a volume while `move_to_volume` lists paths, or that replaces the server while `data_paths` lists paths, and points at `migrate`. `--allow-replace` overrides this.

`boundary-cli update` doesn't resize. It warns when `infra.json` asks for a different instance type than the server has, and points here.

## Related

- [`UPDATE_COMMAND.md`](./UPDATE_COMMAND.md): step types used by `stop`, `start` and `verify`
