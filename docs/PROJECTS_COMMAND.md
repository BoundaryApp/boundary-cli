# Projects command

`boundary-cli projects` prints the current workspace's environments and user data scripts as tables. With `--json` it prints a topology report instead: for each workspace, its environments with their providers and domains, the backend repo, the linked Vercel team and projects, the Vercel target each environment pairs with, and each environment's latest deploy. infra-dashboard reads it to show where each change sits.

```bash
boundary-cli projects --json          # the current workspace
boundary-cli projects --all --json    # every workspace in workspaces.json
```

`--all` covers every workspace listed in `workspaces.json` in the user config directory, as `boundary-cli cost --all` does, and needs `--json`; on its own it exits 1. With `--all` the command doesn't create a database or log files in the current directory.

The command reads only local files: `infra.json`, `infra.<env>.json`, the `.boundary/` directories and `boundary.db`. It makes no network calls and needs no token, so it can run as often as the dashboard likes. Opening a `boundary.db` written by an older CLI migrates it, as every command does. A workspace without `.boundary/boundary.db` is reported with null deploys and the file isn't created.

stdout holds one JSON document and nothing else. The exit code is 0 whenever the report prints, with or without gaps.

## Report

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-04T18:00:00.000Z",
  "projects": [
    {
      "project": "storefront-api",
      "workspace": "/Users/me/work/storefront-api",
      "repo": "example-org/storefront-api",
      "vercel": { "team": "team_iu4Yoz4E", "projects": ["prj_TBIZ", "prj_cuHP"] },
      "environments": [
        {
          "environment": "staging",
          "provider": "vultr",
          "domains": ["api.staging.storefront.example", "traefik.staging.storefront.example"],
          "vercelTarget": "staging",
          "lastDeploy": {
            "command": "update",
            "sha": "8b65a15c0e4f2d7a9b1c3e5f7a9b1c3d5e7f9a1b",
            "ref": "origin/staging",
            "shaSource": "github_deployment",
            "onRemote": true,
            "startedAt": "2026-12-03T21:10:04.000Z",
            "finishedAt": "2026-12-03T21:14:40.000Z",
            "outcome": "success"
          },
          "lastSuccessfulDeploy": { "command": "update", "outcome": "success" }
        }
      ]
    }
  ],
  "gaps": []
}
```

`schemaVersion` stays 1 when fields are added.

| Field | Source |
|-------|--------|
| `project` | The workspace's `project` in `infra.json`, else its directory name, as `cost` names projects. |
| `workspace` | The workspace root. |
| `repo` | `infrastructure.lifecycle.update.github_deployment.repo`, else the GitHub `owner/name` in the `github-clone` module's `url`, else null. Read from `infra.json` as written, so a value built from a placeholder gives null. |
| `vercel` | `team` and `projects` from the `vercel` section of `infra.json`, or null without one. `teamCharges` is billing-only and left out. |
| `environments` | Every directory under `.boundary/` that `boundary-cli projects --environments` lists, plus any environment with deploy records. Sorted by name. |
| `provider` | The provider of the environment's latest deploy record when `.boundary/<env>/` has a directory for it (or has none at all), else the first provider directory by name. |
| `domains` | `infrastructure.networking.domains` from `infra.json` merged with `infra.<env>.json`, placeholders resolved for that environment. Wildcards are kept as written. Null when that environment's config can't be read. |
| `vercelTarget` | See [Vercel targets](#vercel-targets). |
| `lastDeploy` | The environment's latest deploy record, whatever its outcome, or null. |
| `lastSuccessfulDeploy` | The latest record whose outcome is `success`, or null. |

When the latest run failed, `lastDeploy` shows the failure and `lastSuccessfulDeploy` the commit the environment still runs.

### Deploy records

`boundary-cli deploy`, `update` and `restore` each write a record to the workspace's `boundary.db` before they ship anything, and set its outcome when they end. A `deploy` whose plan doesn't create or replace the server keeps no record, because the server keeps the code it already runs. `migrate` writes none, and neither do `--dry-run` and `--generate-only`. A failed write prints a warning and never changes the command's result.

| Field | Meaning |
|-------|---------|
| `command` | `deploy`, `update` or `restore`. |
| `sha` | The 40-character commit the run shipped, or null when none resolved. |
| `ref` | The ref the commit was resolved from, as configured (`origin/staging`, a branch, `HEAD`), or null. |
| `shaSource` | Where the commit came from: `github_deployment`, `ship_image` or `github_clone_branch`, or null. |
| `onRemote` | Whether the commit was on a remote-tracking branch of the workspace checkout when the run started. Null when git couldn't tell. |
| `startedAt`, `finishedAt` | ISO timestamps. `finishedAt` is null while the run is going, and stays null when the process died. |
| `outcome` | `running`, `success`, `failure` or `interrupted`. |

How far to trust `sha` depends on `shaSource`:

- `github_deployment`: `update` resolved `github_deployment.ref` and created a GitHub Deployment for that commit, so GitHub and `boundary.db` agree.
- `ship_image`: the commit a `ship-image` step with `build.from: "git"` built its images from. It can be a commit that only exists on the machine that ran the update; `onRemote: false` says so.
- `github_clone_branch`: the head of the `github-clone` module's `branch` when the run started, from `git ls-remote`, so `onRemote` is always true. The server clones the branch later, at boot for `deploy` and `restore`, and steps that run `git pull` can move it during `update`, so a push in between makes this commit wrong. A `restore --resume` past the `deploy` phase reuses the commit read before that phase.

[UPDATE_COMMAND.md](./UPDATE_COMMAND.md#deploy-records) gives the order in which `update` tries the sources. `deploy` and `restore` use only `github_clone_branch`.

A Ctrl-C'd `update` or `restore` is recorded as `interrupted`. `deploy` has no interrupt handling, so a Ctrl-C'd deploy stays `running` with `finishedAt: null`. The report never guesses an outcome for a record left `running`.

### Gaps

Something that couldn't be read becomes a gap, in the shape `cost --json` uses (`kind`, `message`, optional `fix`, `workspace`, `project`, `environment`), and the rest of the report goes on:

- A listed workspace that no longer exists, whose project name changed, or whose `infra.json` can't be read: `workspace_missing`, as in `cost --all`. The workspace is left out of `projects`.
- Without `--all`, a current workspace whose `infra.json` doesn't parse: `invalid_config`, and `projects` is empty.
- An `infra.<env>.json` that doesn't parse, or a placeholder that doesn't resolve: `invalid_config` naming the environment, which is still reported with `domains: null`.
- A `boundary.db` that can't be opened: `invalid_config`; the environments are still reported, with null deploys.
- A `vercel` section that doesn't parse, or a `vercel.target` in `infra.json`: `invalid_config`.

## Vercel targets

An environment pairs with the Vercel target of the same name: `production` with Vercel's production, `staging` with a custom environment named `staging`, `dev` with `dev` even if Vercel has no such target. The CLI doesn't check that the target exists; the dashboard, which reads Vercel, does. Preview deployments pair with nothing.

To pair an environment with another target, set it in that environment's `infra.<env>.json`:

```json
{ "vercel": { "target": "preview-qa" } }
```

`"target": null` pairs the environment with nothing, and `vercelTarget` is null. Without a `vercel` section in `infra.json`, every `vercelTarget` is null.

`target` belongs only in `infra.<env>.json`. One in `infra.json` would pair every environment with the same target, so the report ignores it and adds an `invalid_config` gap. `boundary-cli cost` ignores `target` wherever it is.
