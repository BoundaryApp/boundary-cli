# Vultr Provider Guide

## Overview

Vultr is a cloud provider that offers high-performance SSD cloud servers with global data centers. This guide covers the specific features and considerations for deploying infrastructure on Vultr.

## SSH access

Vultr sets a root password on every instance and shows it in its panel; Terraform also exposes it as the `root_password` output. Hosts built with the `ssh-keys` user-data module don't accept it: SSH takes keys only, and root logs in only with a key (see [USER_DATA_MODULES.md](USER_DATA_MODULES.md#ssh-keys)). The password still works on the Vultr web console, which is the way in if SSH is stopped.

Post-flight checks after `deploy` connect with your SSH key, trying `sudo_username` from `.env.user_data` first, then `root`, then `ubuntu`.

## Prerequisites

A **Vultr API key**, from [Vultr API Settings](https://my.vultr.com/settings/#settingsapi).

### Environment Configuration

Create `.env.vultr` in your project directory:

```bash
# Vultr API credentials (TF_VAR_* also accepted)
vultr_api_key=your_vultr_api_key_here
vultr_region=ewr

# DNS provider (Cloudflare)
cloudflare_api_token=your_cloudflare_api_token_here
cloudflare_zone_id=your_cloudflare_zone_id_here
```

## Deployment

### Basic Deployment

```bash
# Deploy to Vultr in development environment
./boundary-cli deploy dev vultr

# Deploy to Vultr in production
./boundary-cli deploy production vultr
```

### Manual SSH Access

```bash
ssh <sudo_username>@your_instance_ip
```

## Instance Configuration

### Resource Mapping

boundary-cli picks the smallest regular cloud compute plan with at least `compute.vcpus` and `compute.ram_gb`:

| vCPUs | RAM (GB) | Vultr Plan |
|-------|----------|------------|
| 1     | 1        | vc2-1c-1gb |
| 1     | 2        | vc2-1c-2gb |
| 2     | 2        | vc2-2c-2gb |
| 2     | 4        | vc2-2c-4gb |
| 4     | 8        | vc2-4c-8gb |
| 6     | 16       | vc2-6c-16gb |
| 8     | 32       | vc2-8c-32gb |
| 16    | 64       | vc2-16c-64gb |
| 24    | 96       | vc2-24c-96gb |

A size between rows gets the next larger plan, and `deploy` and `preflight` say so: 2 vCPUs with 8 GB RAM gets `vc2-4c-8gb`. A size larger than the last row is an error. Vultr plans can only be upgraded, so set the size you'll keep.

### Available Regions

Vultr offers global data centers. Common regions include:

- `ewr` - New Jersey (US East)
- `lax` - Los Angeles (US West)
- `fra` - Frankfurt (Europe)
- `lhr` - London (Europe)
- `nrt` - Tokyo (Asia)
- `syd` - Sydney (Australia)

### Block storage

`storage.external_volume` creates a Vultr block volume and attaches it to the instance. `block_type` picks the kind:

```json
"storage": {
  "external_volume": { "enabled": true, "size_gb": 150, "mount_directory": "/mnt/data", "block_type": "high_perf" }
}
```

| `block_type` | Storage | Sizes |
|--------------|---------|-------|
| `storage_opt` (default) | HDD | 40 to 40000 GB |
| `high_perf` | NVMe | from 1 GB |

Regions offer one type or both. On 2026-11-03, `mxp` and `syd` offered only `high_perf`, and most other regions only `storage_opt`; `GET /v2/regions` lists them as `block_storage_<type>` in each region's `options`. Before Terraform plans, `deploy` and `migrate` refuse a type the region doesn't offer and a size outside the type's limits. Preflight checks the limits too.

Changing `block_type` on an existing volume replaces it: Terraform destroys the volume and creates an empty one. `deploy` refuses that plan without `--allow-replace`, and `migrate` refuses it. To move data to the other type, copy it off first.

### Editing user_data on a running instance

Vultr replaces the instance when `user_data` changes, which means a new IP and a lost disk. Set `"preserve_instance": true` under `infrastructure.compute` to ignore changes to `user_data`, `os_id`, and `ssh_key_ids` on the existing instance; they then apply only to future rebuilds. `boundary-cli deploy` also refuses to apply any plan that replaces or destroys an instance or volume unless you pass `--allow-replace` (or type the environment name at the prompt). See [CLI_README.md](../CLI_README.md#keeping-long-lived-instances-preserve_instance).

## Troubleshooting

### SSH Connection Issues

1. **Check instance status**:
   ```bash
   # Verify instance is running
   vultr-cli instance list
   ```

2. **Verify SSH keys**:
   ```bash
   # List SSH keys in Vultr account
   vultr-cli ssh-key list
   ```

### Common Issues

#### SSH Connection Fails for Every User

1. Wait for the instance to boot; the sudo user's key is written partway through user_data.
2. Check the Vultr control panel for instance status.
3. Check that the firewall allows port 22.
4. Open the Vultr web console, log in as root with the panel's password, and read `/var/log/cloud-init-output.log`. If the `ssh-keys` module found no key, or sshd didn't apply its key-only settings, user_data stopped there and SSH is off.

## Security Considerations

### SSH Key Management

- SSH keys are automatically managed by the system
- Existing keys are reused when possible
- New keys are created only when needed
- Keys are associated with project and environment

## Best Practices

1. **Monitor instance logs** - Check `/var/log/cloud-init-output.log`
2. **Use appropriate regions** - Choose based on your target audience
3. **Plan resource requirements** - Vultr plans are fixed sizes

## API Limits

Vultr has rate limits on API calls:
- **Default**: 700 requests per minute
- **Configured in Terraform**: `rate_limit = 700`
- **Monitor usage**: Check Vultr dashboard for API usage

## Support

For Vultr-specific issues:
- [Vultr Documentation](https://www.vultr.com/docs/)
- [Vultr API Reference](https://www.vultr.com/api/)
- [Vultr CLI](https://www.vultr.com/docs/vultr-cli/) 