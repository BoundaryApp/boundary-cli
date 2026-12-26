# Shared hosts

A project can run on the server of another project instead of deploying its own, for example when it calls the other project on localhost, joins its Docker network or reads its files. The project that deploys the server is the *host project*. The project that runs on it is an *attached project*, marked by a top-level `attach_to` in its `infra.json`.

The host project's workspace needs no changes.

## Attached project config

```json
{
  "project": "indexer",
  "attach_to": {
    "project": "storefront",
    "workspace": "../storefront-infra"
  },
  "infrastructure": {
    "initialization": {
      "files": [{ "source": "./secrets/indexer.env", "destination": "/home/${sudo_username}/indexer/.env", "mode": "0600" }]
    },
    "lifecycle": {
      "update": {
        "workdir": "indexer",
        "ports": [8081],
        "steps": [{ "builtin": "sync-files" }, { "script": "./scripts/update.sh" }]
      }
    }
  }
}
```

| Field | Meaning |
|-------|---------|
| `attach_to.project` | The host project's name: its top-level `project`, or its workspace directory name. boundary-cli checks it against the host workspace and stops if they differ. |
| `attach_to.workspace` | The host project's workspace, relative to this one. `BOUNDARY_HOST_WORKSPACE` overrides it. Not needed when you pass `--host`. |
| `lifecycle.update.ports` | TCP ports this update's processes listen on. Any project can set it. |

An attached project can't set `infrastructure.compute`, `storage`, `networking` or `initialization.startup_script`. Packages, users, firewall ports and anything else the server needs go into the host project's `user_data`. `boundary-cli deploy`, `boundary-cli destroy` and `boundary-cli migrate` refuse to run in an attached workspace. `attach_to` can sit in `infra.<env>.json` alone, so a project can share a server in staging and have its own in production.

## Running it

```bash
boundary-cli update staging hetzner
boundary-cli sync-files staging hetzner
```

The environment and provider name the host project's deployment: boundary-cli reads the server's IP from `<host workspace>/.boundary/staging/hetzner/`. In CI, or anywhere the host workspace isn't checked out, pass the address instead:

```bash
boundary-cli update staging hetzner --host 203.0.113.10
```

If the attached workspace has no `sudo_username` in its `.env.user_data*`, boundary-cli takes `sudo_username` from the host workspace's `.env.user_data*` and reads nothing else from that file. A relative `workdir` such as `indexer` then resolves to `/home/<sudo_username>/indexer`, next to the host project's directory.

## Server setup

Attached projects need a registry directory on the server, which boundary-cli creates only when it runs as root or has passwordless sudo. Otherwise, create it once:

```bash
sudo install -d -m 1777 /var/lib/boundary/projects
```

## What boundary-cli checks

Every `update` and standalone `sync-files`, in the host project or an attached one, takes a server-wide lock before changing anything and releases it when it finishes, fails or is interrupted with Ctrl-C. `boundary-cli migrate` in the host project takes the same lock for a run, `--resume`, `--rollback` and `--cleanup`, and takes it again after the resize reboot. A second run on the same server stops with the name of the project holding the lock, the command when it's `migrate`, and when it started. If a run was killed and left its lock behind, pass `--break-lock`. A reboot also clears it.

`update` records each project in `/var/lib/boundary/projects/<project>.json` with its workdir, ports, SSH user, status and time. Before running any step, it stops if its workdir is the same as, inside, or contains another project's workdir, or if one of its `ports` is declared by another project. Port checks only see declared ports. `sync-files`, standalone or as a step, stops before uploading anything if a destination is inside another project's workdir. `migrate` stops before its first phase if a `move_to_volume` path is inside or contains another project's workdir.

For a host project, the lock and registry are optional. If `/run/lock` or the registry isn't writable, `update` prints a warning and runs as it did before. For an attached project, both are required.

## Finding other projects from steps

`script`, `run` and `local` steps get `BOUNDARY_PROJECT_DIR_<NAME>` for every project in the registry, their own included. `<NAME>` is the project name upper-cased, with each character other than a letter or digit replaced by `_`:

```bash
# in indexer's update script
cp "$BOUNDARY_PROJECT_DIR_STOREFRONT/shared/schema.sql" ./schema.sql
```

A project shows up once it has run `update` on the server, so run the host project's update first.

## Rules for update scripts on a shared server

boundary-cli can't enforce these:

- Don't run `docker system prune`, `docker network prune`, `docker volume prune` or `systemctl restart docker`. They affect every project's containers.
- Give each project's Compose file its own project name (`name:` at the top, or `COMPOSE_PROJECT_NAME`). Compose otherwise uses the directory name, and two projects in directories with the same name stop each other's containers.
- Write only inside your own workdir.


