# Destroy

```bash
boundary-cli destroy <environment> [provider] [--force] [--dry-run]
boundary-cli destroy <provider> [options]
```

With an environment, `destroy` runs `terraform destroy` for that environment's deployment in `.boundary/<environment>/<provider>/` (provider default `vultr`), removes the server's addresses from `known_hosts` and closes its rows in the cost ledger. `--force` skips the yes/no prompt and `--dry-run` shows what would be destroyed.

With a provider name and no environment, `destroy` deletes an instance Boundary didn't deploy, picked from that provider's account. The rest of this page covers that form.

## Deleting an instance Boundary didn't deploy

```bash
boundary-cli destroy vultr --dry-run
boundary-cli destroy vultr --instance tidepool-os-snapshot-builder-2 --confirm tidepool-os-snapshot-builder-2
boundary-cli destroy vultr --cleanup
```

Use this for servers with nothing to keep, which `boundary-cli archive <provider>` refuses with "No paths to archive". For a server with data, archive it first (see [ARCHIVE_COMMAND.md](./ARCHIVE_COMMAND.md#picking-an-instance)). It works on Vultr, Hetzner, DigitalOcean and Scaleway, with the credentials from the workspace's `.env.<provider>` file or the shell. Nothing connects to the instance: there is no SSH and no power-on, and a stopped instance is deleted as it is.

When the workspace also has an environment named like the provider (Terraform state for it, or an `infra.<name>.json`), `destroy` refuses and prints both forms: `boundary-cli destroy <name> <provider>` for the environment, `boundary-cli destroy <name> --pick` for the picker. `destroy <environment> <provider>` with two names is always the Terraform form.

| Option | Description |
|--------|-------------|
| `--instance <label or id>` | Pick this instance without the list. Needed without a terminal. A label two instances share refuses and lists their IDs. |
| `--pick` | Pick even when an environment has the provider's name. |
| `--skip-snapshot` | Don't snapshot the instance first. The plan then warns the delete can't be undone. |
| `--snapshot-timeout <minutes>` | How long to wait for the snapshot before the run stops, default 30. A live snapshot of a large disk can take longer. The snapshot carries on at the provider after a timeout, and `--resume` waits for the same one. |
| `--destroy-volumes` | Also delete the block volumes attached to the instance. |
| `--confirm <label>` | The instance label, instead of typing it at the prompt. Required without a terminal. With `--cleanup` and no `--instance`, the provider name. |
| `--dry-run` | Print the plan and change nothing. |
| `--json` | With `--dry-run`, the plan as JSON, or without `--instance` the instance list. Otherwise run events as JSON lines. |
| `--resume` | Continue a failed or interrupted delete. |
| `--cleanup` | Delete the snapshots finished deletes kept, and abandon a stopped delete that deleted nothing. |

`--force` refuses in this form: the label is always typed or given with `--confirm`.

**The list** shows each instance's label, ID, region, plan, state, first address and creation date. An instance named in this workspace's Terraform state can't be picked (delete it with `boundary-cli destroy <environment> <provider>`), nor can one in a state other than running or stopped (provisioning, migrating, locked). Only this workspace's state is checked, so an instance another workspace deployed is listed as pickable. An instance a host archive left archived can be picked, and the plan says which archive it is in. `--json --dry-run` without `--instance` prints the list in the form [ARCHIVE_JSON.md](./ARCHIVE_JSON.md#instance-list) describes.

**The plan** shows the instance and its addresses, the snapshot name, what is deleted and what keeps billing:

- **Snapshot:** `boundary-destroy-<label>-<date>`, with the label lower-cased and each run of characters other than letters, digits and `-` replaced by `-` (`instance-<first 8 characters of the ID>` when nothing is left); or `none (--skip-snapshot)`.
- **Deleted:** the Cloudflare A and AAAA records pointing at the instance's addresses, the instance, and with `--destroy-volumes` its block volumes.
- **Still billing:** volumes without `--destroy-volumes`, reserved IPs, the snapshot until `--cleanup`, and provider backups (after a delete Vultr keeps the two most recent, DigitalOcean keeps them until their retention ends, and Hetzner deletes them with the server).

Only Cloudflare is searched for DNS records, with `TF_VAR_cloudflare_api_token` or `CLOUDFLARE_API_TOKEN`. Without a token, or when the lookup fails (an HTTP 403 for a token without zone access, for example), the plan says which addresses weren't checked and goes on. An instance with no public address gets no lookup.

**The run.** After you type the label, `destroy` records the run in `.boundary/boundary.db` (kind `destroy`, under the label's environment name) and runs two phases. `snapshot` starts a provider snapshot of the instance and waits until the provider reports it available; a running instance is snapshotted as it is. When the snapshot fails, nothing is deleted. `destroy` deletes the DNS records, then the instance, then the volumes, and removes the addresses from `~/.ssh/known_hosts`. A volume still attached while the instance goes away is retried for a minute.

**Resume.** Each record, instance and volume is noted in the run record once deleted. `boundary-cli destroy <provider> --resume` continues the one failed, running or interrupted delete at that provider, skipping what is already gone; with more than one, add `--instance <label>`. Picking an instance whose delete stopped refuses and prints that command, so a second snapshot isn't taken. When the stopped delete hasn't deleted anything yet, it also prints the `--cleanup --instance <label>` command that abandons it.

**Cleanup.** The snapshot keeps billing until `boundary-cli destroy <provider> --cleanup`, which lists the snapshots every finished delete at that provider kept and deletes them after you type the provider name (with `--instance`, only that instance's, after its label). It also lists every failed, running or interrupted delete that hasn't deleted anything yet (one whose snapshot failed, for example): cleanup deletes its snapshot, if it took one, and marks it abandoned, so the instance is kept and can be picked again. A snapshot it couldn't delete stays recorded and is tried again next time. The snapshot is recorded in the cost ledger under the label's environment name when it is taken, and marked deleted when cleanup deletes it.

## Exit codes and JSON

0 when the delete completes or the dry run has no refusal, 1 when a phase failed (`--resume` continues it), 3 when it refused before changing anything, 130 on SIGINT and 143 on SIGTERM. With `--dry-run --json`, a refusal prints `{ "schemaVersion": 1, "command": "destroy", "project", "provider", "refusals": [...] }`. The plan and run events are documented in [ARCHIVE_JSON.md](./ARCHIVE_JSON.md#destroy-plan).

Each run writes a log directory under `.boundary/logs/migrate/`, named `<time>-<name>-destroy-<mode>`, where `<name>` is the `--instance` value lower-cased with other characters replaced by `-`, or the provider name without `--instance`. It holds the provider and Cloudflare API calls the run made.
