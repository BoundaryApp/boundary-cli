# Centralized Provider Versions
# This file defines all provider versions used across the project
# Update versions here to ensure consistency across all modules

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
    scaleway = {
      source  = "scaleway/scaleway"
      version = "2.93.0"
    }
    vultr = {
      source  = "vultr/vultr"
      version = "2.26.0"
    }
    digitalocean = {
      source  = "digitalocean/digitalocean"
      version = "2.36.0"
    }
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "1.60.1"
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