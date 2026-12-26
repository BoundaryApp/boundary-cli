# Oracle Cloud Infrastructure (OCI) Provider Guide

## Overview

The Oracle Cloud Infrastructure (OCI) provider has been successfully added to the boundary-ecosystem project, providing seamless integration with Oracle's cloud platform. This guide covers everything you need to know to use the OCI provider effectively.

## What's New

### ✅ Completed Features

1. **OCI Compute Module Implementation**
   - Full Terraform module for OCI compute instances
   - Latest provider version (7.8.0) support
   - Ubuntu LTS image discovery and management
   - Flexible compute shapes with OCPU and memory configuration
   - SSH key management and security integration
   - Comprehensive resource tagging

2. **Provider Integration**
   - Added to main compute module orchestration
   - Conditional module loading based on `provider_type = "oci"`
   - Consistent variable interface across all providers
   - Standardized output format

3. **Documentation & Examples**
   - Comprehensive README with setup instructions
   - Complete example configurations
   - Cloud-init template for instance initialization
   - Best practices and troubleshooting guide

4. **Testing Infrastructure**
   - Unit tests for OCI provider functionality
   - Integration test framework
   - Test configuration updates
   - Mock OCI client testing

## Quick Start

### 1. Prerequisites

```bash
# Install OCI CLI
curl -L https://raw.githubusercontent.com/oracle/oci-cli/master/scripts/install/install.sh | bash

# Configure OCI authentication
oci setup config

# Set environment variables
export TF_VAR_oci_region="us-ashburn-1"
export TF_VAR_oci_compartment_id="ocid1.compartment.oc1..your-compartment-id"
```

### 2. Basic Usage

```hcl
module "compute" {
  source = "./modules/compute"
  
  provider_type = "oci"
  
  # Core specifications
  ubuntu_version = "24.04"
  vcpus          = 2
  ram_gb         = 8
  disk_gb        = 50
  
  # OCI-specific configuration
  oci_region              = "us-ashburn-1"
  oci_compartment_id      = "ocid1.compartment.oc1..your-compartment-id"
  oci_availability_domain = "Uocm:PHX-AD-1"
  oci_shape               = "VM.Standard.E2.1"
  oci_subnet_id           = "ocid1.subnet.oc1..your-subnet-id"
  
  # Security
  ssh_public_key = file("~/.ssh/id_rsa.pub")
  
  # Resource identification
  project_name = "my-project"
  environment  = "dev"
  tags = {
    Owner       = "devops-team"
    CostCenter  = "engineering"
  }
}
```

### 3. Deploy

```bash
# Initialize Terraform
terraform init

# Plan deployment
terraform plan

# Apply configuration
terraform apply
```

## Key Features

### 🔧 Compute Shapes
- **VM.Standard.E2 Series**: General purpose instances
- **VM.Standard.E3 Series**: Memory optimized instances  
- **VM.Standard.E4 Series**: Compute optimized instances
- **Flexible Shapes**: Custom OCPU and memory combinations

### 🖼️ Image Management
- Automatic Ubuntu LTS image discovery
- Support for Ubuntu 20.04, 22.04, 24.04
- Latest image selection by default
- Shape compatibility validation

### 🔐 Security Features
- SSH key management
- Security list integration
- Network security group support
- Encrypted boot volumes
- IAM policy integration

### 🏷️ Resource Management
- Comprehensive tagging strategy
- Cost tracking and allocation
- Environment-based organization
- Project-based resource grouping

## Configuration Options

### Required Variables

| Variable | Description | Example |
|----------|-------------|---------|
| `oci_region` | OCI region for resources | `"us-ashburn-1"` |
| `oci_compartment_id` | OCI compartment OCID | `"ocid1.compartment.oc1.."` |
| `oci_availability_domain` | Availability domain | `"Uocm:PHX-AD-1"` |
| `oci_shape` | Instance shape | `"VM.Standard.E2.1"` |
| `oci_subnet_id` | Subnet OCID | `"ocid1.subnet.oc1.."` |
| `ssh_public_key` | SSH public key | `"ssh-rsa AAAAB3NzaC1yc2E..."` |

### Optional Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `user_data` | Cloud-init script | `""` |
| `tags` | Resource tags | `{}` |
| `disk_gb` | Boot volume size | `50` |

## Advanced Usage

### High Availability Setup

```hcl
# Primary instance in AD-1
module "primary_compute" {
  source = "./modules/compute"
  
  provider_type = "oci"
  # ... other configuration
  oci_availability_domain = "Uocm:PHX-AD-1"
  tags = {
    HA_Group = "primary"
  }
}

# Secondary instance in AD-2  
module "secondary_compute" {
  source = "./modules/compute"
  
  provider_type = "oci"
  # ... other configuration
  oci_availability_domain = "Uocm:PHX-AD-2"
  tags = {
    HA_Group = "secondary"
  }
}
```

### Production Configuration with User Data

