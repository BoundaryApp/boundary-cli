# IP Management

The Boundary Ecosystem CLI includes comprehensive IP management functionality for handling reserved IPs across different cloud providers. This feature was ported from the legacy shell script to the new TypeScript CLI.

## Overview

IP management allows you to:
- List reserved IPs for a provider in a specific region
- Allocate new reserved IPs or reuse available ones
- Release reserved IPs when no longer needed
- Clean up unused reserved IPs to save costs

## Supported Providers

Currently supported:
- **Vultr** - Full support for reserved IP management
- **AWS** - Coming soon (Elastic IPs)
- **GCP** - Coming soon (Static IPs)
- **Azure** - Coming soon (Public IPs)
- **OCI** - Coming soon (Reserved IPs)
- **Scaleway** - Coming soon (IPs)

## CLI Commands

### List Reserved IPs

List all reserved IPs for a provider in a specific region:

```bash
# List Vultr reserved IPs in EWR region
./boundary-cli ip list --provider vultr --region ewr

# List with custom options
./boundary-cli ip list -p vultr -r ewr
```

**Output:**
```
📋 Reserved IPs in region: ewr
────────────────────────────────────────────────────────────────────────────────
ID             IP               Status       Project        Environment    Created
────────────────────────────────────────────────────────────────────────────────
abc123         192.168.1.100    Available    atlas       dev            1/1/2024
def456         192.168.1.101    Attached     atlas       staging        1/2/2024
────────────────────────────────────────────────────────────────────────────────
Total: 2 reserved IPs
```

### Allocate Reserved IP

Allocate a new reserved IP or reuse an available one:

```bash
# Allocate IP for a project
./boundary-cli ip allocate --provider vultr --region ewr --project atlas --environment dev

# Allocate with custom label
./boundary-cli ip allocate -p vultr -r ewr --project atlas --environment dev --label "web-server"
```

**Output:**
```
✅ Successfully allocated reserved IP:
──────────────────────────────────────────────────
ID: abc123
IP: 192.168.1.100
Region: ewr
Status: Available
Project: atlas
Environment: dev
Label: project:atlas|env:dev
Created: 1/1/2024, 12:00:00 PM
──────────────────────────────────────────────────
```

### Release Reserved IP

Release a reserved IP when no longer needed:

```bash
# Release by IP ID
./boundary-cli ip release abc123 --provider vultr

# Alternative syntax
./boundary-cli ip release abc123 -p vultr
```

**Output:**
```
✅ Successfully released reserved IP: abc123
```

### Cleanup Unused IPs

Clean up unused reserved IPs older than a specified number of days:

```bash
# Dry run cleanup (show what would be deleted)
./boundary-cli ip cleanup --provider vultr --region ewr --dry-run

# Actual cleanup (default 7 days)
./boundary-cli ip cleanup -p vultr -r ewr

# Custom age threshold
./boundary-cli ip cleanup -p vultr -r ewr --max-age-days 14
```

**Output (Dry Run):**
```
✅ Would delete 2 unused reserved IPs (dry run)
```

**Output (Actual Cleanup):**
```
✅ Deleted 2 unused reserved IPs
Deleted IPs:
  - 192.168.1.100
  - 192.168.1.101
```

## Integration with Deploy Command

The IP management functionality is integrated into the deploy command, allowing automatic IP allocation during deployment:

```bash
# Deploy with automatic IP allocation
./boundary-cli deploy dev vultr --allocate-reserved-ip --region ewr

# Deploy with IP allocation and other options
./boundary-cli deploy dev vultr \
  --allocate-reserved-ip \
  --region ewr \
  --user-data startup-script \
  --force
```

### IP Allocation During Deployment

When using `--allocate-reserved-ip`:

1. **Pre-allocation Check**: The system first checks for available IPs that match the project/environment
2. **Reuse Available IP**: If an unused IP is found, it will be reused
3. **Create New IP**: If no available IP is found, a new reserved IP is created
4. **Label Management**: IPs are automatically labeled with project and environment information
5. **Integration**: The allocated IP information is available for the deployment process

## Provider-Specific Configuration

### Vultr

