# Provider Version Management

## Overview

This project uses a centralized approach to manage provider versions across all modules and environments. All provider versions are defined in a single file (`versions.tf`) at the root level.

## Centralized Version File

The `versions.tf` file contains all provider version definitions:

```hcl
terraform {
  required_version = ">= 1.12.2"
  
  required_providers {
    # Cloud Providers
    aws = {
      source  = "hashicorp/aws"
      version = "6.3.0"
    }
    google = {
      source  = "hashicorp/google"
      version = "6.43.0"
    }
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "4.36.0"
    }
    oci = {
      source  = "oracle/oci"
      version = "7.9.0"
    }
    
    # DNS Providers
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "5.6.0"
    }
    
    # Utility Providers
    external = {
      source  = "hashicorp/external"
      version = "2.3.5"
    }
    local = {
      source  = "hashicorp/local"
      version = "2.5.3"
    }
  }
}
```

## Benefits

1. **Consistency**: All modules use the same provider versions
2. **Maintainability**: Update versions in one place
3. **Security**: Easier to track and update for security patches
4. **Compatibility**: Ensures all modules work with compatible versions

## How It Works

1. The root `versions.tf` file defines all provider versions
2. All modules and environments reference this file
3. Terraform automatically resolves version constraints
4. No duplicate version definitions across the codebase

## Updating Versions

To update a provider version:

1. Edit `versions.tf` at the root level
2. Update the version number for the desired provider
3. Test the change in a development environment
4. Deploy to staging and production

## Version Strategy

- **Exact versions**: Used for stability and reproducibility
- **Security updates**: Apply promptly when available
- **Feature updates**: Test thoroughly before applying
- **Breaking changes**: Plan migration strategy

## Module Structure

All modules now have a simple `providers.tf` file that only contains:

```hcl
# Provider versions are defined in ../../versions.tf
```

This ensures consistency and reduces maintenance overhead. 