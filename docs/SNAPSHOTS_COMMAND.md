# Snapshots

```bash
boundary-cli snapshots <provider> [--json]
boundary-cli snapshots <provider> --delete [name or id] [--confirm <name>] [--json]
```

`snapshots` lists the snapshots in a Vultr, Hetzner, DigitalOcean or Scaleway account, using the credentials from the workspace's `.env.<provider>` file or the shell. Each line shows the ID, name, creation date, size, and where the provider returns them the region, status and what the snapshot was taken of. A snapshot that a Boundary run took and still records (`migrate`, `archive`, `destroy <provider>`) also names that run.

What each provider lists:

- **Vultr:** every snapshot in the account.
- **Hetzner:** images of type `snapshot`. Backup images belong to their server and are not listed.
- **DigitalOcean:** droplet and volume snapshots.
- **Scaleway:** Block Storage snapshots in the zone the credentials name (`scaleway_zone`, or the region's first zone).

## Deleting a snapshot

```bash
boundary-cli snapshots vultr --delete
boundary-cli snapshots hetzner --delete 123456789 --confirm boundary-destroy-builder-2-2026-12-01
```

`--delete` with no value opens the list to pick from. With a value it takes the snapshot's ID, or its name when no other snapshot has that name. After the snapshot is printed, type its name (or its ID, when the name is empty or shared) to delete it. Without a terminal, pass the same text with `--confirm`.

The snapshot is deleted through the provider's API. No copy is kept, and nothing can be restored from it afterwards.

A snapshot that a failed, running or interrupted run still records is refused, because `--resume` or a rollback may need it. The refusal names the command that finishes that run. When a finished run kept the deleted snapshot, the snapshot is taken off that run's record, so its `--cleanup` doesn't try it again. A `destroy <provider>` run with no snapshots left is marked cleaned up. `migrate` and `archive` runs keep their status, because `migrate --cleanup` still deletes the kept originals and an archived environment stays archived. The snapshot is then marked deleted in the cost ledger when it is there; if the ledger can't be updated, the command warns and still exits 0, since the snapshot is gone and the run record says so.

With `--json`, `--delete` prompts for nothing, so it needs `--delete <name or id>` and `--confirm`, and prints one document on stdout, with `schemaVersion`, `command: "snapshots"`, `action: "delete"`, `project`, `provider` and:

| Field | Description |
|-------|-------------|
| `snapshot` | The snapshot, in the form the list prints, or null when the command was refused before it found one. |
| `deleted` | Whether the provider deleted it. |
| `keptBy` | The run that recorded the snapshot: `id`, `kind`, `environment`, `statusBefore`, `statusAfter` and `snapshotIdsLeft` (how many snapshots the run still records). Null when no run did. |
| `refusal` | Why the command refused (exit 3), or null. |
| `error` | Why the provider call failed (exit 1), or null. |
| `warnings[]` | For example a cost ledger that couldn't be updated after the delete. |

Sample: [snapshot-delete.json](./samples/archive-json/snapshot-delete.json). A list (`--json` without `--delete`) that is refused, for example for missing credentials, prints nothing on stdout and exits 3.

| Option | Description |
|--------|-------------|
| `--delete [name or id]` | Delete a snapshot, picked from the list or named here. |
| `--confirm <name>` | With `--delete`: the snapshot's name (or ID) instead of typing it at the prompt. Required without a terminal. |
| `--json` | Print the list as one JSON document on stdout: `schemaVersion`, `project`, `provider` and `snapshots`, each with `keptBy` (the run's `id`, `kind`, `environment` and `status`, or null) and `refusal` (why `--delete` would refuse it, or null). With `--delete`, print the result described above. Everything else goes to stderr. |

`snapshots` exits 3 when it refuses before deleting anything (no credentials, an unknown snapshot, a wrong `--confirm`, a snapshot a stopped run holds) and 1 when the provider call fails.