```hcl
module "production_compute" {
  source = "./modules/compute"
  
  provider_type = "oci"
  
  # Core specifications
  ubuntu_version = "24.04"
  vcpus          = 4
  ram_gb         = 16
  disk_gb        = 100
  
  # OCI-specific configuration
  oci_region              = "us-ashburn-1"
  oci_compartment_id      = var.oci_compartment_id
  oci_availability_domain = var.oci_availability_domain
  oci_shape               = "VM.Standard.E2.1"
  oci_subnet_id           = var.oci_subnet_id
  
  # Security
  ssh_public_key = var.ssh_public_key
  
  # User data for instance initialization
  user_data = base64encode(templatefile("${path.module}/templates/cloud-init.yml", {
    hostname = "prod-app-server"
    packages = ["nginx", "docker.io", "prometheus-node-exporter"]
    monitoring_enabled = true
    backup_enabled = true
  }))
  
  # Resource identification
  project_name = "production-app"
  environment  = "production"
  tags = {
    Owner       = "app-team"
    CostCenter  = "revenue"
    Backup      = "daily"
    Monitoring  = "enabled"
  }
}
```

## Best Practices

### 🔒 Security
1. **Use IAM Policies**: Grant minimal required permissions
2. **Network Security**: Use security lists and NSGs
3. **SSH Keys**: Rotate SSH keys regularly
4. **Encryption**: Enable encryption for boot volumes
5. **Access Control**: Use compartment-based access control

### 💰 Cost Optimization
1. **Shape Selection**: Choose appropriate shapes for workload
2. **Reserved Instances**: Use reserved instances for predictable workloads
3. **Auto Scaling**: Implement auto scaling for variable workloads
4. **Tagging**: Use comprehensive tagging for cost tracking
5. **Resource Cleanup**: Implement automated cleanup for dev environments

### 🚀 Performance
1. **Availability Domains**: Distribute instances across ADs
2. **Fault Domains**: Use fault domains for redundancy
3. **Load Balancing**: Use load balancers for traffic distribution
4. **Monitoring**: Enable comprehensive monitoring
5. **Backup Strategy**: Implement automated backup solutions

## Troubleshooting

### Common Issues

#### Authentication Errors
```bash
# Verify OCI CLI configuration
oci setup repair-file-permissions --file ~/.oci/config

# Test authentication
oci iam user get --user-id <user-ocid>
```

#### Image Not Found
```bash
# List available Ubuntu images
oci compute image list --compartment-id <compartment-ocid> --operating-system "Canonical Ubuntu"
```

#### Insufficient Capacity
```bash
# List available shapes
oci compute shape list --compartment-id <compartment-ocid>

# Try different availability domain
oci iam availability-domain list --compartment-id <compartment-ocid>
```

### Debug Commands

```bash
# Check Terraform provider version
terraform version

# Validate configuration
terraform validate

# Show detailed plan
terraform plan -detailed-exitcode

# Check OCI provider logs
export TF_LOG=DEBUG
terraform plan
```

## Testing

### Run Unit Tests
```bash
# Run OCI-specific tests
pytest test/unit/test_oci_compute.py -v

# Run all tests
pytest test/ -v
```

### Run Integration Tests
```bash
# Run OCI integration tests
pytest test/integration/ -m oci -v
```

## Migration from Other Providers

### From AWS
```hcl
# AWS configuration
module "aws_compute" {
  source = "./modules/compute"
  provider_type = "aws"
  # ... AWS-specific variables
}

# OCI equivalent
module "oci_compute" {
  source = "./modules/compute"
  provider_type = "oci"
  # ... OCI-specific variables
}
```

### From GCP
```hcl
# GCP configuration
module "gcp_compute" {
  source = "./modules/compute"
  provider_type = "gcp"
  # ... GCP-specific variables
}

# OCI equivalent
module "oci_compute" {
  source = "./modules/compute"
  provider_type = "oci"
  # ... OCI-specific variables
}
```

## Resources

### Documentation
- [OCI Provider Documentation](https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/terraforminstallation.htm)
- [Terraform OCI Provider](https://registry.terraform.io/providers/oracle/oci/latest)
- [OCI Compute Documentation](https://docs.oracle.com/en-us/iaas/Content/Compute/home.htm)

### Support
- [OCI Forums](https://cloud.oracle.com/forums/)
- [GitHub Issues](https://github.com/oracle/terraform-provider-oci/issues)
- [Oracle Support](https://www.oracle.com/support/)

## Version History

### v1.0.0 (Current)
- ✅ Initial OCI provider implementation
- ✅ Ubuntu LTS support (20.04, 22.04, 24.04)
- ✅ VM.Standard.E2 series support
- ✅ SSH key management
- ✅ Comprehensive documentation
- ✅ Unit and integration tests

### Planned Features
- 🔄 VM.Standard.E3 and E4 series support
- 🔄 Bare metal instance support
- 🔄 GPU instance support
- 🔄 Auto scaling group integration
- 🔄 Load balancer integration
- 🔄 Container engine integration

## Contributing

When contributing to the OCI provider:

1. Follow the existing code style
2. Add appropriate tests
3. Update documentation
4. Test with multiple OCI regions
5. Validate with different Ubuntu versions
6. Follow Oracle's best practices

## License

This OCI provider implementation is part of the boundary-ecosystem project and follows the same licensing terms as the main project. 