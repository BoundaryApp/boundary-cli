# Archive and restore as JSON

These are the outputs a program reads when it runs `archive`, `restore` and `archives` as a child process: a report of archive state across workspaces, archive and restore plans, and a run's progress as events. The commands themselves are described in [ARCHIVE_COMMAND.md](./ARCHIVE_COMMAND.md).

```bash
boundary-cli archives [--all] --json
boundary-cli archive <environment> <provider> --dry-run --json
boundary-cli restore <environment> <provider> --dry-run --json
boundary-cli archive <environment> <provider> --confirm <environment> --json
boundary-cli archive <environment> <provider> --resume --json
boundary-cli restore <environment> <provider> --confirm <environment> --json
boundary-cli restore <environment> <provider> --resume --json
boundary-cli archive <provider> --snapshot --dry-run --json
boundary-cli archive <provider> --snapshot <name or id> --dry-run --json
boundary-cli archive <provider> --snapshot <name or id> --confirm <name> --create-instance --whole-filesystem --json
```

With `--json`, stdout carries only JSON. Everything else goes to stderr, including log lines, the human-readable output and the output of the SSH, Terraform and local processes the command starts. `--json` isn't accepted with `archive --list`, `--delete`, `--forget` or `--cleanup`.

Every document and every event has `schemaVersion: 1`. Adding a field keeps it at 1; renaming or removing one bumps it. Each sample below is written by the tests, so it matches the code.

## `boundary-cli archives`

Lists, for each workspace, every environment that has archive or restore records or archives in its store. Without `--all` it reports the current workspace. With `--all` it reports every workspace in the user-level workspace list that `cost --all` reads, and creates no `.boundary/` directory or database anywhere: a workspace with no database is listed from its store alone.

The output is one JSON document. Sample: [archives.json](./samples/archive-json/archives.json).

| Field | Description |
| --- | --- |
| `workspaces[].workspace`, `project` | The workspace path and its project name. With an environment and provider, the key `archive` and `restore` take. |
| `workspaces[].store` | The store the workspace's `infra.json` names: `{ type: "local", root }`. |
| `environments[].environment`, `provider` | One entry per environment and provider. |
| `environments[].state` | The latest archive or restore run's status when it is `running`, `failed` or `interrupted`; otherwise `archived` when the latest completed run was an archive, else `active`. |
| `environments[].currentArchiveId` | The archive the environment is archived as. A failed or interrupted restore leaves it set. Null when not archived. |
| `environments[].archives[]` | Each archive in the store, newest first: `id`, `createdAt`, `provider`, `region`, `size` (the server plan), `bytes` and `files` summed over its paths before compression, `cliVersion`, `appCommit`. `appCommit` is always null for now. |
| `environments[].snapshotIds` | Snapshots that completed archives kept. Each is billed until `archive --cleanup` deletes it. |
| `environments[].lastRun` | The latest archive or restore run: `id`, `kind`, `status`, `completedPhases`, `startedAt`, `updatedAt`, `endedAt` (null while `running`), `logDir` and `error`. Runs made before this version have null `logDir` and `error`. |
| `environments[].store` | The store for this environment, which an environment override file can change. |
| `gaps[]` | Workspaces that couldn't be read: `kind` (`workspace_missing`, `workspace_unreadable` or `store_unreadable`), `workspace`, `project`, `message`, and for `workspace_missing` a `fix`. The other workspaces are still listed. |

The exit code is 0, including when there are gaps, and 1 when the workspace list itself can't be read.

A run killed with SIGKILL, or one whose machine stopped, keeps the status `running`, the same as a run in progress. `lastRun.updatedAt` is when it last saved progress; a running archive saves at least once per phase and once per copied path.

Two workspaces with the same project name and the same `store.path` list each other's archives, since an archive records its project but not its workspace.

## Plans

`--dry-run --json` prints the plan as one JSON document and changes nothing. A plan with refusals exits 3 and still prints everything it measured. A command refused before it could plan (the environment is already archived, another run is active, there is no server address) prints a document with only `refusals` filled in, and `project` is null when the project couldn't be read.

