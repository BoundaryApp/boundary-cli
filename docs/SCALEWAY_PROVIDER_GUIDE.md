# Scaleway Provider Guide

Boundary deploys to Scaleway Instances through the official [Scaleway Terraform provider](https://registry.terraform.io/providers/scaleway/scaleway), pinned to 2.93.0. The CLI accepts `scaleway` or its alias `scw`.

## Prerequisites

- A Scaleway project for Boundary's servers. Scaleway installs every enabled SSH key in a project on every new server in it, so use one project per team or per Boundary project, and keep keys that shouldn't reach these servers out of it.
- An API key whose policy grants these permission sets, scoped to that project: `InstancesFullAccess`, `BlockStorageFullAccess`, `SSHKeysFullAccess` and `IPAMFullAccess`. The provider smoke run passed with these four. It hasn't been run without `IPAMFullAccess`.
- An SSH public key in `infrastructure.access.ssh_public_key`.

## Configuration

### Environment variables

Copy [`env.scaleway.example`](../env.scaleway.example) to `.env.scaleway` or `.env.scw` in the workspace root, or to `.env.<environment>.scaleway` for one environment (see [ENV_MANAGEMENT.md](./ENV_MANAGEMENT.md)):

```bash
scaleway_access_key=your_access_key
scaleway_secret_key=your_secret_key
scaleway_organization_id=your_organization_id
scaleway_project_id=your_project_id
scaleway_region=fr-par
scaleway_zone=fr-par-1

# Optional, for DNS records
cloudflare_api_token=your_cloudflare_token
cloudflare_zone_id=your_zone_id
```

`TF_VAR_*` names and Scaleway's own `SCW_ACCESS_KEY`, `SCW_SECRET_KEY`, `SCW_DEFAULT_ORGANIZATION_ID`, `SCW_DEFAULT_PROJECT_ID`, `SCW_DEFAULT_REGION` and `SCW_DEFAULT_ZONE` also work.

### Zones

`scaleway_region` takes a region and `scaleway_zone` a zone in it. Without `scaleway_zone`, Boundary uses the region's first zone. A zone name in `scaleway_region`, or a zone outside the region, is refused before Terraform runs.

| Region | Zones |
|--------|-------|
| `fr-par` (Paris) | `fr-par-1`, `fr-par-2`, `fr-par-3` |
| `nl-ams` (Amsterdam) | `nl-ams-1`, `nl-ams-2`, `nl-ams-3` |
| `pl-waw` (Warsaw) | `pl-waw-1`, `pl-waw-2`, `pl-waw-3` |

### Server types

`compute.vcpus` and `compute.ram_gb` pick the smallest PLAY2 or PRO2 type that has at least that many of both. Anything larger than PRO2-L gets PRO2-L.

| Type | vCPUs | RAM (GB) |
|------|-------|----------|
| PLAY2-PICO | 1 | 2 |
| PLAY2-NANO | 2 | 4 |
| PLAY2-MICRO | 4 | 8 |
| PRO2-XS | 4 | 16 |
| PRO2-S | 8 | 32 |
| PRO2-M | 16 | 64 |
| PRO2-L | 32 | 128 |

`compute.ubuntu_version` takes `22.04`, `24.04` or `26.04`. Preflight checks that the image exists in the zone.

## What Boundary creates

- `scaleway_iam_ssh_key.main`: your public key, registered in the project. When the key is already there, deploy reuses it and Terraform creates none (`count = 0`), and destroy leaves it in place.
- `scaleway_instance_ip.ip`: a flexible IPv4 address. The DNS records point at it, and it stays the same when the server is replaced.
- `scaleway_instance_server.instance`: the server, with an SBS root volume of `compute.disk_gb` GB.
- `scaleway_block_volume.volume[0]`: when `storage.external_volume.enabled` is true, an SBS volume at 5,000 IOPS, attached through the server's `additional_volume_ids`. It appears on the server as `/dev/disk/by-id/scsi-0SCW_sbs_volume-<volume id>`.
- `cloudflare_dns_record.dns_records`: one A record per domain, when Cloudflare is configured.

The flexible IP is billed as its own resource, including while the server is powered off. `boundary-cli destroy` releases it.

## Sending email

Scaleway blocks outbound SMTP from Instances by default, so mail sent straight from the server on the SMTP ports fails. To allow it, enable SMTP on the project's security group in the console. Scaleway may ask to verify the account first. See Scaleway's [sending email from an Instance](https://www.scaleway.com/en/docs/instances/how-to/send-emails-from-your-instance/). Boundary doesn't change the security group.

## Migrate

`boundary-cli migrate` resizes Scaleway servers and adds a volume with data moved onto it. A resize stops the server, changes its type, and starts it again. Adding a volume doesn't restart the server: Scaleway attaches the SBS volume to the running server. When one migration does both, the resize apply also creates and attaches the volume, because the server's `additional_volume_ids` refers to it.

Snapshots are taken of the root volume through the Block Storage API, and `migrate --cleanup` deletes them. SBS volumes can grow but not shrink. See [MIGRATE_COMMAND.md](./MIGRATE_COMMAND.md).

## Import

`boundary-cli import-state` takes Scaleway ids in the form `{zone}/{id}`, for example `fr-par-1/11111111-2222-3333-4444-555555555555`. The UUIDs are in the console and the API. The addresses, in the order `import-state` asks for them:

| Address | Id |
|---------|----|
| `scaleway_iam_ssh_key.main[0]` | The key's UUID, without a zone. Skip it when deploy reuses an existing key. |
| `scaleway_instance_ip.ip` | `{zone}/{ip id}` |
| `scaleway_instance_server.instance` | `{zone}/{server id}` |
| `scaleway_block_volume.volume[0]` | `{zone}/{volume id}`, when the external volume is enabled |

Deployments made while Scaleway was experimental used other resources and addresses, and Boundary doesn't migrate them. Import them into the current template with `import-state`, or redeploy.

## Troubleshooting

**`Scaleway refused to list SSH keys ... (HTTP 403)`**: the API key's policy lacks `SSHKeysFullAccess` for the project.

**`insufficient permissions: create ips`** from Terraform: the policy lacks `InstancesFullAccess` for the project. Preflight only reads, so it doesn't catch a missing write permission.

**More than one SSH key in the project**: preflight prints a notice, because Scaleway installs all of them on the server. Disable or delete keys that shouldn't have access, or move the deployment to its own project.

## Related

- [Scaleway Instances documentation](https://www.scaleway.com/en/docs/instances/)
- [Scaleway permission sets](https://www.scaleway.com/en/docs/iam/policies-permissions/permission-sets/)
- [COST_COMMAND.md](./COST_COMMAND.md)