**Requirements:**
- Vultr CLI installed: `curl -L https://github.com/vultr/vultr-cli/releases/latest/download/vultr-cli_linux_amd64.tar.gz | tar xz && sudo mv vultr-cli /usr/local/bin/`
- API key set: `export TF_VAR_vultr_api_key='your-api-key'`

**Features:**
- Automatic IP reuse based on project/environment labels
- Smart labeling system: `project:atlas|env:dev`
- Region-specific IP management
- Cost optimization through cleanup operations

### AWS (Coming Soon)

**Planned Features:**
- Elastic IP allocation and management
- AWS CLI integration
- Cross-region IP management
- Cost tracking and optimization

### GCP (Coming Soon)

**Planned Features:**
- Static IP allocation
- Global and regional IP management
- gcloud CLI integration
- Network tier optimization

## Environment Variables

The IP management system uses the same environment variable hierarchy as the main CLI:

```bash
# Global Vultr credentials
export TF_VAR_vultr_api_key='your-global-vultr-key'

# Workspace credentials
# <workspace>/.env.vultr
TF_VAR_vultr_api_key='your-vultr-key'

# Environment-specific credentials
# <workspace>/.env.dev.vultr
TF_VAR_vultr_api_key='your-dev-vultr-key'
```

## Best Practices

### IP Management Strategy

1. **Use Project/Environment Labels**: Always specify project and environment when allocating IPs
2. **Regular Cleanup**: Run cleanup operations regularly to avoid unnecessary costs
3. **Dry Run First**: Always use `--dry-run` before actual cleanup operations
4. **Monitor Usage**: Keep track of IP usage and costs

### Cost Optimization

1. **Reuse IPs**: The system automatically reuses available IPs when possible
2. **Cleanup Old IPs**: Remove unused IPs older than 7-14 days
3. **Monitor Attached IPs**: Ensure IPs are properly released when instances are destroyed
4. **Use Appropriate Regions**: Allocate IPs in the same region as your instances

### Security Considerations

1. **API Key Management**: Store API keys securely using environment variables
2. **Access Control**: Limit API key permissions to necessary operations
3. **Audit Trail**: Monitor IP allocation and release activities
4. **Cleanup Verification**: Verify cleanup operations to ensure no active IPs are accidentally removed

## Troubleshooting

### Common Issues

**"Vultr CLI is required but not installed"**
```bash
# Install Vultr CLI
curl -L https://github.com/vultr/vultr-cli/releases/latest/download/vultr-cli_linux_amd64.tar.gz | tar xz
sudo mv vultr-cli /usr/local/bin/
```

**"TF_VAR_vultr_api_key environment variable not set"**
```bash
# Set API key
export TF_VAR_vultr_api_key='your-api-key'
```

**"Region is required for IP operations"**
```bash
# Specify region
./boundary-cli ip list --provider vultr --region ewr
```

### Debug Mode

Enable debug mode for detailed logging:

```bash
# Enable debug mode
./boundary-cli --debug ip list --provider vultr --region ewr

# Enable verbose output
./boundary-cli --verbose ip allocate --provider vultr --region ewr --project atlas --environment dev
```

## Migration from Shell Script

If you were using the legacy shell script, here are the equivalent commands:

**Legacy Shell Script:**
```bash
./scripts-archive/ip-management.sh list --provider vultr --region ewr
./scripts-archive/ip-management.sh allocate --provider vultr --region ewr --project atlas --environment dev
./scripts-archive/ip-management.sh release --provider vultr --ip-id abc123
./scripts-archive/ip-management.sh cleanup --provider vultr --dry-run
```

**New TypeScript CLI:**
```bash
./boundary-cli ip list --provider vultr --region ewr
./boundary-cli ip allocate --provider vultr --region ewr --project atlas --environment dev
./boundary-cli ip release abc123 --provider vultr
./boundary-cli ip cleanup --provider vultr --region ewr --dry-run
```

## Future Enhancements

- **Multi-provider Support**: Full support for AWS, GCP, Azure, OCI, and Scaleway
- **IP Pool Management**: Manage pools of IPs for different purposes
- **Cost Analytics**: Track and analyze IP costs across providers
- **Automated Cleanup**: Scheduled cleanup operations
- **IP Migration**: Move IPs between regions or providers
- **Integration with Monitoring**: Alert on unused or expensive IPs 