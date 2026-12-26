# Hetzner Cloud Provider Guide

## Overview

This guide covers the setup and configuration of Hetzner Cloud as a cloud provider in the Boundary Ecosystem infrastructure management platform.

## Prerequisites

1. **Hetzner Cloud Account**: Create an account at [console.hetzner.cloud](https://console.hetzner.cloud)
2. **API Token**: Generate a Hetzner Cloud API token with read/write permissions
3. **SSH Key**: Have an SSH public key ready for server access

## Configuration

### Environment Variables

Set the following environment variables for Hetzner Cloud:

```bash
# Required (TF_VAR_* and HCLOUD_TOKEN also accepted)
hcloud_token=your_api_token_here
hetzner_location=fsn1

# Optional (for DNS management)
cloudflare_api_token=your_cloudflare_token
cloudflare_zone_id=your_zone_id
```

You can use either `.env.hetzner` or `.env.hcloud` in the workspace root, or `.env.<environment>.hetzner` / `.env.<environment>.hcloud` for one environment (see [ENV_MANAGEMENT.md](./ENV_MANAGEMENT.md)).

### Infrastructure Configuration

Update your `infrastructure-config.json`:

```json
{
  "infrastructure": {
    "compute": {
      "ubuntu_version": "24.04",
      "vcpus": 2,
      "ram_gb": 4,
      "disk_gb": 20
    },
    "storage": {
      "external_volume": {
        "enabled": true,
        "size_gb": 80,
        "mount_directory": "/mnt/data"
      }
    },
    "access": {
      "ssh_public_key": "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ... your-key"
    },
    "networking": {
      "domains": [
        "api.yourdomain.com",
        "app.yourdomain.com"
      ]
    },
    "initialization": {
      "startup_script": "#!/bin/bash\necho 'Hetzner deployment complete'"
    }
  }
}
```

### Import recovery, `preserve_instance`, and `ignore_import_drift`

After `boundary-cli import-state`, Terraform state may not match every generated field (image representation, `ssh_keys`, `user_data`, volume `format`). Set `"preserve_instance": true` (or the older equivalent `"ignore_import_drift": true`) under `infrastructure.compute` when you need plans to **avoid replacing** the server solely due to that drift—for example when enabling **object storage** on an already-deployed stack. Terraform will then not apply changes to those attributes until you remove the lifecycle behavior or align state. It is also the right setting for any long-lived server whose `user_data` template you keep editing: `user_data` only runs on first boot, so changes should not rebuild the server. New greenfield deployments can omit this field (default `false`). See also `--allow-replace` in [CLI_README.md](../CLI_README.md#keeping-long-lived-instances-preserve_instance).

## CLI Usage

### Deploy to Hetzner Cloud

```bash
# Deploy using full provider name
./boundary-cli deploy dev hetzner

# Deploy using alias
./boundary-cli deploy dev hcloud

# Deploy to production with dry run
./boundary-cli deploy production hetzner --dry-run
```

### Validate Configuration

```bash
# Validate Hetzner configuration
./boundary-cli validate --provider hetzner

# Validate with project-specific settings
./boundary-cli validate --provider hetzner --project myproject --environment dev
```

### Preflight Checks

```bash
# Run comprehensive preflight checks
./boundary-cli preflight hetzner --project myproject --environment dev

# Run with interactive credential setup
./boundary-cli preflight hetzner --interactive
```

## Hetzner Resources

### Server Types

The system maps your vCPU and RAM requirements to Hetzner Cloud server types (current cx shared vCPU series; legacy cx11–cx71 deprecated 2024):

| vCPUs | RAM (GB) | Server Type |
|-------|----------|-------------|
| 2     | 4        | cx23        |
| 4     | 8        | cx33        |
| 8     | 16       | cx43        |
| 16    | 32       | cx53        |

### Available Locations

Hetzner Cloud locations (examples):

- **Germany**: fsn1 (Falkenstein), nbg1 (Nuremberg), hel1 (Helsinki)
- **USA**: ash (Ashburn), hil (Hillsboro)
- **Others**: See [Hetzner locations](https://docs.hetzner.com/cloud/general/locations/)

### Volumes

- **Size**: Configurable in GB
- **Type**: SSD-based block storage
- **Attachment**: Automatically attached and mounted when `external_volume.enabled` is true

## Terraform Resources

Generated Terraform uses the official [Hetzner Cloud provider](https://registry.terraform.io/providers/hetznercloud/hcloud):

- `hcloud_server` – main compute instance
- `hcloud_ssh_key` – SSH key for access
- `hcloud_volume` / `hcloud_volume_attachment` – optional block storage
- `cloudflare_dns_record` – DNS records (when Cloudflare is configured)

## Troubleshooting

### Common Issues

1. **API Token**
   ```bash
   curl -s -H "Authorization: Bearer YOUR_TOKEN" https://api.hetzner.cloud/v1/locations
   ```

2. **Location**
   Ensure `TF_VAR_hetzner_location` is a valid location name (e.g. fsn1, nbg1).

3. **SSH**
   ```bash
   ssh -o ConnectTimeout=10 -o StrictHostKeyChecking=no root@YOUR_SERVER_IP
   ```

4. **SSH key not unique (409 uniqueness_error)**
   Hetzner allows only one registration per public key per account. If you see this error, the Terraform config now automatically reuses an existing key when the same public key is already registered. Regenerate the deployment (`./boundary-cli deploy ...`) to pick up the fix.

5. **Volumes size limit exceeded (resource_limit_exceeded)**
   Your Hetzner account has quotas on total volume storage. Reduce `external_volume.size_gb` in `infrastructure-config.json`, delete unused volumes in the [Hetzner Console](https://console.hetzner.cloud), or request a limit increase from Hetzner support.

### Support

- [Hetzner Cloud API](https://docs.hetzner.com/cloud/api/)
- [Terraform hcloud provider](https://registry.terraform.io/providers/hetznercloud/hcloud)
