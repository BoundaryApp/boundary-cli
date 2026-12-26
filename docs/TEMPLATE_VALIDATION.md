# Template Variable Validation

The Boundary Ecosystem CLI now includes comprehensive template variable validation for `user_data.tftpl` files. This feature ensures that all variables referenced in your startup scripts are available before deployment.

## Overview

Template variable validation checks if all `${variable_name}` patterns in your `user_data.tftpl` files have corresponding values from various sources:

- **Built-in variables**: `project_name`, `environment`, `cloud_provider`
- **Environment variables**: `TF_VAR_*` variables
- **Environment files**: `.env.user_data`, `.env` files at multiple levels
- **Terraform variables**: Variables defined in your Terraform configuration

## Usage

### Preflight Checks

Template validation is automatically included in preflight checks:

```bash
# Run preflight checks including template validation
./boundary-cli preflight vultr -p example.com -e production

# With verbose output to see all variable sources
./boundary-cli preflight vultr -p example.com -e production --verbose
```

### Deployment Validation

Template validation runs automatically during deployment:

```bash
# Deploy with automatic template validation
./boundary-cli deploy production vultr

# If validation fails, deployment will stop with clear error messages
```

### Standalone Validation

You can also run template validation independently:

```bash
# Validate template variables for a specific project
./boundary-cli validate -p example.com -e production --provider vultr

# Validate with custom user data script
./boundary-cli validate -p example.com -e production --user-data custom_script
```

## Variable Sources

The validation system collects variables from these sources, all in the workspace root:

1. **Built-in variables**: `project_name`, `environment`, `cloud_provider`
2. **Environment variables**: `TF_VAR_*` variables
3. **`.env.user_data`**: the first of `.env.user_data.<environment>`, its alias (`prod` ↔ `production`, `stage` ↔ `staging`, `dev` ↔ `development`), or `.env.user_data`
4. **Environment-specific `.env`**: `.env.<environment>`
5. **Root-level `.env`**: `.env`

See [ENV_MANAGEMENT.md](./ENV_MANAGEMENT.md) for the full `.env` layout.

## Example Configuration

### user_data.tftpl
```bash
#!/bin/bash
echo "Deploying ${project_name} to ${cloud_provider} in ${environment}"

# Create user
sudo adduser --disabled-password --gecos "" ${sudo_username}
echo "${sudo_username}:${sudo_password}" | sudo chpasswd

# Setup SSH
echo "${ssh_public_key}" >> /home/${sudo_username}/.ssh/authorized_keys

# Clone repository (hand-written template example)
# Prefer the github-clone user-data module for new projects; see USER_DATA_MODULES.md.
# Canonical vars: github_repo_url (full HTTPS URL), app_dir_path, github_access_token
# Legacy hand-written templates may still use repo_path=github.com/org/repo.git (no scheme)
git clone "https://x-access-token:${github_access_token}@${repo_path}" "/home/${sudo_username}/${app_dir_path}"
```

### .env.user_data
```bash
# User credentials
sudo_username=admin
sudo_password=secure_password_here

# SSH configuration
ssh_public_key=ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ... your_ssh_key_here

# GitHub access (leave github_access_token empty for public repos)
github_access_token=ghp_your_github_token_here
# Hand-written templates often use host/path without scheme:
repo_path=github.com/your-org/your-repo.git
app_dir_path=app
# With the github-clone module, prefer full URL via options or:
# github_repo_url=https://github.com/your-org/your-repo.git
```

## Validation Output

### Successful Validation
```
🔍 Template Variable Validation for example.com/production

✅ All template variables are available

📋 Template Variables Found (8):
  ✓ project_name (line 2)
  ✓ cloud_provider (line 2)
  ✓ environment (line 2)
  ✓ sudo_username (line 5)
  ✓ sudo_password (line 6)
  ✓ ssh_public_key (line 9)
  ✓ github_access_token (line 12)
  ✓ repo_path (line 13)
  ✓ app_dir_path (line 14)

📁 Available Variables (8):
  built_in:
    project_name = example.com
    environment = production
    cloud_provider = vultr
  env_file (.env.user_data):
    sudo_username = admin
    sudo_password = secure_password_here
    ssh_public_key = ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ... your_ssh_key_here
    github_access_token = ghp_your_github_token_here
    repo_path = github.com/your-org/your-repo.git
    app_dir_path = app
```

