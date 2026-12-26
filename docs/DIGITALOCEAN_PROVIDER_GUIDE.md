# DigitalOcean Provider Guide

## Overview

This guide covers the setup and configuration of DigitalOcean as a cloud provider in the Boundary Ecosystem infrastructure management platform.

## Prerequisites

1. **DigitalOcean Account**: Create an account at [digitalocean.com](https://digitalocean.com)
2. **API Token**: Generate a DigitalOcean API token with read/write permissions
3. **SSH Key**: Have an SSH public key ready for server access

## Configuration

### Environment Variables

Set the following environment variables for DigitalOcean:

```bash
# Required (TF_VAR_* and DIGITALOCEAN_TOKEN also accepted)
digitalocean_token=your_api_token_here
digitalocean_region=nyc1

# Optional (for DNS management)
cloudflare_api_token=your_cloudflare_token
cloudflare_zone_id=your_zone_id
```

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
      "startup_script": "#!/bin/bash\necho 'DigitalOcean deployment complete'"
    }
  }
}
```

### Editing user_data on a running instance

DigitalOcean replaces the instance when `user_data` changes, which means a new IP and a lost disk. Set `"preserve_instance": true` under `infrastructure.compute` to ignore changes to `user_data`, `image`, and `ssh_keys` on the existing instance; they then apply only to future rebuilds. `boundary-cli deploy` also refuses to apply any plan that replaces or destroys an instance or volume unless you pass `--allow-replace` (or type the environment name at the prompt). See [CLI_README.md](../CLI_README.md#keeping-long-lived-instances-preserve_instance).

### Droplets and volumes created elsewhere

A droplet and volume that another tool created can be brought into an environment with `boundary-cli import-state <environment> digitalocean -m mapping.json`, mapping `digitalocean_droplet.instance` to the droplet ID and `digitalocean_volume.volume[0]` to the volume ID. The plan after the import replaces whatever Boundary would create differently, so describe the existing resources in `infra.json`:

| Field | Default | Effect |
|-------|---------|--------|
| `compute.ipv6` | `false` | Sets `ipv6 = true` on the droplet. Changing it replaces the droplet. |
| `compute.monitoring` | `false` | Sets `monitoring = true` on the droplet. Changing it replaces the droplet. |
| `storage.external_volume.name` | `<project><environment>volume`, without dots or hyphens | The volume's name: lowercase letters, digits and hyphens, starting with a letter. Changing it replaces the volume. |
| `storage.external_volume.description` | `Volume for <project>-<environment>` | Changing it replaces the volume. |

With `compute.preserve_instance`, the volume also ignores `initial_filesystem_type` and `initial_filesystem_label`, which only apply when a volume is created and which an imported volume doesn't have.

`digitalocean_volume_attachment` can't be imported. The plan shows it as created; applying it doesn't call the attach action when the volume is already attached to that droplet. Tags differing from Boundary's (`<project>`, `<environment>`) are updated in place.

## CLI Usage

### Deploy to DigitalOcean

```bash
# Deploy to development environment
./boundary-cli deploy dev digitalocean

# Deploy to production with dry run
./boundary-cli deploy production digitalocean --dry-run

# Deploy with custom user data script
./boundary-cli deploy dev digitalocean --user-data custom_script
```

### Validate Configuration

```bash
# Validate DigitalOcean configuration
./boundary-cli validate --provider digitalocean

# Validate with project-specific settings
./boundary-cli validate --provider digitalocean --project myproject --environment dev
```

### Preflight Checks

```bash
# Run comprehensive preflight checks
./boundary-cli preflight digitalocean --project myproject --environment dev

# Run with interactive credential setup
./boundary-cli preflight digitalocean --interactive
```

## DigitalOcean Resources

### Droplet Sizes

The system automatically maps your vCPU and RAM requirements to appropriate DigitalOcean droplet sizes:

| vCPUs | RAM (GB) | Droplet Size |
|-------|----------|--------------|
| 1     | 1        | s-1vcpu-1gb |
| 1     | 2        | s-1vcpu-2gb |
| 2     | 2        | s-2vcpu-2gb |
| 2     | 4        | s-2vcpu-4gb |
| 2     | 8        | s-2vcpu-8gb |
| 4     | 4        | s-4vcpu-4gb |
| 4     | 8        | s-4vcpu-8gb |
| 6     | 8        | s-6vcpu-8gb |
| 8     | 16       | s-8vcpu-16gb |

### Available Regions

DigitalOcean regions available for deployment:

- **North America**: nyc1, nyc3, sfo2, sfo3, tor1
- **Europe**: ams2, ams3, fra1, lon1, par1
- **Asia**: blr1, sgp1, tok1
- **Australia**: syd1

### Block Storage

- **Size Range**: 1GB to 16TB
- **Type**: SSD-based block storage
- **Attachment**: Automatically attached to droplets
- **Mounting**: Automatically mounted to specified directory

## Security Features

### SSH Key Management
- Automatic SSH key creation and management
- Support for existing SSH keys
- Secure key storage and rotation

### Network Security
- Built-in firewall rules
- Private networking support
- Load balancer integration

### Monitoring
- DigitalOcean monitoring integration
- Resource usage tracking
- Alert configuration

## Cost Optimization

### Droplet Selection
- Choose appropriate sizes for your workload
- Use smaller sizes for development environments
- Scale up for production workloads

### Storage Optimization
- Enable external volumes only when needed
- Choose appropriate volume sizes
- Monitor storage usage

### Network Optimization
- Use private networking when possible
- Optimize bandwidth usage
- Monitor data transfer costs

## Troubleshooting

### Common Issues

1. **API Token Issues**
   ```bash
   # Verify token is valid
   curl -H "Authorization: Bearer YOUR_TOKEN" https://api.digitalocean.com/v2/account
   ```

2. **Region Availability**
   ```bash
   # Check available regions
   curl -H "Authorization: Bearer YOUR_TOKEN" https://api.digitalocean.com/v2/regions
   ```

3. **SSH Connection Issues**
   ```bash
   # Test SSH connection
   ssh -o ConnectTimeout=10 -o StrictHostKeyChecking=no root@YOUR_DROPLET_IP
   ```

### Support Resources

- [DigitalOcean API Documentation](https://docs.digitalocean.com/reference/api/)
- [DigitalOcean Community](https://www.digitalocean.com/community)
- [Terraform DigitalOcean Provider](https://registry.terraform.io/providers/digitalocean/digitalocean)

## Best Practices

1. **Resource Planning**: Plan your resource requirements before deployment
2. **Security**: Use strong SSH keys and enable firewall rules
3. **Monitoring**: Set up monitoring and alerting for your droplets
4. **Backup**: Implement regular backup strategies
5. **Cost Management**: Monitor usage and optimize resource allocation 