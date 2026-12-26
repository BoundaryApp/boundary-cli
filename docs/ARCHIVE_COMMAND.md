# Archive and restore

`boundary-cli archive` copies an environment's data off its server into an archive store, then destroys the server and the resources that belong to it: volumes, firewalls, reserved IPs, SSH keys and DNS records. `boundary-cli restore` deploys the environment again from `infra.json` and puts the data back. Anything else in Terraform state, such as object storage or a managed database, is kept and keeps billing. The snapshot is billed until you delete it.

Hetzner, DigitalOcean and Vultr bill a stopped server at the full rate, which is the case this covers. Archive and restore work on Vultr, Hetzner, DigitalOcean and Scaleway, and restore puts any archive into an environment on any of them. To archive a server Boundary didn't deploy, see [Servers Boundary didn't deploy](#servers-boundary-didnt-deploy), or [pick it from the provider account](#picking-an-instance).

## Usage

```bash
boundary-cli archive <environment> [provider]
boundary-cli archive production hetzner --dry-run
boundary-cli archive production hetzner
boundary-cli archive production hetzner --resume
boundary-cli archive production hetzner --cleanup
boundary-cli archive production hetzner --list
boundary-cli archive production hetzner --delete <archive id>

boundary-cli restore <environment> [provider]
boundary-cli restore production hetzner --dry-run
boundary-cli restore production hetzner --archive <archive id>
boundary-cli restore production hetzner --resume
```

| `archive` option | Description |
|------------------|-------------|
| `--dry-run` | Measure the paths on the server and print the plan. Changes nothing. |
| `--resume` | Continue a failed or interrupted archive. |
| `--cleanup` | Delete the provider snapshots that finished archives kept. |
| `--list` | List the archives in the store for this project and environment. |
| `--delete <archive id>` | Delete an archive from the store, after confirmation. Deleting the archive the environment is archived as also needs `--forget`. |
| `--forget` | Mark the environment no longer archived, so `deploy` can create it from scratch. Use it alone when the store is lost. |
| `--skip-snapshot` | Don't snapshot the server first. |
| `--snapshot-timeout <minutes>` | How long to wait for the snapshot before the run stops, default 30. A live snapshot of a large disk can take longer. The snapshot carries on at the provider after a timeout, and `--resume` waits for the same one. |
| `--json` | Print run events as JSON lines on stdout, or with `--dry-run` the plan as one JSON document. See [ARCHIVE_JSON.md](./ARCHIVE_JSON.md). |
| `--confirm <environment>` | Confirm by naming the environment instead of at a prompt. Required without a terminal. |
| `--break-lock` | Remove a leftover server-wide update lock, then take it. |
| `-u, --user <name>`, `-i, --identity <path>` | As for `migrate`. |

| `restore` option | Description |
|------------------|-------------|
| `--archive <id>` | Restore this archive instead of the one the environment was archived as. |
| `--from <project>/<environment>` | Restore an archive made under another project or environment, from the same store. Needs `--archive`. The environment restored into must have no server. |
| `--dry-run` | Check the archive against the config, check every stream, and print the plan. Changes nothing. |
| `--json` | As for `archive`. |
| `--resume` | Continue a failed or interrupted restore. |
| `--confirm`, `--break-lock`, `-u`, `-i` | As for `archive`. |

Provider defaults to `vultr`, as for `deploy`. Both commands need SSH as `root`, since they read and write every data path.

## Config

Archive keeps the paths in [`lifecycle.migrate.data_paths`](./MIGRATE_COMMAND.md#config-infrastructurelifecyclemigrate), including `docker-volume:<name>` entries, and stops and starts the app with `lifecycle.migrate` `stop` / `start` / `verify` steps, or the [Docker defaults](./MIGRATE_COMMAND.md#docker-defaults) when those are absent. `lifecycle.archive` adds what is specific to archiving:

```json
{
  "infrastructure": {
    "lifecycle": {
      "migrate": {
        "data_paths": ["/home/app/app/uploads", "docker-volume:pgdata"]
      },
      "archive": {
        "store": { "type": "local", "path": "~/boundary-archives" },
        "extra_paths": ["/etc/letsencrypt", "/home/app/app/.env"]
      }
    }
  }
}
```

| Field | Description |
|-------|-------------|
| `store` | Where archives go. Only `local` exists so far. `path` defaults to `.boundary/archives` in the project directory; a relative path is relative to the project directory, and `~/` is your home directory. |
| `extra_paths` | Files and directories that aren't application data but are needed to run the app again, such as certificates or a generated `.env`. They are restored after the data. |

Archive refuses to run when `data_paths` and `extra_paths` are both empty.

The default store is inside the project directory, so deleting the project deletes its archives, and the archive is only as safe as that disk. Point `store.path` at a directory that is backed up.

Anything on the server outside these paths is gone after an archive: hand edits, cron jobs, packages installed by hand. Restore builds the server from the current `infra.json` and user_data, which may install newer package or image versions than the archived server had. To check that an archive restores into a working app, restore it into another environment before you delete the snapshot.

## Archive

| Phase | What happens |
|-------|--------------|
| (plan) | Resolve Docker volume references, measure each path with `du` and `find`, check the store has room, check the Docker defaults if used, and list what will be destroyed and what stays. A missing path stops the run here, before anything changes. For each image a running container uses, record its digest and ask its registry for it with `docker manifest inspect`; an image the registry no longer serves gets a warning, since a restore can't pull it. |
| `snapshot` | Snapshot the server through the provider API and wait until it's available, for up to `--snapshot-timeout` minutes (30 by default). The provider snapshots the whole disk, not the archived paths, so a large disk can take longer; `--resume` then waits for the same snapshot. Skipped with `--skip-snapshot`. |
| `stop` | Take the server lock and run `stop`, or the default Docker stop. |
| `copy` | For each path: measure it again, then stream `tar --numeric-owner --xattrs --acls` through `zstd` (or `gzip` when the server has no `zstd`) over SSH into the store. Nothing is written to the server's disk. A stream is kept only if both the server's tar and the local write succeeded. |
| `verify-archive` | Re-read every stream from the store, check its sha256, decompress it, list it with `tar`, and compare the entry count with the count taken after `stop`. |
| `destroy` | Write `manifest.json`, `infra.json`, `user_data.tftpl` and `SHA256SUMS` to the archive. Remove the server's IP from the Mailgun allowlist if configured. Plan a `terraform destroy` targeted at the server's own resource types (server, volumes and attachments, firewalls, reserved IPs, SSH keys, DNS records), refuse it if it would delete anything else, and apply it. On DigitalOcean and Hetzner, when a volume's attachment isn't in state (DigitalOcean's can't be imported), the server is destroyed in an apply of its own first, since the provider would otherwise refuse to delete a volume that's still attached. Remove the IP from `known_hosts`. |
| `record` | Mark the environment archived. |

If `stop`, `copy` or `verify-archive` fails, the server is untouched, so archive starts the app again before exiting. Since the app writes to its paths again, every stream copied so far is stale: `--resume` stops the app and copies all of them again.

Ctrl-C, SIGINT or SIGTERM stops the run: archive waits up to 60 seconds for its SSH and Terraform processes to exit, marks the run `interrupted`, releases the server lock and exits 130 (SIGTERM: 143). Interrupted during `stop`, `copy` or `verify-archive`, the server is untouched, so archive starts the app again first, and `--resume` stops it and copies everything again. Interrupted during `snapshot` or `destroy`, the app is left as it was, and `--resume` continues from that phase. See [Stopping a run](./ARCHIVE_JSON.md#stopping-a-run).

DNS records are destroyed with the server rather than left pointing at a released IP, which the provider may give to another customer.

The archive directory is `<store>/<project>/<environment>/<archive id>/`, with one stream per path under `data/`. The snapshot is kept, and billed, until `archive --cleanup`.

While an environment is archived, `deploy`, `update` and `migrate` refuse to run for it and print the `restore` command.

## Restore

| Phase | What happens |
|-------|--------------|
| (plan) | Read the archive's manifest and check every stream as `verify-archive` does. Refuse when its paths and the configured `data_paths` / `extra_paths` differ, or when it holds images built on the archived server and the Docker defaults would start the app. Warn when `infra.json` or the rendered user_data changed since the archive was made, and name the commit of an archived Compose directory that is a git checkout. |
| `deploy` | Deploy as `boundary-cli deploy` does, which creates the server and its DNS records. |
| `wait` | Wait for SSH as root, then for `cloud-init status --wait`. A cloud-init error stops the restore. Then, for an archive with a recorded architecture or owners, warn when the new server's `uname -m` differs or when a uid or gid in the streams has no user or group on it. Then `docker pull` each image whose digest the manifest records, except images built on the archived server. An image that can't be pulled stops the restore, unless the server already has an image under that name, which gets a warning. A tag that now points at a different image than the recorded digest gets a warning. |
| `stop` | Run `stop`, or the default Docker stop on the containers user_data started. With the Docker defaults, no running containers stops the restore. |
| `extract` | For each data path, then each extra path: move whatever is at the path to `<path>.pre-restore-<id>`, and extract the stream there. A Docker volume is created with its archived labels if it doesn't exist, and its contents are replaced the same way. |
| `start` | Run `start` and `verify`, or the default Docker start and verify. |
| `record` | Mark the environment active again. |

When an image can't be pulled any more, make it available under the same name and run `restore --resume`: push it to a registry the server can reach, or pull a copy from another registry on the server and `docker tag` it with the name the compose file uses. Restore pulls by tag, not by the recorded digest, so a moving tag such as `latest` can start a newer image than the archive ran.

Restore hasn't been tested on an environment whose data `migrate` moved onto a volume. Those paths are bind mounts from `/etc/fstab`, which a new server only has if its user_data sets them up.

The domain points at the new server from the `deploy` phase on, so for a few minutes it can serve the freshly installed app without its data. The archive stays in the store after a restore.

Each restore run, and each `--resume`, writes its own row to `.boundary/boundary.db` with command `restore` and the commit it ships ([deploy records](./UPDATE_COMMAND.md#deploy-records)); its `deploy` phase writes no separate `deploy` row. The commit is the head of the `github-clone` module's `branch` from `git ls-remote`, read before the `deploy` phase runs and kept in the restore record, so a `--resume` past `deploy` records the same commit instead of reading the branch again. The server clones the branch when it boots, so a push between that read and the boot makes the recorded commit wrong. A run interrupted with Ctrl-C is recorded as `interrupted`.

`boundary-cli deploy` records the same way, but only when its Terraform plan creates or replaces the server. A deploy that changes the existing server in place (DNS, firewall, a resize) ships no code, so it keeps no record: the server still runs what it cloned at its first boot. A Ctrl-C'd deploy stays `running`.

## Servers Boundary didn't deploy

```bash
boundary-cli archive <environment> --host root@<address> [provider] [options]
boundary-cli archive api --host root@203.0.113.48 --dry-run
boundary-cli archive api --host root@203.0.113.48 --accept-proposed --destroy --confirm api.tidepool.example
```

`--host` archives a server reachable as root over SSH, with no `infra.json`, Terraform state or provider config. To choose the server from a list of the account's instances instead of naming its address, see [Picking an instance](#picking-an-instance). Run it from a workspace folder, which names the project. When the workspace has Terraform state for the environment, `--host` refuses and names the plain `archive` command instead.

The plan inventories the server read-only over SSH: Docker Compose projects (from container labels, stopped containers included), each container's mounts, images and whether each has a registry digest, databases and web servers running outside containers, home directories and `/var/www`, `/srv` and `/opt/*` over 1 MB, the uid and gid names from `/etc/passwd` and `/etc/group`, and the instance ID from the provider's metadata service. It reports names and sizes, never file contents. From that it proposes:

- every named volume a Compose container mounts, as `docker-volume:<full volume name>` data entries;
- every bind-mount source outside a Compose directory, as a data entry;
- every Compose working directory, as an extra entry, which carries its compose and env files;
- for each database running outside a container (`postgres`, `mysqld`, `mariadbd`, `redis-server`, `mongod`), its data folder as a data entry and its config as an extra entry when that is outside the data folder: the folder of postgres's `config_file`, `/etc/mysql`, `/etc/redis`, or MongoDB's `--config` file.

Anonymous volumes, other volumes and the large directories are listed as seen and not proposed. With a terminal the proposal is a checklist; without one, pass `--accept-proposed` or name the entries with `--path`.

**Databases outside containers.** A database's files can't be copied while it runs, so the `stop` phase stops each one through its systemd unit, after the Docker defaults; a start after a failure starts the units before the containers. The unit comes from the process's cgroup and is used only when it is a system service (`/system.slice/…`). The data folder comes from the command line (`-D`, `--datadir`, `--dbpath`, MongoDB's `dbPath`), else, for postgres, MySQL, MariaDB and redis, from the process's working directory, else from the Debian package default. Each instance is reported separately, so two postgres clusters give two entries and two units. A unit that is inactive when `stop` runs isn't stopped or started. As with containers, units stay stopped after a successful run.

On a terminal the run asks before it stops any unit, naming them; without one, pass `--stop-services`, or the plan refuses and names the units. A snapshot run stops them without asking, since its temporary server is deleted afterwards. A database with no system unit (started by hand, in a login session, as a user service, or without systemd) refuses the archive. `--stop` and `--start` replace all of this: the run stops and starts nothing else, and refuses nothing for these databases. postgres tablespaces outside the data folder aren't proposed; add them with `--path`.

| `--host` option | Description |
|-----------------|-------------|
| `--host <user@address>` | The server. The user must be root. |
| `[provider]` | Match the server only against this provider's instances. |
| `--path <entry>` | Keep this path or `docker-volume:<name>`. Repeatable. Replaces the proposal. |
| `--extra-path <entry>` | As `--path`, for files needed to run the app rather than data. |
| `--accept-proposed` | Keep the proposed entries without a prompt. |
| `--stop <cmd>`, `--start <cmd>` | Shell commands run as root in `/root` instead of the Docker defaults and the database units. Both or neither. |
| `--stop-services` | Stop databases that run as systemd services for the copy, without asking. |
| `--destroy` | After the archive checks out, delete the Cloudflare records pointing at the server, then the instance, through the provider's API. |
| `--destroy-volumes` | With `--destroy`, also delete the block volumes attached to the instance. |
| `--store <path>` | The store directory, when the workspace sets no `lifecycle.archive.store`. |
| `--confirm <label>` | With `--destroy`, the instance's label; otherwise the environment name. |

`--dry-run`, `--resume`, `--json`, `--skip-snapshot`, `--snapshot-timeout`, `--break-lock`, `--list`, `--delete`, `--forget` and `--cleanup` work as they do without `--host`.

**Matching the instance.** For each of Vultr, Hetzner, DigitalOcean and Scaleway whose credentials are in the workspace's `.env.<provider>` files or the shell, the plan lists instances and keeps those with the server's public address. `--destroy` needs exactly one match, every provider searched without an error, the instance ID from the server's own metadata service equal to the API's, and no Terraform state in the workspace that names the instance. Otherwise the plan says why `--destroy` can't run, and the archive without it can still run, with the provider recorded as unknown (`none`). Scaleway's metadata ID is read from the `ID=` line of `http://169.254.42.42/conf`, which Scaleway's docs don't show; without it `--destroy` refuses on Scaleway.

**Phases.** `snapshot` (only with `--destroy`, unless `--skip-snapshot`), `stop`, `copy`, `verify-archive`, `destroy`, `record`. The Docker defaults stop the containers running when the plan was made and start only those after a failure; with nothing running they stop and start nothing. `destroy` writes the manifest and `SHA256SUMS`, then, with `--destroy`, deletes the DNS records, the instance and (with `--destroy-volumes`) its volumes, and removes the address from `known_hosts`. Without `--destroy` the server keeps running and billing, and the containers and database units the run stopped stay stopped. Ctrl-C during `stop`, `copy` or `verify-archive` starts them again, as a failure does. A record, instance or volume that is already gone counts as deleted, so `--resume` after a partial delete finishes it. A record that no longer has the address the plan found is left alone.

**What keeps billing** is listed in the plan: attached volumes without `--destroy-volumes`, reserved and floating IPs, the snapshot until `--cleanup`, and provider backups. Vultr keeps the two most recent backups of a deleted instance, DigitalOcean keeps backups until their retention ends, and Hetzner deletes them with the server. Only Cloudflare is checked for DNS records, and only for the matched instance's addresses (or, with no match, what `--host` resolves to), and only when `TF_VAR_cloudflare_api_token` is set; a CNAME is left alone.

**Records.** A host archive marks the environment archived, so `deploy` and `update` refuse it on any provider until it is restored or `--forget` is used. Restore it into a Boundary environment on any provider: paste the `lifecycle` block the plan and `--list` print into that environment's `infra.json`, then run `boundary-cli restore <environment> <provider>`. Images built on the archived server can't be pulled, so restore refuses them with the Docker defaults; set `lifecycle.migrate` stop and start steps whose start builds them, for example `docker compose -f production.yml up -d --build` in the restored project directory. Files come back with their archived uid and gid; restore warns for each one the new server has no user or group for, and creating them is left to the target's user_data.

## Picking an instance

```bash
boundary-cli archive <provider> [options]
boundary-cli archive vultr --dry-run
boundary-cli archive digitalocean --instance filter-rss-s-1vcpu-1gb-sfo1-01 --accept-proposed --destroy --confirm filter-rss-s-1vcpu-1gb-sfo1-01
```

With a provider name and no environment, `archive` lists every instance on that provider's account and archives the one you pick, as `--host` does. A stopped instance is powered on first. For an instance with nothing to keep, which `archive` refuses with "No paths to archive", use `boundary-cli destroy <provider>` ([DESTROY_COMMAND.md](./DESTROY_COMMAND.md)). The provider's credentials come from the workspace's `.env.<provider>` file or the shell, as for `--host`. Picking works on Vultr, Hetzner, DigitalOcean and Scaleway.

When the workspace also has an environment named like the provider (Terraform state for it, or an `infra.<name>.json`), `archive` refuses and prints both forms: `boundary-cli archive <name> <provider>` for the environment, `boundary-cli archive <name> --pick` for the picker.

| Option | Description |
|--------|-------------|
| `--instance <label or id>` | Pick this instance without the list. Needed without a terminal. A label two instances share refuses and lists their IDs. |
| `--name <environment>` | The environment name the archive is recorded under. Defaults to the label, lower-cased, with each run of characters other than letters, digits and `-` replaced by `-`. |
| `--power-on` | Power on a stopped instance without asking. Needed without a terminal when the instance is stopped. |
| `--pick` | Pick even when an environment has the provider's name. |

Every `--host` option except `--host` itself works here. `--resume`, `--list`, `--cleanup`, `--delete` and `--forget` refuse in pick mode: use the `--host` command the run printed, `boundary-cli archive <name> --host root@<address> --resume`.

**The list** shows each instance's label, ID, region, plan, state, first address and creation date. Some can't be picked, and the list says why: an instance named in this workspace's Terraform state (archive that environment with `boundary-cli archive <environment> <provider>`), one already archived from a host in this project, one in a state other than running or stopped (provisioning, migrating, locked), and a running one with no public address. A stopped instance with no address can be picked, since a Scaleway instance with a dynamic IP gets one when it's powered on. `--json --dry-run` without `--instance` prints the list as `{ "instances": [...] }`, each with `id`, `label`, `region`, `plan`, `state` (`running`, `stopped` or `other`), `providerState`, `addresses`, `createdAt` and `disabled` (the reason, or null).

**Powering on.** Before powering on a stopped instance, `archive` says that whatever it runs at boot will start (containers with restart policies, cron, mail) and that DNS pointing at it will reach it again, and asks, unless `--power-on` is given. On Scaleway a stopped instance doesn't bill for compute, so powering it on starts billing, and a dynamic IP may change. After power-on, `archive` reads the instance's address again and waits up to 5 minutes for SSH as root. When the address isn't in your `known_hosts` (an old server you haven't connected to from this machine, or a Scaleway address that changed), `archive` fetches the server's host keys with `ssh-keyscan`, prints their fingerprints and asks whether to trust them; yes adds them to `~/.ssh/known_hosts`. Without a terminal it adds them without asking, as `StrictHostKeyChecking=accept-new` would. A host already in `known_hosts` whose key has changed, or a key of yours the server refuses, stops the wait at once with a message to check the host key or pass `--identity`. When SSH fails, or a provider call fails after power-on, it powers the instance off again and exits 1. A dry run of a stopped instance powers it on only after you say yes or with `--power-on`, and powers it off again after the plan. Without a terminal and without `--power-on`, it prints what the provider API knows on stderr and exits 3; answering no at the prompt also exits 3 and leaves the instance off.

**At the end of the run:**

| Case | What happens to the instance |
|------|------------------------------|
| `--destroy`, archive checked | Deleted, as with `--host`. |
| No `--destroy`, `archive` powered it on | Powered off in the `destroy` phase. Vultr, Hetzner and DigitalOcean keep billing for a stopped instance. |
| No `--destroy`, it was running | Left running, as with `--host`. |
| Refused before changing anything, `archive` powered it on | Powered off again. |
| Failed or interrupted in `stop`, `copy` or `verify-archive` | The app is started again and the instance stays on, so `--resume` can continue. `--resume` powers it off at the end. |
| Failed or interrupted in `snapshot` or `destroy` | The instance stays on, and `--resume` continues from that phase and powers it off at the end. |

Vultr has no graceful shutdown in its API, so a Vultr instance is halted. Hetzner and DigitalOcean get a graceful shutdown, then a hard power-off after 2 minutes; Scaleway gets its `poweroff` action.

**RESTORE.md.** Every host archive, picked or not, has a `RESTORE.md` beside `manifest.json`: where the archive came from, and for each stream the commands that put it back by hand on a server (for a Docker volume, `docker volume create` with its labels, then `tar` into its mount point), the images built on the server that would have to be built again, the databases that ran outside containers with their versions, and the `boundary-cli restore --from` command. It holds paths, names, sizes and commands, never file contents.

## Archiving a snapshot

```bash
boundary-cli archive <provider> --snapshot [<name or id>] [options]
boundary-cli archive digitalocean --snapshot
boundary-cli archive digitalocean --snapshot --dry-run
boundary-cli archive digitalocean --snapshot old-app-ubuntu-1569880759596 --whole-filesystem --create-instance --delete-snapshot --confirm old-app-ubuntu-1569880759596
```

Provider accounts collect snapshots of servers that no longer exist, and each one bills every month for its size. `archive <provider> --snapshot` lists the account's snapshots with what each costs, boots the one you pick on a temporary server, archives it into the store as `--host` does, deletes the temporary server, and offers to delete the snapshot. It works on DigitalOcean, Hetzner and Vultr. `boundary-cli archive scaleway --snapshot` refuses with "Archiving a snapshot works on DigitalOcean, Hetzner and Vultr so far."

Pick-mode rules apply: a lone provider name means pick mode, and `--pick` settles a clash with an environment name. Credentials come from the workspace's `.env.<provider>` file or the shell.

| Option | Description |
|--------|-------------|
| `--snapshot [<name or id>]` | Archive a snapshot instead of an instance. Without a value, list them. A value is needed without a terminal. A name two snapshots share refuses and lists their IDs. |
| `--whole-filesystem` | Archive the root filesystem instead of the proposed paths. Refuses with `--path` or `--extra-path`. |
| `--create-instance` | Create the temporary server without a prompt. Needed without a terminal. |
| `--delete-snapshot` | Delete the snapshot after the archive verifies, without a prompt. Needed without a terminal to delete it. |
| `--allow-outbound` | Boot on a provider whose firewall can't block outbound traffic (Vultr). |

`--name` defaults to the snapshot name, normalized as instance labels are, and `--confirm` takes the snapshot name; on a terminal, the run asks you to type it before it archives and deletes the temporary server. The other pick-mode options that `--host` accepts work here too (`--path`, `--extra-path`, `--accept-proposed`, `--stop`, `--start`, `--stop-services`, `--store`, `--json`, `--dry-run`, `--break-lock`, `-i`). `--destroy`, `--destroy-volumes`, `--skip-snapshot`, `--instance`, `--power-on`, `--resume`, `--list`, `--cleanup`, `--delete` and `--forget` refuse with `--snapshot`: the temporary server is always deleted, and the source is already a snapshot.

`--json` counts as no terminal: with it, nothing prompts. Without a terminal, a real run needs `--snapshot <name or id>`, `--confirm <snapshot name>`, `--create-instance`, and one of `--whole-filesystem`, `--path` or `--accept-proposed`. These refuse before anything is created.

**The list** has one row per snapshot: name, ID, region, size, monthly cost and creation date, sorted by monthly cost, highest first. The monthly cost is the size times the per-GB rate in the cost catalog, and reads `unknown` where the catalog has no snapshot rate. With a terminal, a line above the list gives the total. A row can't be picked when a Boundary archive or migration in this workspace kept the snapshot (use `boundary-cli archive <environment> --cleanup`), when this project already archived it, or when the provider reports it as not available. `--json --dry-run` without a value prints the list as one document, described in [ARCHIVE_JSON.md](./ARCHIVE_JSON.md#snapshot-archive).

**The temporary server.** Before creating anything, `archive` prints the plan slug, region and hourly price and asks to create the server (`--create-instance` answers yes). It picks the cheapest plan whose disk is at least the snapshot's minimum disk size. The region is `hetzner_location` or `vultr_region` (from the workspace's `.env.<provider>` file or the shell environment, also as `TF_VAR_hetzner_location` or `TF_VAR_vultr_region`) when the snapshot can boot there, else a region the snapshot is in, else the provider's first region. DigitalOcean snapshots boot in the first of their regions that has a fitting plan. A dry run creates the server too, to read sizes from it, and deletes it after the plan: it costs a few cents, and the prompt says so.

`archive` registers the public key of the identity it will use (`-i` or `BOUNDARY_SSH_IDENTITY`, else the first of `id_ed25519`, `id_ecdsa` and `id_rsa` in `~/.ssh`) as a provider SSH key, and passes it to the server twice: as the provider's SSH key and in user data that appends it to `/root/.ssh/authorized_keys`. The user data also sets every `PermitRootLogin` line in `/etc/ssh/sshd_config` and `/etc/ssh/sshd_config.d/*.conf` to `without-password` (adding one at the top of `sshd_config` when there is none) and restarts sshd, since some images turn root login off. All of this depends on cloud-init in the image. Until SSH as root works, a refused key is retried with the rest. When SSH as root still fails after 5 minutes, or fails on the host key, the run fails with the SSH error, says the image may not run cloud-init or may not allow root login, and deletes what it created. An image with OpenSSH older than 7.2 accepts only SHA-1 RSA signatures, which OpenSSH 8.8 and later don't make by default, so an RSA key is refused there: pass `--identity` with an Ed25519 or ECDSA key.

**Firewall.** The snapshot's old software can start and try to reach the outside world, so the server boots behind a firewall that allows inbound TCP 22 and blocks outbound traffic.

| Provider | Firewall |
|----------|----------|
| DigitalOcean | A cloud firewall applied by a tag the droplet is created with, with no outbound rules. |
| Hetzner | A firewall passed in the create call, with one outbound rule that allows only ICMP to a documentation address. Hetzner allows all outbound traffic while a firewall has no outbound rule. |
| Vultr | None. Vultr's firewall groups filter inbound traffic only, so the run refuses without `--allow-outbound`, which accepts that the snapshot's software can reach the internet (it could send mail, alerts or webhooks). |

A firewall can come into force after the server is up. In a DigitalOcean test run the tag firewall applied during the copy, a few minutes after first boot, while the API already reported it as applied. So once SSH answers, the run checks from the server itself, with a TCP connection to 1.1.1.1 port 443, and starts the archive only after that connection fails. If it still connects after 5 minutes, the run deletes what it created and fails with nothing archived. `--allow-outbound` skips the check. The snapshot's software can still reach the internet during first boot, before the firewall applies.

**Whole filesystem.** `--whole-filesystem` replaces the path proposal with one entry for `/`, streamed with `tar --one-file-system`, which leaves out `/proc`, `/sys`, `/dev`, `/run` and other mounts. It also excludes `/tmp` and the swap files `/swapfile`, `/swap.img` and `/var/swap`. Docker data in `/var/lib/docker` is included when it's on the root filesystem. `restore` refuses a whole-filesystem archive and prints how to extract it by hand (`zstd -d -c <stream> | tar -x`, run as root from the target directory); `boundary-cli archives` reports how many are whole-filesystem. On a terminal, a snapshot run asks whether to archive the whole filesystem or only the proposed paths, unless `--whole-filesystem`, `--path`, `--extra-path` or `--accept-proposed` already decided. The stop and start rules are those of `--host`, whole filesystem included: database units are stopped without asking, and a database with no system unit refuses unless `--stop` and `--start` are given.

**Deleting the snapshot.** After the archive is recorded, `archive` prints what it holds and what it doesn't: for a whole-filesystem archive, its size and the exclusions; for a path archive, each archived path with its size, then what the inventory saw and the run didn't archive, with sizes. It then asks whether to delete the snapshot, naming its monthly cost and the store path. The default is no. A kept snapshot is named in the output with the provider command that deletes it later. A dry run deletes nothing and doesn't ask.

Without a terminal, `--delete-snapshot` deletes the snapshot after a completed archive. With `--accept-proposed` and without `--whole-filesystem` or `--path`, it refuses before creating anything: "--delete-snapshot needs --whole-filesystem or paths named with --path: a proposal can miss data, and deleting the snapshot can't be undone." The source snapshot is recorded in the archive's `details.sourceSnapshot` (provider, ID and name) and never in the list of snapshots `--cleanup` deletes, so `--cleanup` on the archived environment leaves it alone.

**Cleanup and leftovers.** Every resource the run creates (server, firewall, SSH key) is named `boundary-snapshot-<run id>`, with `<run id>` 8 hexadecimal characters, and tagged or labelled `boundary-snapshot` where the provider supports it. The run deletes them when it ends however it ends: completed, refused, failed, a dry run, or Ctrl-C or SIGTERM. A resource already gone counts as deleted. When a delete fails, the run names what is still there and the command that deletes it; only a server bills. A leftover firewall or SSH key makes the exit status non-zero but still lets the run offer to delete the snapshot; a leftover server does not. There is no `--resume`: the snapshot is untouched until the end, so a rerun starts from scratch.

A SIGKILL, a crash or a lost network skips that cleanup. Each snapshot run starts by listing the provider's servers, firewalls and SSH keys named `boundary-snapshot-*`, and skips those that belong to a live run, which are recorded in `<user config dir>/snapshot-runs/<run id>.json`. With a terminal it offers to delete what is left. Without one it prints each with the command that deletes it and goes on; with `--json` the list and the plan also name them in `earlierRunLeftovers`.

## Exit codes and JSON

Both commands exit 0 when they complete, 1 when a phase failed, 3 when they refused before changing anything, 130 on SIGINT and 143 on SIGTERM. `boundary-cli archives [--all] [--json]` reports every archived environment across workspaces. The JSON outputs are documented in [ARCHIVE_JSON.md](./ARCHIVE_JSON.md).

## Logs

Each run writes a log directory, `.boundary/logs/migrate/<date>-<time>-<environment>-<provider>-archive-<mode>/` (or `restore-<mode>`), in the format [`migrate` uses](./MIGRATE_COMMAND.md#logs), and prints its path when it starts.
