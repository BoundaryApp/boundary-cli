# boundary-cli cost

```
boundary-cli cost [--env <env>] [--month YYYY-MM] [--json] [--refresh] [--detail]
boundary-cli cost --all [--month YYYY-MM] [--json] [--refresh] [--detail]
boundary-cli cost backfill
```

`boundary-cli cost` reports what the resources Boundary created cost, per project and environment, and what each provider account was charged. It covers Hetzner Cloud, Vultr, DigitalOcean and Scaleway, plus Vercel charges for the Vercel projects a workspace links to (see [Vercel](#vercel)). A deployment on another provider adds an `unsupported` gap for its environment. Each project also gets a total of its environments and Vercel charges.

Without `--all` it reports the current workspace. With `--all` it doesn't initialize or create a database in the current directory. `--month` selects a month and defaults to the current one; lifetime amounts are always included. `--env` limits the report to one environment, with or without `--all`. `--refresh` refetches prices and billing data instead of using the cache. Closed invoices are never refetched. `--detail` lists each Vercel project's charges by service in the table; JSON always includes them.

The exit code is 0 when any amount was produced, including partial results, and 1 when none was. `--month` values that are not `YYYY-MM` exit 1 before any work. Gaps never change the exit code.

## Where amounts come from

Each amount carries a source.

- `billed`: a figure from the provider's billing API. For DigitalOcean, invoice lines are matched to ledger rows by resource id. For Vultr, invoice items carry no resource id, so lines are matched by the resource's name, product type and date range. Account totals for the open month come from DigitalOcean's balance and Vultr's pending charges.
- `estimated`: the ledger's billable periods priced with the provider's price catalog, before tax. Hours are rounded the way each provider bills them and capped at the monthly price per calendar month where the provider documents a cap. Hetzner has no billing API, so every Hetzner amount is estimated or backfilled. Boundary doesn't read Scaleway's billing API, so Scaleway amounts are estimated too, from Scaleway's public product catalog, billed by the started hour with no monthly cap.
- `backfilled`: the same calculation for resources recorded from records that predate the ledger. A matched invoice line replaces a backfilled or estimated amount.

Invoice lines that match no ledger row (bandwidth, tax, credits, resources Boundary didn't create) are added up per account as unattributed, so the per-resource amounts plus the unattributed amount add up to the invoice. When the selected month's invoice lines could not be read (a failed or forbidden billing call, or the open month on Vultr, which has no invoice preview), `unattributed` is `null`, not an empty amount. Per-resource and environment totals can differ from the sum of their displayed amounts by a cent, because each total is rounded once. The table view prints only how many lines were unmatched; the JSON gap list has one `unmatched_invoice_line` entry for each non-zero line in the selected month.

In the table view, `~` marks an estimated amount and `≈` a backfilled one. Billed amounts have no mark. An amount is a list of `{currency, amount, source}`, so one figure can be part billed and part estimated, and amounts in different currencies are never added together. `partial` is true when a total leaves something out, for example a resource with no price.

## Vercel

A workspace whose frontend runs on Vercel links its Vercel projects in `infra.json`:

```json
{
  "project": "atlas",
  "vercel": {
    "team": "team_a1b2c3",
    "projects": ["prj_9f8e7d", "atlas-marketing"],
    "teamCharges": true
  }
}
```

`team` is the Vercel team id or slug. Each entry in `projects` matches a Vercel project id first, then a project name. Prefer ids: a renamed Vercel project stops matching by name and shows as an `unknown_project` gap. `teamCharges` gives this project the team's charges that carry no Vercel project, such as the platform fee, seats and tax. Set it in one workspace per team; when two workspaces set it, neither gets those charges and both get an `invalid_config` gap. A workspace with a `vercel` section and nothing deployed is still reported.

`cost` ignores `vercel.target`. That key belongs in `infra.<env>.json` and tells `boundary-cli projects --json` which Vercel target the environment pairs with ([PROJECTS_COMMAND.md](./PROJECTS_COMMAND.md#vercel-targets)).

Amounts are Vercel's `BilledCost`, in USD, marked `billed`. On Pro, usage inside the included credit bills at $0, so most of a small team's bill is the platform fee, which only `teamCharges` puts on a project. Each service also shows a usage value, Vercel's `EffectiveCost`, which includes what credits covered; it is shown for comparison and never added to a total.

The token is the first of `VERCEL_BILLING_TOKEN`, `VERCEL_TOKEN` and `VERCEL_API_TOKEN` found in the user-level `.env` and `.env.vercel`, then the workspace's `.env` and `.env.vercel`. Environment files aren't read, because Vercel charges belong to no environment. One token with **Full Account** scope covers every team its account belongs to. Vercel tokens can't be made read-only: the token can change everything its account can. The account needs the Owner, Member, Developer, Security, Billing or Enterprise Viewer role on each team. A team with no cost data, such as a Hobby team, gets an `unsupported` gap.

A Vercel month is a billing period, so its amounts match Vercel's invoices. Vercel bills in periods that start on the day the team's plan started, such as the 26th to the 26th, and spreads the platform fee over the period's days. `--month 2026-11` shows the period that ends in November, which is the one invoiced in November; a period ending at midnight on the 1st counts as the month before. The table shows the period's dates in Los Angeles time next to each Vercel line, and each JSON entry has them as `period` (`start` inclusive, `end` exclusive), or null when no charge gave one. A charge row without a billing period counts in the Los Angeles calendar month it starts in.

With `--env`, Vercel charges are left out and the project total covers that environment only.

## The resource ledger

Each workspace's `.boundary/boundary.db` has a ledger with one row per provider resource (instances, volumes, snapshots, reserved IPs) and one segment per billable configuration period. `deploy`, `migrate`, `destroy` and `import-state` update it from Terraform state, `migrate` records its snapshots, and the reserved IP manager records IP allocations and releases. A ledger failure prints a warning and never changes the exit code of the command that caused it.

Every `cost` run backfills the workspace's ledger first, once per environment, from Terraform state, destroyed deployments, migration snapshots and reserved IPs. `boundary-cli cost backfill` runs only that step. If Terraform state can't be read, the environment is retried on the next run and a gap says so.

## Keys

`cost` reads keys through the same lookup as the other commands: `~/.config/boundary/.env` and `.env.<provider>` (or `$XDG_CONFIG_HOME/boundary/`), then the workspace's `.env`, `.env.<provider>`, `.env.<env>` and `.env.<env>.<provider>`, later files winning. Each provider has a billing variable that is tried first and falls back to the deploy variable:

| Provider | Billing variable | Deploy variable |
|---|---|---|
| Hetzner | `HCLOUD_BILLING_TOKEN` | `HCLOUD_TOKEN` |
| Vultr | `VULTR_BILLING_API_KEY` | `VULTR_API_KEY` |
| DigitalOcean | `DIGITALOCEAN_BILLING_TOKEN` | `DIGITALOCEAN_TOKEN` |
| Scaleway | `SCW_BILLING_SECRET_KEY` | `SCW_SECRET_KEY` |
| Vercel | `VERCEL_BILLING_TOKEN` | `VERCEL_TOKEN`, then `VERCEL_API_TOKEN` |

Only `cost` reads the billing variables. Set one when the deploy token is scoped narrowly. DigitalOcean billing endpoints need a token with `billing:read`; without it the report adds a `missing_scope` gap and falls back to estimates.

Without a key for an environment, its amounts are estimated or backfilled from the stored price catalog and a `missing_key` gap names the variable and both file locations. Keys never appear in output, `billing.db`, the ledger or `workspaces.json`.

## Accounts

Keys that reach the same account are identified, priced and billed once per run. DigitalOcean accounts are identified by `GET /v2/account`. Hetzner Cloud tokens are scoped to one Hetzner Cloud project and there is no account endpoint, so a Hetzner account is the first 12 hex characters of the SHA-256 of the token. Rotating a Hetzner token starts a new account entry.

An account is recorded on ledger rows the first time `cost` resolves one for the row's environment and provider: it writes the account into that workspace's rows of the same environment and provider whose account is empty. Later runs use the stored value, so rows stay under that account after a key rotation, while rows written after the rotation take the new account. `deploy`, `migrate` and `destroy` never write it. `cost --all` writes only to workspaces that already have a database. An environment can hold rows for several providers, for example after a move from DigitalOcean to Hetzner; each provider's rows resolve to that provider's own account.

Vultr and Scaleway accounts are identified the same way, by a fingerprint of the key. Two keys on one Vultr account count as two accounts, and each is billed separately in the output.

## `--all` and the workspace list

Any `boundary-cli` command run in a workspace with an `infra.json` adds or refreshes its entry in `~/.config/boundary/workspaces.json` (`{ path, project, lastSeen }`). Registration never fails the command. `cost --all` reports every listed workspace.

A path that no longer exists, or whose project name no longer matches the entry, is reported as a `workspace_missing` gap naming the file to edit. Entries are never removed automatically. A workspace with no `.boundary/boundary.db` is reported with an empty ledger, and `--all` doesn't create a database there. If `workspaces.json` can't be parsed, the report has a `workspace_missing` gap for the file and no workspaces. Two workspaces with the same project name are both listed, told apart by their path.

## Cache

`billing.db` in the user config directory holds the price catalogs, the billing responses and closed invoices. Catalogs are refreshed after 24 hours. Every month is priced with the current catalog, including past months, so a later price change moves past estimates. Balance, pending charges and the DigitalOcean invoice preview are cached for 1 hour. Closed invoices are stored without expiry.

## JSON

`--json` writes only the report to stdout. Warnings and log lines go to stderr.

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-11-20T14:02:11Z",
  "period": { "month": "2026-11", "complete": false },
  "projects": [
    {
      "project": "atlas",
      "workspace": "/Users/example/work/atlas",
      "month": { "partial": true, "amounts": [{ "currency": "EUR", "amount": 4.12, "source": "estimated" }, { "currency": "USD", "amount": 22.71, "source": "billed" }] },
      "lifetime": { "partial": true, "amounts": [{ "currency": "EUR", "amount": 61.3, "source": "estimated" }, { "currency": "USD", "amount": 40.1, "source": "billed" }] },
      "vercel": [
        {
          "team": "team_a1b2c3", "account": "vercel:team_a1b2c3", "projectId": "prj_9f8e7d", "name": "atlas-app", "teamCharges": false,
          "period": { "start": "2026-10-26T07:00:00.000Z", "end": "2026-11-26T08:00:00.000Z" },
          "month": { "partial": true, "amounts": [{ "currency": "USD", "amount": 3.25, "source": "billed" }] },
          "lifetime": { "partial": false, "amounts": [{ "currency": "USD", "amount": 10, "source": "billed" }] },
          "services": [
            {
              "service": "Fast Data Transfer",
              "month": { "partial": true, "amounts": [{ "currency": "USD", "amount": 3.25, "source": "billed" }] },
              "usageValue": { "partial": true, "amounts": [{ "currency": "USD", "amount": 3.25, "source": "billed" }] }
            }
          ]
        },
        {
          "team": "team_a1b2c3", "account": "vercel:team_a1b2c3", "projectId": null, "name": "team charges", "teamCharges": true,
          "period": { "start": "2026-10-26T07:00:00.000Z", "end": "2026-11-26T08:00:00.000Z" },
          "month": { "partial": true, "amounts": [{ "currency": "USD", "amount": 20, "source": "billed" }] },
          "lifetime": { "partial": false, "amounts": [{ "currency": "USD", "amount": 30.1, "source": "billed" }] },
          "services": []
        }
      ],
      "environments": [
        {
          "environment": "production",
          "provider": "hetzner",
          "account": "hetzner:3fa1c09e2b7d",
          "month": { "partial": false, "amounts": [{ "currency": "EUR", "amount": 4.12, "source": "estimated" }] },
          "lifetime": { "partial": false, "amounts": [{ "currency": "EUR", "amount": 61.3, "source": "estimated" }] },
          "resources": [
            {
              "type": "instance", "remoteId": "51234567", "name": "atlas-production",
              "region": "fsn1", "createdAt": "2025-08-02T10:11:00Z", "destroyedAt": null,
              "month": { "partial": false, "amounts": [{ "currency": "EUR", "amount": 3.4, "source": "estimated" }] },
              "lifetime": { "partial": false, "amounts": [{ "currency": "EUR", "amount": 50.1, "source": "estimated" }] }
            }
          ]
        }
      ]
    }
  ],
  "accounts": [
    {
      "provider": "digitalocean", "account": "digitalocean:6b1e…",
      "month": { "partial": false, "amounts": [{ "currency": "USD", "amount": 38.2, "source": "billed" }] },
      "unattributed": { "partial": false, "amounts": [{ "currency": "USD", "amount": 2.1, "source": "billed" }] }
    }
  ],
  "gaps": [
    {
      "kind": "missing_scope", "provider": "digitalocean", "project": "example", "environment": "staging",
      "message": "digitalocean denied access to billing data; DIGITALOCEAN_BILLING_TOKEN needs billing:read.",
      "fix": "Set DIGITALOCEAN_BILLING_TOKEN with billing:read in ~/.config/boundary/.env.digitalocean or the workspace's .env.digitalocean."
    }
  ]
}
```

`month` is the selected month: month to date while `period.complete` is false, the whole month once it has ended. For a DigitalOcean or Vultr account, `month` is the provider's balance or pending charges for the open month, and for a closed month it is the sum of that month's invoice lines, matched or not, with `source` `billed` and `partial` false. If no invoice for a closed month was found, `month` is the sum of the ledger's amounts for the account, `partial` is true, and a `provider_unreachable` gap names the account; the invoice may not be issued yet. A DigitalOcean or Vultr account's `unattributed` is null when that month's invoice lines were not read. A Hetzner account's `unattributed` is null because there is no invoice to compare against.

A Vercel account entry has `provider` `vercel` and an account of `vercel:` plus the team id. Its `month` is every charge of the team in the month, and `unattributed` is the part no reported workspace takes: charges of Vercel projects nobody links, and the team's charges without a project when no workspace claims them.

Gap kinds are `missing_key`, `missing_scope`, `rejected_key`, `provider_unreachable`, `rate_limited`, `unsupported`, `no_price`, `unmatched_invoice_line`, `workspace_missing`, `invalid_config` and `unknown_project`. A gap names the narrowest scope it affects with some of `provider`, `account`, `workspace`, `project`, `environment` and `remoteId`.

Adding fields keeps `schemaVersion` at 1. Renaming or removing a field bumps it.

## Limits

- Billed history is fetched for the selected month and at most 36 closed months back. The earlier months of older resources are estimated, not billed.
- Vultr account ids are a fingerprint of the key, so two keys on one Vultr account appear as two accounts.
- Vultr has no invoice preview. Until an invoice closes, the current month's per-resource amounts for Vultr are estimated, and only the account total is billed.
- Destroyed deployments from before the ledger usually have no price: their stored configuration rarely records the machine size, so the report shows a `no_price` gap and leaves the amount out.
- The Vultr block storage and reserved IP prices are constants that were not verified against Vultr's price pages. Treat those estimates as approximate.
- Past months are priced with today's catalog. A price change moves the estimates for months already past.
- A migrated or pre-ledger snapshot or destroyed deployment can have no recorded size or region. Its `no_price` gap says so and has no `--refresh` fix.
- Prices are before tax. Services Boundary doesn't record in the ledger (bandwidth overage, object storage, DNS) are counted only as unattributed invoice lines, so for Hetzner they aren't counted at all.
- Vultr GPU instances (730-hour months) aren't modelled in estimates.
- Scaleway block storage and flexible IP prices are read from the catalog as hourly prices. That reading hasn't been checked against an invoice, so treat those estimates as approximate.
- Rows from before an account was recorded take the account their key resolves to at the first `cost` run that can write to the workspace's database. Until then, and for workspaces `--all` can't write to, they follow the key as it is today.
- A Vercel month is a billing period, so it rarely lines up with the calendar months of the other providers: a project's November total can add Vercel's Oct 26 – Nov 26 to the other providers' Nov 1–30.
- Billing periods are assumed to be at most a month long. Charges of a longer period, such as an annual plan, that started over a month before the period's month are missed.
- Vercel doesn't say when a day's charges are final. A Vercel month is treated as final 3 days after the end of its calendar month, the latest its period can end, and is then cached for good; until then it is refetched after an hour and marked `partial`.
- Vercel lifetime amounts cover at most 36 months back. When the oldest of those months has charges, lifetime is `partial`.
- Without `--all`, `cost` sees only the current workspace: Vercel projects linked from other workspaces count as unattributed, and two workspaces claiming one team's charges aren't detected.
- A Vercel project linked from two workspaces counts in full under each, so adding up project totals counts it twice. The Vercel account counts it once.
- When a Vercel fetch fails partway, the months it did get are shown and marked `partial`, and links to Vercel projects that may have charges in the missing months get no `unknown_project` gap until a later run fetches them.
