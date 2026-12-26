# DNS Record Management

The Boundary Ecosystem includes intelligent DNS record management to handle conflicts and ensure proper domain routing during deployments.

## Overview

The DNS management system provides:

- **Automatic conflict detection** before deployment
- **Interactive conflict resolution** with multiple strategies
- **Automatic DNS updates** after successful deployment
- **Manual DNS management** tools for standalone operations
- **Multi-provider support** for popular DNS services

## How It Works

### Domain ownership between environments

Before planning, `boundary-cli deploy` refuses to claim a domain that another deployment already serves. Without this check, a staging deploy that inherits production's `domains` makes Terraform add a **second** A record for the production hostname, and Cloudflare then splits traffic between the two servers.

For every domain in the resolved `networking.domains`, the deploy checks:

1. **Other environments in this workspace.** Any environment with a non-empty Terraform state under `.boundary/<env>/<provider>/` or a `deployed` row in the database counts as deployed. Its claims are the DNS records in its state, the domains recorded when it was deployed, and the domains its own config resolves to (`infra.json` plus `infra.<env>.json`).
2. **Live DNS.** The domain's current Cloudflare A records are compared with this environment's Terraform state. A record that this environment doesn't manage belongs to another environment, to a deploy from another machine, or to something created outside boundary.

If either check finds a match, the deploy stops and lists each domain with its owner and where the claim came from. The usual fix is to give the environment its own domains, for example with a `vars` override (see [ENV_MANAGEMENT.md](./ENV_MANAGEMENT.md#per-environment-config-infraenvjson-and-vars)):

```json
// infra.json:          "domains": ["api.{{vars.domain}}"], "vars": { "domain": "storefront.example" }
// infra.staging.json:  { "vars": { "domain": "staging.storefront.example" } }
```

To share a domain on purpose, for example during a migration, pass `--allow-shared-domains`. `--force` and `--skip-dns-checks` do **not** bypass the check. With `--allow-shared-domains`, the conflict prompt below is skipped for records owned by other deployments, and those records are never removed or repointed.

The live check needs Cloudflare credentials. If it can't run, a real deploy stops; on `--dry-run` it only warns, and `--generate-only` skips it.

`boundary-cli dns update` and `resolve-conflicts` apply the same protection to manual changes. See [DNS_MANAGEMENT_CLI.md](./DNS_MANAGEMENT_CLI.md#safety).

### 1. Pre-Deployment DNS Check

Before deploying infrastructure, the system automatically:

1. Extracts DNS configuration from `terraform.tfvars`
2. Identifies the DNS provider (Cloudflare, Route53, etc.)
3. Retrieves existing A records for target domains
4. Detects conflicts when multiple records point to different IPs
5. Prompts user for resolution strategy if conflicts are found

### 2. Conflict Resolution

When DNS conflicts are detected, users can choose from several strategies:

| Strategy | Description | Use Case |
|----------|-------------|----------|
| `remove_all` | Delete all existing A records | Clean slate deployment |
| `replace_all` | Remove old records, create new ones | Standard deployment |
| `keep_first` | Keep first record, remove duplicates | Preserve primary record |
| `update_all` | Update all records to new IP | Rolling update |
| `exit` | Cancel deployment | Manual intervention needed |

### 3. Post-Deployment DNS Update

After successful deployment:

1. Retrieves the new public IP from Terraform outputs
2. Applies the chosen resolution strategy
3. Updates DNS records to point to the new deployment
4. Provides confirmation of successful updates

## Usage

### Automatic DNS Management (Recommended)

DNS management is automatically integrated into the deployment process:

```bash
# Standard deployment with DNS checks
boundary-cli deploy dev hetzner

# Skip DNS checks if not needed
boundary-cli deploy dev hetzner --skip-dns-checks

# Skip post-flight monitoring but keep DNS updates
boundary-cli deploy dev hetzner --skip-postflight
```

### Manual DNS Management

For standalone DNS operations, use `boundary-cli dns`. It refuses to change records that another environment's Terraform state manages, and asks for confirmation before changing anything. See [DNS_MANAGEMENT_CLI.md](./DNS_MANAGEMENT_CLI.md).

```bash
boundary-cli dns check --provider cloudflare --domains example.com,app.example.com
boundary-cli dns update --provider cloudflare --domains example.com --ip 203.0.113.10
boundary-cli dns resolve-conflicts --provider cloudflare --domains example.com \
  --new-ip 203.0.113.10 --strategy keep_first -e dev
```

## DNS Provider Support

### Cloudflare

**Configuration:**
- Zone ID: 32-character hexadecimal string
- API Token: Requires `Zone:Zone:Read` and `Zone:DNS:Edit` permissions

**Example:**
```bash
# Check Cloudflare DNS records
boundary-cli dns check --provider cloudflare --zone-id a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6 --domains example.com
```

### AWS Route53

**Configuration:**
- Hosted Zone ID: Starts with 'Z' followed by 13 alphanumeric characters
- AWS credentials: Configured via AWS CLI or environment variables

**Example:**
```bash
# Check Route53 DNS records
boundary-cli dns check --provider route53 --hosted-zone-id Z1234567890ABC --domains example.com
```

### Coming Soon

- **GCP Cloud DNS** - Managed zone DNS management
- **Azure DNS** - DNS zone management
- **Scaleway DNS** - Domain-based DNS management
- **Vultr DNS** - Domain-based DNS management

## Configuration

### Credentials Setup

DNS provider credentials are stored in `.credentials/dns/`:

```
.credentials/
└── dns/
    ├── cloudflare-dev-credentials
    ├── cloudflare-staging-credentials
    ├── cloudflare-production-credentials
    ├── route53-dev-credentials
    ├── route53-staging-credentials
    └── route53-production-credentials
```

### Cloudflare Credentials

Create `.credentials/dns/cloudflare-{environment}-credentials`:

```bash
# Cloudflare credentials file
api_token="your-cloudflare-api-token"
zone_id="your-zone-id"
```

### Route53 Credentials

Route53 uses AWS credentials configured via AWS CLI:

```bash
# Configure AWS credentials
aws configure

# Or set environment variables
export AWS_ACCESS_KEY_ID="your-access-key"
export AWS_SECRET_ACCESS_KEY="your-secret-key"
export AWS_DEFAULT_REGION="us-east-1"
```

Create `.credentials/dns/route53-{environment}-credentials`:

```bash
# Route53 credentials file
zone_id="Z1234567890ABC"
```

## Terraform Integration

The DNS management system integrates with Terraform through the `terraform.tfvars` file:

```hcl
# DNS configuration in terraform.tfvars
dns_provider = "cloudflare"
domains = ["example.com", "app.example.com"]
cloudflare_zone_id = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6"
cloudflare_api_token = "your-api-token"
```

### Required Variables

| Variable | Description | Required |
|----------|-------------|----------|
| `dns_provider` | DNS provider type | Yes |
| `domains` | List of domains to manage | Yes |
| `cloudflare_zone_id` | Cloudflare zone ID | For Cloudflare |
| `cloudflare_api_token` | Cloudflare API token | For Cloudflare |
| `aws_route53_zone_id` | Route53 hosted zone ID | For Route53 |

## Error Handling

### Common Issues

1. **Missing Credentials**
   ```
   Error: DNS provider credentials not found
   Solution: Create credentials file in .credentials/dns/
   ```

2. **Invalid Zone ID**
   ```
   Error: Invalid zone ID format
   Solution: Verify zone ID format for your provider
   ```

3. **API Permission Denied**
   ```
   Error: API token lacks required permissions
   Solution: Update API token with DNS:Edit permissions
   ```

4. **Network Connectivity**
   ```
   Error: Failed to connect to DNS provider API
   Solution: Check network connectivity and API endpoints
   ```

### Troubleshooting

**Check DNS Records Manually:**
```bash
# Use dig to verify DNS records
dig example.com A

# Use nslookup for detailed information
nslookup example.com
```

**Verify Credentials:**
```bash
# Test Cloudflare API access
curl -H "Authorization: Bearer YOUR_TOKEN" \
     "https://api.cloudflare.com/client/v4/zones/YOUR_ZONE_ID/dns_records"

# Test AWS Route53 access
aws route53 list-resource-record-sets --hosted-zone-id YOUR_ZONE_ID
```

## Best Practices

### 1. Environment Separation

Use different DNS zones for different environments:

```bash
# Development
dns_provider = "cloudflare"
domains = ["dev.example.com"]
cloudflare_zone_id = "dev-zone-id"

# Staging
dns_provider = "cloudflare"
domains = ["staging.example.com"]
cloudflare_zone_id = "staging-zone-id"

# Production
dns_provider = "cloudflare"
domains = ["example.com", "app.example.com"]
cloudflare_zone_id = "prod-zone-id"
```

### 2. TTL Optimization

Use appropriate TTL values for your deployment strategy:

```bash
# Development - Fast iteration
--ttl 60

# Staging - Reasonable for testing
--ttl 300

# Production - Stable deployment
--ttl 3600
```

### 3. Conflict Resolution Strategy

Choose resolution strategies based on your deployment type:

- **Blue-Green Deployment**: Use `replace_all`
- **Rolling Update**: Use `update_all`
- **Clean Deployment**: Use `remove_all`
- **Preserve Primary**: Use `keep_first`

### 4. Monitoring DNS Changes

Monitor DNS propagation after updates:

```bash
# Check DNS propagation
dig +short example.com A

# Monitor from multiple locations
for location in "8.8.8.8" "1.1.1.1" "208.67.222.222"; do
    echo "Checking from $location:"
    dig @$location example.com A +short
done
```

## Security Considerations

### 1. API Token Security

- Use least-privilege API tokens
- Rotate tokens regularly
- Store tokens securely (not in version control)
- Use environment-specific tokens

### 2. DNS Security

- Enable DNSSEC where supported
- Monitor for unauthorized DNS changes
- Use DNS security features (Cloudflare proxy, etc.)
- Validate domain ownership before changes

### 3. Access Control

- Limit DNS management access to authorized users
- Use separate credentials for different environments
- Audit DNS changes regularly
- Implement change approval workflows for production

## Command Reference

See [DNS_MANAGEMENT_CLI.md](./DNS_MANAGEMENT_CLI.md) for every `boundary-cli dns` subcommand and option.

## Examples

### Complete Deployment with DNS Management

```bash
# DNS ownership and conflict checks run automatically before the plan
boundary-cli deploy production hetzner
```

### Manual DNS Management Workflow

```bash
# 1. Check current DNS state (shows which environment manages each record)
boundary-cli dns check --provider cloudflare --domains example.com

# 2. Resolve conflicts if found (prints the planned changes and asks to confirm)
boundary-cli dns resolve-conflicts --provider cloudflare --domains example.com \
  --new-ip 203.0.113.10 --strategy keep_first

# 3. Verify changes
dig example.com A
```

This DNS management system provides a robust, automated solution for handling DNS conflicts during deployments while maintaining flexibility for manual operations when needed. 