The archive plan connects to the server as root, measures each path with `du` and `find`, asks each running image's registry for it, and runs `terraform init`, so it takes seconds to a minute. The restore plan reads, decompresses and checks every stream in the archive, which takes minutes for a large archive; the restore itself checks them again. A run makes its own plan, so its sizes and archive id differ from the dry run's.

### Archive plan

Samples: [archive-plan.json](./samples/archive-json/archive-plan.json), [archive-plan-refused.json](./samples/archive-json/archive-plan-refused.json).

| Field | Description |
| --- | --- |
| `origin` | `environment`, or `host` for `archive --host`, which adds the fields in [Host archive plan](#host-archive-plan). |
| `archiveId` | The id this plan would use; null when refused. |
| `store` | `{ type: "local", root, freeBytes }`; null when refused before the store was checked. |
| `paths[]` | Each configured path: `source` (as configured), `serverPath`, `role` (`data` or `extra`), `kind` (`dir`, `file` or `missing`), `bytes`, `files`, `dockerVolume` (the volume name, or null). |
| `totalBytes` | The sum of `paths[].bytes`, before compression. |
| `snapshot` | Whether the server is snapshotted first (false with `--skip-snapshot`). |
| `destroy[]` | What the `destroy` phase removes: `address`, `type`, `name` and `remoteId` from Terraform state. |
| `keep[]` | Resources in state that stay and keep billing, in the same form. |
| `warnings[]` | For example an image its registry no longer serves, which a restore couldn't pull. |
| `refusals[]` | Why the archive can't run: a missing path, empty `data_paths` and `extra_paths`, too little room in the store, Docker blockers, stop steps without start steps, no server in state. |

### Host archive plan

`archive --host --dry-run --json` prints the archive plan with `origin: "host"`, refused plans included. `provider` is the matched instance's provider, or `none`. `destroy[]` and `keep[]` hold names in `address` and `name`, with `type: "api"` and `remoteId` null, since there is no Terraform state. It adds:

| Field | Description |
| --- | --- |
| `host` | The `--host` value. |
| `instance` | The matched instance: `provider`, `id`, `label`, `region`, `plan`, `createdAt`, `addresses[]`, `backups`; null when none matched. |
| `destroyRefusal` | Why `--destroy` can't run, or null. It doesn't refuse the archive. |
| `dnsRecords[]` | Cloudflare records pointing at the server: `zone`, `type`, `name`, `content`, `proxied`. |
| `stillBilling[]` | What keeps billing after the run, as text. |
| `proposal` | `proposed[]` and `seen[]`, each `source`, `role`, `bytes`, `reason`. |
| `nativeDatabases[]` | Databases running outside containers: `process`, `unit` (the systemd unit, or null), `version`, `dataDir`, `configPath`, `bytes` (under `dataDir`), `action` and `reason`. `action` is `stop` (the run stops the unit), `custom` (`--stop` and `--start` handle it) or `refused`, with the refusal in `reason`; otherwise `reason` is null. Empty when there are none or the plan was refused before the inventory. Sample: [host-plan-native-refused.json](./samples/archive-json/host-plan-native-refused.json). |
| `stoppedContainers[]` | Compose containers that exist but aren't running. |
| `localImages[]` | Images built or loaded on the server, which a restore can't pull. |
| `lifecycle` | The `lifecycle` block for the `infra.json` a restore targets; null when refused. |

### Instance list

`boundary-cli archive <provider> --dry-run --json` and `boundary-cli destroy <provider> --dry-run --json`, without `--instance`, print the provider account's instances instead of a plan, and changes nothing:

| Field | Description |
| --- | --- |
| `instances[]` | `id`, `label`, `region`, `plan`, `state` (`running`, `stopped` or `other`), `providerState` (the provider's own word), `addresses[]` (IPv4 first), `createdAt`, and `disabled`: why it can't be picked, or null. |

### Destroy plan

`boundary-cli destroy <provider> --dry-run --json --instance <label or id>` prints `schemaVersion: 1`, `command: "destroy"`, and:

| Field | Description |
| --- | --- |
| `project`, `provider` | The workspace's project and the provider. |
| `environment` | The name the run is recorded under: the label as `--name` defaults for archive, or `instance-<id>`. |
| `instance` | `provider`, `id`, `label`, `region`, `plan`, `createdAt`, `addresses[]`, `backups`, `volumes[]` (`id`, `name`, `bytes`), `reservedIps[]`. |
| `archivedAs` | The archive a host archive left this instance in, or null. |
| `snapshot` | The snapshot name, or null with `--skip-snapshot`. |
| `dnsRecords[]` | Cloudflare records pointing at the instance: `zone`, `type`, `name`, `content`, `proxied`. |
| `destroy[]` | What is deleted, as text. |
| `stillBilling[]` | What keeps billing after the run, as text. |
| `warnings[]` | For example DNS records that weren't checked. |
| `refusals[]` | Empty in a plan; a refusal prints only `schemaVersion`, `command`, `project`, `provider` and `refusals`. |

Its run events are the ones below with `command: "destroy"`, phases `snapshot` and `destroy`, and no `archiveId` in `run.start`.

### Manifest

Each archive's `manifest.json` is version 2. Version 1 manifests still read, as environment archives with the version 2 fields empty. Version 2 adds `origin` (`environment` or `host`), `instance` (`provider`, `id`, `label`, `region`, `plan`, or null), `host` (`address`, `user`, `arch` from `uname -m`), `owners` (`users` and `groups`, number to name, from the server's `passwd` and `group`), `composeProjects[]` (`name`, `workingDir`, `configFiles[]`, `commit`), `localImages[]` and, for a host archive whose server ran databases outside containers, `nativeDatabases[]` (`process`, `unit`, `version`, `dataDir`), absent otherwise. For a host archive `provider` is null when no instance matched, `configSha256` and `userDataSha256` are null, and the archive has no `infra.json` or `user_data.tftpl`.

### Restore plan

Sample: [restore-plan-refused.json](./samples/archive-json/restore-plan-refused.json).

| Field | Description |
| --- | --- |
| `archive` | The archive it would restore, in the form of `archives[]` above; null when there is none. |
| `paths[]` | `source`, `role`, `bytes`, `files` for each path in the archive. |
| `images[]` | Images the `wait` phase pulls. |
| `phases[]` | The phases a restore runs. |
| `streamCheck[]` | Each stream's check: `stream`, `ok`, `problems[]`. |
| `warnings[]` | `infra.json` or the rendered user_data changed since the archive was made. |
| `refusals[]` | Not archived, no such archive, `--from` without `--archive`, a target that already has a server, paths that differ from `data_paths` and `extra_paths`, images built on the archived server with the Docker defaults, a stream that doesn't check out. |

## Run events

With `--json`, `archive`, `archive --resume`, `restore`, `restore --resume`, `destroy <provider>` and `destroy <provider> --resume` print one JSON object per line. Every event has `schemaVersion`, `t` (ISO time), `type` and `command` (`archive`, `restore` or `destroy`). The same events go to `events.jsonl` in the run's log directory, with secret values replaced by `[redacted]` in both.

| `type` | Fields |
| --- | --- |
| `run.start` | `runId`, `mode` (`run` or `resume`), `logDir`, `phases`, `completedPhases` (phases a resumed run finished earlier), `archiveId`, and for restore `restoreId`. |
| `phase.start` | `phase`, `index` (from 0), `count`. |
| `phase.skip` | `phase`, `reason: "done earlier"`. |
| `phase.end` | `phase`, `ok`, `ms`, and `error` when not ok. |
| `progress` | `phase` (`copy` or `extract`), `path` (the configured source), `bytes`, `totalBytes`. For a copy, `bytes` is compressed bytes written so far and `totalBytes` is null, since only the uncompressed size is measured. For an extract, `bytes` is compressed bytes read and `totalBytes` is the stream's size. At most one every 2 seconds per path, and one when the path finishes. |
| `warning` | `message`. |
| `run.end` | `status` (`completed`, `failed`, `interrupted` or `refused`), `phase` (where it stopped, or null), `message`, `resumable`, `appRestarted`, `exitCode`, `logDir`. A snapshot run adds the fields in [Snapshot archive](#snapshot-archive). |

Phases are, for archive, `snapshot`, `stop`, `copy`, `verify-archive`, `destroy`, `record`, and for restore, `deploy`, `wait`, `stop`, `extract`, `start`, `record`.

A run refused before its first phase prints only `run.end`, with `status: "refused"`. When it stopped before its log directory was created (conflicting options, for example), `logDir` is null.

`resumable` is true when a running, failed or interrupted run of this command is recorded for the environment when the command exits, so `--resume` has something to continue. A refused `--resume` reports true, since the run it found is still there.

`appRestarted` is true when `stop`, `copy` or `verify-archive` failed and archive started the app again. The server is unchanged then, and `--resume` stops the app and copies every path again.

Samples: [run-completed.jsonl](./samples/archive-json/run-completed.jsonl), [run-failed.jsonl](./samples/archive-json/run-failed.jsonl), [run-interrupted.jsonl](./samples/archive-json/run-interrupted.jsonl).

## Snapshot archive

`boundary-cli archive <provider> --snapshot` boots a provider snapshot on a temporary server, archives it as `--host` does, deletes the temporary server, firewall and SSH key, and can delete the snapshot. The command is described in [ARCHIVE_COMMAND.md](./ARCHIVE_COMMAND.md#archiving-a-snapshot). With `--json` nothing prompts, so a run needs `--snapshot <name or id>`, `--confirm <snapshot name>`, `--create-instance` and one of `--whole-filesystem`, `--path` or `--accept-proposed`, and `--delete-snapshot` to delete the snapshot.

Two kinds of leftovers appear below. `earlierRunLeftovers` are resources a snapshot run killed without cleanup left on the account, found by their `boundary-snapshot-` name. `leftovers` are what this run created and couldn't delete. Both list `kind` (`server`, `firewall` or `sshKey`), `id`, `name` and `billing`, which is true for a server only. Nothing deletes earlier runs' leftovers without a terminal: a snapshot run on a terminal offers to, or the provider's own tool does it.

### Snapshot list

`--snapshot --dry-run --json` without a value prints the account's snapshots and creates nothing. Sample: [snapshot-list.json](./samples/archive-json/snapshot-list.json).

| Field | Description |
| --- | --- |
| `provider` | The provider. |
| `snapshots[]` | Sorted by monthly cost, highest first, unknown last: `id`, `name`, `regions[]` (empty when it boots anywhere), `bytes`, `minDiskGb`, `monthlyCost` (null when the cost catalog has no snapshot rate), `createdAt`, and `disabled`: why it can't be picked (kept by an archive or migration, already archived, or the provider's state), or null. |
| `earlierRunLeftovers[]` | As above. |
| `refusals[]` | Empty in a list. A refusal, such as missing credentials, prints the same document with `snapshots` empty and exits 3. |

### Snapshot archive plan

`--snapshot <name or id> --dry-run --json` prints the [host archive plan](#host-archive-plan), with `origin: "host"`, and adds the fields below. To measure the paths, the dry run creates the temporary server, waits for SSH and for the firewall, plans, and deletes the server again. That takes minutes and costs a few cents. A refusal, failure or interrupt before the host archive prints its plan gives the plan document with only `refusals` filled in (the message), plus `sourceSnapshot` and `temporaryServer` when known. The exit code still tells a refusal (3) from a failure (1). Sample: [snapshot-archive-plan.json](./samples/archive-json/snapshot-archive-plan.json).

| Field | Description |
| --- | --- |
| `sourceSnapshot` | `provider`, `id`, `name`. |
| `temporaryServer` | `provider`, `id`, `name` (`boundary-snapshot-<run id>`), `plan` (the provider's plan slug), `region`, `hourly` (the price an hour, or null). |
| `earlierRunLeftovers[]` | As above. |

A leftover from the dry run's own cleanup is named on stderr and exits 1; the plan document is already printed.

### Snapshot run events

A run prints the [run events](#run-events) of the host archive, with these differences:

- The phases are `stop`, `copy`, `verify-archive`, `destroy` and `record`. There is no `snapshot` phase.
- `run.start` adds `temporaryServer`.
- The `run.end` on stdout comes after the temporary resources are deleted and the snapshot delete is offered, and its `exitCode` is the process's. It is printed on every exit, including refusals before anything is created, failures before the archive starts, and SIGINT or SIGTERM at any point. `resumable` is always false: a snapshot run can't be resumed, and a rerun starts from scratch.
- `events.jsonl` in the run's log folder ends with the host archive's own `run.end`, written when `record` finished and before cleanup. It can say `completed` when the process exited 1. Read stdout.

`run.end` adds:

| Field | Description |
| --- | --- |
| `temporaryServer` | As in the plan. `id` is null when the create call failed; the whole field is null when the run stopped before creating anything. |
| `sourceSnapshot` | `provider`, `id`, `name`, `archiveId` (set only when the archive completed), `deleted`, and `error` (why the delete failed, or null). Null when no snapshot was chosen. |
| `leftovers[]` | What this run couldn't delete. |

`logDir` is null when the run stopped before the host archive started.

To read the outcome: the archive is in the store when `sourceSnapshot.archiveId` is set, whatever `status` says. The snapshot is gone when `sourceSnapshot.deleted` is true. A failed delete after a completed archive has `status: "failed"`, `archiveId` set and `error` set, and keeps the snapshot. Something still bills when a `leftovers` entry has `billing: true`; a leftover server also keeps the snapshot from being deleted.

Samples: [snapshot-run-kept.jsonl](./samples/archive-json/snapshot-run-kept.jsonl), [snapshot-run-deleted.jsonl](./samples/archive-json/snapshot-run-deleted.jsonl), [snapshot-run-delete-failed.jsonl](./samples/archive-json/snapshot-run-delete-failed.jsonl), [snapshot-run-leftover.jsonl](./samples/archive-json/snapshot-run-leftover.jsonl) (a firewall).

Deleting a snapshot outside a run, with `boundary-cli snapshots <provider> --delete --json`, is described in [SNAPSHOTS_COMMAND.md](./SNAPSHOTS_COMMAND.md).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Completed, or a dry run with no refusal. |
| `1` | Failed after this invocation started a phase, so something may have changed. `run.end` names the phase. |
| `3` | Refused. This invocation changed nothing; a refused `--resume` leaves the earlier run's changes as they were. An SSH, network or Terraform error while planning, before any phase starts, also exits 3, so a refusal can be worth retrying. |
| `130` | Interrupted by SIGINT. |
| `143` | Interrupted by SIGTERM. |

## Stopping a run

Send SIGINT or SIGTERM to the CLI's process. It then:

1. Sends SIGINT to the SSH and Terraform processes it started and waits up to 60 seconds for them to exit, then kills any still running. When stdin is a terminal and the signal is SIGINT, it only waits: a Ctrl-C in the terminal already reached them, and a second SIGINT makes Terraform abandon an apply. No further phase starts.
2. During archive's `stop`, `copy` or `verify-archive`, starts the app again.
3. Marks the run `interrupted`. If that can't be saved, the run stays recorded as running, which `--resume` also continues, and `run.end`'s `message` says so.
4. Releases the server lock.
5. Prints `run.end` with `status: "interrupted"`, and `appRestarted` true when step 2 started the app. With `--dry-run --json`, it prints the plan document instead, with the interruption as its refusal, unless the plan was already printed.
6. Exits 130 for SIGINT or 143 for SIGTERM.

A second signal while this runs exits at once, without releasing the lock.

During archive's `stop`, `copy` or `verify-archive` the server is unchanged and the app runs again afterwards, so the streams already copied are stale: `--resume` stops the app and copies everything again. During `snapshot` or `destroy` the app is left as it was, and `--resume` continues from that phase. During a restore, `--resume` continues from the interrupted phase. An interrupted run blocks `deploy`, `update` and `migrate` for the environment until it is resumed.
