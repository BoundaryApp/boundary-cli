# Status Command Documentation

The enhanced status command provides a comprehensive view of infrastructure deployment status by combining information from both the database and filesystem.

## Overview

The status command now shows deployment information from multiple sources:
- **Database records** - Historical deployment data and metadata
- **Filesystem deployments** - Active deployment configurations in `.deployments/` directory
- **Terraform state** - Current infrastructure state

## Command Options

```bash
# Show all projects and environments (including non-deployed)
./boundary-cli status --all

# Filter by project
./boundary-cli status --project atlas

# Filter by provider
./boundary-cli status --provider vultr

# Filter by environment
./boundary-cli status --environment dev

# Show detailed information
./boundary-cli status --all --detailed

# Show only conflicts
./boundary-cli status --conflicts-only
```

## Output Interpretation

### Status Table Columns

| Column | Description |
|--------|-------------|
| **Project** | Project name (e.g., atlas) |
| **Environment** | Environment name (e.g., dev, staging, production) |
| **Provider** | Cloud provider (e.g., vultr, oci, aws) |
| **Status** | Deployment status with visual indicators |
| **Source** | Data source indicator |
| **Files** | Configuration and state file status |
| **IP Address** | Instance IP address (if available) |
| **Region** | Deployment region (if available) |
| **Last Updated** | Last modification timestamp |

### Status Indicators

#### Deployment Status
- ✅ **deployed** - Successfully deployed infrastructure
- 📁 **configured** - Configuration files exist but not fully deployed
- 🔄 **deploying** - Currently in deployment process
- ⏳ **pending** - Waiting to be deployed
- ❌ **failed** - Deployment failed
- 🗑️ **destroyed** - Infrastructure has been destroyed
- ❌ **Not Deployed** - No deployment found

#### Source Indicators
- 🗄️ **Database only** - Deployment record exists in database
- 📁 **Filesystem only** - Deployment files exist in `.deployments/`
- 🔗 **Both** - Deployment exists in both database and filesystem
- ❌ **None** - No deployment found

#### File Status
- 📋✅ **Config + State** - Both configuration files and Terraform state exist
- 📋 **Config only** - Configuration files exist but no Terraform state
- ✅ **State only** - Terraform state exists but missing config files
- ❌ **No files** - No deployment files found

## Example Output

```
📊 Deployment Status Overview
Showing all projects and environments (including non-deployed)

🚀 Infrastructure Status:
╔══════════╤═════════════╤══════════════╤═════════════════╤════════╤═══════╤════════════╤════════╤══════════════╗
║ Project  │ Environment │ Provider     │ Status          │ Source │ Files │ IP Address │ Region │ Last Updated ║
╟──────────┼─────────────┼──────────────┼─────────────────┼────────┼───────┼────────────┼────────┼──────────────╢
║ atlas    │ dev         │ oci          │ ✅ deployed     │ 📁     │ 📋✅  │ N/A        │ N/A    │ N/A          ║
╟──────────┼─────────────┼──────────────┼─────────────────┼────────┼───────┼────────────┼────────┼──────────────╢
║ atlas    │ dev         │ vultr        │ ✅ deployed     │ 📁     │ 📋✅  │ N/A        │ N/A    │ N/A          ║
╟──────────┼─────────────┼──────────────┼─────────────────┼────────┼───────┼────────────┼────────┼──────────────╢
║ atlas    │ production  │ Not Deployed │ ❌ Not Deployed │ ❌     │ ❌    │ N/A        │ N/A    │ N/A          ║
╟──────────┼─────────────┼──────────────┼─────────────────┼────────┼───────┼────────────┼────────┼──────────────╢
║ atlas    │ staging     │ Not Deployed │ ❌ Not Deployed │ ❌     │ ❌    │ N/A        │ N/A    │ N/A          ║
╚══════════╧═════════════╧══════════════╧═════════════════╧════════╧═══════╧════════════╧════════╧══════════════╝

📈 Summary:
  Projects: 1
  Environments: 3
  Total Deployments: 4
  Active Deployments: 2
  Configured (Files Only): 0
  Failed Deployments: 0
  Pending Deployments: 0
  Not Deployed: 2
  DNS Conflicts: 0 (0 resolved)
```

## Use Cases

### 1. Complete Infrastructure Overview
```bash
./boundary-cli status --all
```
Shows all projects, environments, and providers with their current status.

### 2. Project-Specific Status
```bash
./boundary-cli status --project atlas
```
Shows only deployments for the specified project.

### 3. Provider-Specific Status
```bash
./boundary-cli status --provider vultr
```
Shows only deployments for the specified provider across all projects.

### 4. Environment-Specific Status
```bash
./boundary-cli status --environment dev
```
Shows only deployments for the specified environment across all projects.

### 5. Detailed Analysis
```bash
./boundary-cli status --all --detailed
```
Provides more detailed information including DNS conflicts and extended metadata.

## Troubleshooting

### No Deployments Found
If you see "Not Deployed" for environments that should have deployments:

1. **Check `.deployments/` directory**: Ensure deployment files exist
2. **Verify project structure**: Confirm project/environment folders exist
3. **Check database**: Verify deployment records exist in database
4. **Review permissions**: Ensure CLI has read access to deployment directories

### Missing Files
If you see ❌ in the Files column:

1. **Check Terraform files**: Ensure `main.tf`, `variables.tf`, `providers.tf` exist
2. **Check Terraform state**: Look for `.terraform/` directory with contents
3. **Verify deployment path**: Confirm files are in correct project/environment/provider structure

### Inconsistent Status
If database and filesystem show different status:

1. **Database may be outdated**: Run deployment sync or re-deploy
2. **Filesystem may be stale**: Clean up old deployment files
3. **Manual changes**: Check if infrastructure was modified outside the CLI

## Best Practices

1. **Regular Status Checks**: Use `./boundary-cli status --all` regularly to monitor infrastructure
2. **Before Deployments**: Check status before deploying to avoid conflicts
3. **After Changes**: Verify status after infrastructure modifications
4. **Cleanup**: Use status to identify orphaned deployments for cleanup
5. **Documentation**: Use status output to document current infrastructure state 