### Failed Validation
```
🔍 Template Variable Validation for example.com/production

❌ Template validation failed

📋 Template Variables Found (8):
  ✓ project_name (line 2)
  ✓ cloud_provider (line 2)
  ✓ environment (line 2)
  ✗ sudo_username (line 5)
  ✗ sudo_password (line 6)
  ✗ ssh_public_key (line 9)
  ✗ github_access_token (line 12)
  ✗ repo_path (line 13)
  ✗ app_dir_path (line 14)

❌ Missing Variables (6):
  - sudo_username
  - sudo_password
  - ssh_public_key
  - github_access_token
  - repo_path
  - app_dir_path

📁 Available Variables (3):
  built_in:
    project_name = example.com
    environment = production
    cloud_provider = vultr

❌ Errors (1):
  - Missing 6 template variable(s): sudo_username, sudo_password, ssh_public_key, github_access_token, repo_path, app_dir_path
```

## Warnings

The validation system provides warnings for potential issues:

### Empty Values
```
⚠️  Warnings (1):
  - Variable 'api_token' is defined but has empty value (source: env_file in .env.user_data)
```

### Placeholder Values
```
⚠️  Warnings (1):
  - Variable 'api_token' may contain placeholder value: "your_api_key_here"
```

## Shell Variable Filtering

The validation system automatically filters out shell variables that are defined within the script itself:

**Filtered Variables:**
- `SSH_KEYS`, `ROOT_KEYS`, `UBUNTU_KEYS`, `USER_KEYS`, `KEY_COUNT`
- `WORKING_DIR`, `DOCKER_COMPOSE_INSTALLED`
- Variables starting with `_`
- Variables containing `_DIR`, `_FILE`, `_PATH`

**Example:**
```bash
#!/bin/bash
SSH_KEYS=""  # This is filtered out
ROOT_KEYS="" # This is filtered out
echo "Project: ${project_name}"  # This is validated
echo "SSH Keys: ${SSH_KEYS}"     # This is filtered out
```

## Best Practices

### 1. Use .env.user_data for Template Variables
Create a `.env.user_data` file (or `.env.user_data.<environment>`) in the workspace root for template-specific variables:

```bash
# .env.user_data.production
sudo_username=admin
sudo_password=secure_password
ssh_public_key=ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ...
```

### 2. Use Environment Variables for Credentials
For sensitive data, use environment variables:

```bash
export TF_VAR_github_access_token=ghp_your_token_here
export TF_VAR_ssh_public_key=ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ...
```

### 3. Validate Before Deployment
Always run validation before deployment:

```bash
# Quick validation
./boundary-cli validate -p myproject -e production

# Full preflight check
./boundary-cli preflight vultr -p myproject -e production
```

### 4. Use Descriptive Variable Names
Use clear, descriptive variable names in your templates:

```bash
# Good
echo "Deploying ${project_name} to ${cloud_provider}"

# Avoid
echo "Deploying ${p} to ${cp}"
```

## Troubleshooting

### Missing Variables
If validation reports missing variables:

1. **Check variable sources**: Ensure variables are defined in one of the supported sources
2. **Check file paths**: Verify `.env.user_data` files exist in the correct location
3. **Check environment variables**: Ensure `TF_VAR_*` variables are set
4. **Check variable names**: Ensure variable names match exactly (case-sensitive)

### False Positives
If validation reports shell variables as missing:

1. **Add to filter**: Update the `isShellVariable()` method in `TemplateValidator`
2. **Use different naming**: Avoid variable names that match shell patterns
3. **Document variables**: Add comments explaining shell variable usage

### Performance
For large templates with many variables:

1. **Use specific validation**: Run validation only when needed
2. **Cache results**: Template validation results are not cached, run only before deployment
3. **Optimize templates**: Reduce the number of template variables where possible

## Integration

Template validation is integrated into:

- **Preflight checks**: Automatic validation before deployment
- **Deployment process**: Validation stops deployment if variables are missing
- **Standalone validation**: Independent validation command
- **CI/CD pipelines**: Can be used in automated testing

## API Reference

### TemplateValidator Class

```typescript
class TemplateValidator {
  constructor(projectRoot?: string)
  
  async validateUserDataTemplate(
    project: string,
    environment: string,
    provider: string,
    userDataScript?: string
  ): Promise<TemplateValidationResult>
  
  printValidationResults(
    result: TemplateValidationResult,
    project: string,
    environment: string
  ): void
}
```

### TemplateValidationResult Interface

```typescript
interface TemplateValidationResult {
  isValid: boolean
  variables: TemplateVariable[]
  sources: VariableSource[]
  missing: string[]
  warnings: string[]
  errors: string[]
}
```

This validation system ensures that your deployments will have all required variables available, preventing runtime errors and improving the reliability of your infrastructure deployments.
