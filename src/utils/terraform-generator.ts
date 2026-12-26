import fs from 'fs-extra';
import path from 'path';
import zlib from 'zlib';
import sshpk from 'sshpk';
import type { Provider } from '../types';
import { getBundledVersionsTfPath } from './paths';
import { vultrPlanFor } from './vultr-plans';
import { vultrBlockType } from './vultr-block-storage';
import { digitalOceanSize, hetznerServerType, scalewayServerType } from './instance-types';

export interface TerraformGeneratorOptions {
  project: string;
  provider: Provider;
  environment: string;
  workingDir: string;
  infrastructureConfig: any;
  userDataScript?: string | undefined;
  dryRun?: boolean;
  /**
   * Vultr only: id of the account SSH key matching `access.ssh_public_key` (from
   * findVultrSshKeyId), or null when the account has none and Terraform should create it.
   * Left undefined, the template looks the key up with the `vultr_ssh_key` data source, which
   * fails plan when the key isn't in the account.
   */
  vultrSshKeyId?: string | null;
  /**
   * Scaleway only: id of the enabled project SSH key matching `access.ssh_public_key` (from
   * findScalewaySshKeyId). A string means the key exists and Terraform creates none; null or
   * undefined means Terraform creates it.
   */
  scalewaySshKeyId?: string | null;
}

/** Scaleway Marketplace image labels by Ubuntu release. */
const SCALEWAY_UBUNTU_LABELS: Record<string, string> = {
  '22.04': 'ubuntu_jammy',
  '24.04': 'ubuntu_noble',
  '26.04': 'ubuntu_resolute',
};

/** The Marketplace label for an Ubuntu release; throws for a release Scaleway has no label for. */
export function scalewayImageLabel(ubuntuVersion: string): string {
  const label = SCALEWAY_UBUNTU_LABELS[ubuntuVersion];
  if (!label) {
    throw new Error(
      `Ubuntu ${ubuntuVersion} has no Scaleway image label. Use one of: ${Object.keys(SCALEWAY_UBUNTU_LABELS).join(', ')}.`
    );
  }
  return label;
}

export class TerraformGenerator {
  private readonly providerTemplates: Record<Provider, any> = {
    aws: this.getAWSTemplate.bind(this),
    gcp: this.getGCPTemplate.bind(this),
    azure: this.getAzureTemplate.bind(this),
    oci: this.getOCITemplate.bind(this),
    scaleway: this.getScalewayTemplate.bind(this),
    vultr: this.getVultrTemplate.bind(this),
    digitalocean: this.getDigitalOceanTemplate.bind(this),
    hetzner: this.getHetznerTemplate.bind(this)
  };

  async generateTerraformConfig(options: TerraformGeneratorOptions): Promise<void> {
    const { project, provider, environment, workingDir, infrastructureConfig, userDataScript } = options;

    // Ensure working directory exists
    await fs.ensureDir(workingDir);

    // Write user data script to file if it exists
    if (infrastructureConfig?.initialization?.startup_script) {
      const script = infrastructureConfig.initialization.startup_script;
      const userDataPath = path.join(workingDir, 'user_data.sh');
      await fs.writeFile(userDataPath, script);

      // Hetzner has a 32KB user_data limit; cloud-init supports gzip-compressed input
      if (provider === 'hetzner') {
        const gzipped = zlib.gzipSync(Buffer.from(script, 'utf8'));
        await fs.writeFile(path.join(workingDir, 'user_data.sh.gz'), gzipped);
      }
    }

    // Generate main.tf
    const mainTf = this.generateMainTf(options);
    await fs.writeFile(path.join(workingDir, 'main.tf'), mainTf);

    // Generate variables.tf
    const variablesTf = this.generateVariablesTf(options);
    await fs.writeFile(path.join(workingDir, 'variables.tf'), variablesTf);

    // Generate providers.tf
    const providersTf = this.generateProvidersTf(options);
    await fs.writeFile(path.join(workingDir, 'providers.tf'), providersTf);

    // Generate outputs.tf
    const outputsTf = this.generateOutputsTf(options);
    await fs.writeFile(path.join(workingDir, 'outputs.tf'), outputsTf);

    // Copy bundled versions.tf (package root or dist/)
    const rootVersionsFile = getBundledVersionsTfPath();
    if (rootVersionsFile) {
      await fs.copy(rootVersionsFile, path.join(workingDir, 'versions.tf'));
    }

    // Explicit local backend — same state path as Terraform's default, but required so
    // deploy / import-state / dry-run always match .terraform backend metadata (avoids
    // "Backend configuration changed" and plan errors about unsetting backend "local").
    const backendTf = this.generateLocalBackendTf();
    await fs.writeFile(path.join(workingDir, 'backend.tf'), backendTf);
  }

  private generateLocalBackendTf(): string {
    return `# Local backend — resource state file (terraform import / apply writes here):
#   ./terraform.tfstate   ← use this path; \`terraform state list\` reads it.
# Terraform also creates ./.terraform/terraform.tfstate with *backend metadata only* (not resource instances).
# Do not point tools at .terraform/terraform.tfstate expecting full state.
terraform {
  backend "local" {
    path = "terraform.tfstate"
  }
}`;
  }

  private generateMainTf(options: TerraformGeneratorOptions): string {
    const { project, provider, environment, infrastructureConfig, userDataScript, vultrSshKeyId, scalewaySshKeyId } = options;

    const template = this.providerTemplates[provider];
    if (!template) {
      throw new Error(`Unsupported provider: ${provider}`);
    }

    return template({
      project,
      provider,
      environment,
      infrastructureConfig,
      userDataScript,
      vultrSshKeyId,
      scalewaySshKeyId
    });
  }

  private generateVariablesTf(options: TerraformGeneratorOptions): string {
    const { project, provider, environment, infrastructureConfig } = options;

    // Create a copy of the infrastructure config
    const configCopy = JSON.parse(JSON.stringify(infrastructureConfig));
    
    // Remove CLI-only objects (startup script / lifecycle / email are not Terraform vars)
    if (configCopy.initialization) {
      delete configCopy.initialization;
    }
    if (configCopy.lifecycle) {
      delete configCopy.lifecycle;
    }
    if (configCopy.email) {
      delete configCopy.email;
    }

    // Ensure storage section exists with defaults if not provided
    if (!configCopy.storage) {
      configCopy.storage = {
        external_volume: {
          enabled: false,
          size_gb: 50,
          mount_directory: `/mnt/${project}_volume`
        }
      };
    }
    if (!configCopy.storage.external_volume) {
      configCopy.storage.external_volume = {
        enabled: false,
        size_gb: 50,
        mount_directory: `/mnt/${project}_volume`
      };
    }
    if (!configCopy.storage.object_storage) {
      configCopy.storage.object_storage = { enabled: false };
    }

    if (configCopy.compute && configCopy.compute.ignore_import_drift === undefined) {
      configCopy.compute.ignore_import_drift = false;
    }

    return `# Variables for ${project} (${environment}) on ${provider}

variable "project_name" {
  description = "Project name"
  type        = string
  default     = "${project}"
}

variable "environment" {
  description = "Environment name"
  type        = string
  default     = "${environment}"
}

variable "cloud_provider" {
  description = "Cloud provider"
  type        = string
  default     = "${provider}"
}

variable "infrastructure" {
  description = "Infrastructure configuration"
  type = object({
    compute = object({
      ubuntu_version         = string
      vcpus                  = number
      ram_gb                 = number
      disk_gb                = number
      oci_shape              = optional(string)
      ignore_import_drift    = optional(bool)
      preserve_instance      = optional(bool)
      grow_disk              = optional(bool)
      ipv6                   = optional(bool)
      monitoring             = optional(bool)
    })
    storage = optional(object({
      external_volume = object({
        enabled         = bool
        size_gb         = number
        mount_directory = string
        block_type      = optional(string)
        name            = optional(string)
        description     = optional(string)
      })
      object_storage = optional(object({
        enabled = bool
        bucket  = optional(string)
      }))
    }))
    access = object({
      ssh_public_key = string
    })
    networking = object({
      domains = list(string)
    })
  })
  default = ${JSON.stringify(configCopy, null, 2)}
}

${this.getProviderSpecificVariables(provider)}
`;
  }

  private generateProvidersTf(options: TerraformGeneratorOptions): string {
    const { provider, infrastructureConfig } = options;
    return this.getProviderConfiguration(provider, infrastructureConfig);
  }

  private generateOutputsTf(options: TerraformGeneratorOptions): string {
    const { provider, infrastructureConfig } = options;
    return this.getProviderOutputs(provider, infrastructureConfig);
  }

  private getProviderSpecificVariables(provider: Provider): string {
    switch (provider) {
      case 'oci':
        return `
variable "tenancy_ocid" {
  description = "OCI Tenancy OCID"
  type        = string
}

variable "user_ocid" {
  description = "OCI User OCID"
  type        = string
}

variable "fingerprint" {
  description = "OCI Fingerprint"
  type        = string
}

variable "private_key_path" {
  description = "OCI Private Key Path"
  type        = string
}

variable "oci_region" {
  description = "OCI Region"
  type        = string
}

variable "oci_compartment_id" {
  description = "OCI Compartment ID"
  type        = string
}

variable "oci_availability_domain" {
  description = "OCI Availability Domain"
  type        = string
}

variable "oci_subnet_id" {
  description = "OCI Subnet ID"
  type        = string
}

variable "oci_vcn_id" {
  description = "OCI VCN ID"
  type        = string
}

variable "oci_security_list_id" {
  description = "OCI Security List ID"
  type        = string
}

${this.getCloudflareVariables()}`;
      case 'scaleway':
        return `
variable "scaleway_region" {
  description = "Scaleway Region"
  type        = string
}

variable "scaleway_project_id" {
  description = "Scaleway Project ID"
  type        = string
}

variable "scaleway_access_key" {
  description = "Scaleway Access Key"
  type        = string
}

variable "scaleway_secret_key" {
  description = "Scaleway Secret Key"
  type        = string
}

variable "scaleway_organization_id" {
  description = "Scaleway Organization ID"
  type        = string
}

variable "scaleway_zone" {
  description = "Scaleway Zone (deploy passes scaleway_zone, or <scaleway_region>-1 when unset)"
  type        = string
}

${this.getCloudflareVariables()}`;
      case 'vultr':
        return `
variable "vultr_region" {
  description = "Vultr Region"
  type        = string
}

variable "vultr_api_key" {
  description = "Vultr API Key"
  type        = string
}

${this.getCloudflareVariables()}`;
      case 'hetzner':
        return `
variable "hcloud_token" {
  description = "Hetzner Cloud API Token"
  type        = string
}

variable "hetzner_location" {
  description = "Hetzner Cloud Location"
  type        = string
}

variable "object_storage_s3_endpoint" {
  description = "Optional full S3 API URL override. If empty, endpoint is derived from object_storage_location (https://<location>.your-objectstorage.com)"
  type        = string
  default     = ""
}

variable "object_storage_location" {
  description = "Hetzner Object Storage location slug (e.g. fsn1, nbg1, hel1). Used to build the S3 endpoint when object_storage_s3_endpoint is not set"
  type        = string
  default     = ""
}

variable "object_storage_region" {
  description = "Region string for the S3-compatible provider (often required; use a placeholder if your endpoint is custom, e.g. eu-central-1)"
  type        = string
  default     = "eu-central-1"
}

variable "object_storage_access_key" {
  description = "S3-compatible access key for object storage (Hetzner Object Storage credentials)"
  type        = string
  sensitive   = true
  default     = ""
}

variable "object_storage_secret_key" {
  description = "S3-compatible secret key for object storage"
  type        = string
  sensitive   = true
  default     = ""
}

${this.getCloudflareVariables()}`;
      case 'digitalocean':
        return `
variable "digitalocean_token" {
  description = "DigitalOcean API Token"
  type        = string
}

variable "digitalocean_region" {
  description = "DigitalOcean Region"
  type        = string
}

${this.getCloudflareVariables()}`;
      default:
        return '';
    }
  }

  /**
   * Cloudflare variables default to "" so a project with no domains plans without Cloudflare
   * credentials. With domains, the provider block below passes the value through and
   * Cloudflare's own validation rejects an empty or placeholder token.
   */
  private getCloudflareVariables(): string {
    return `variable "cloudflare_api_token" {
  description = "Cloudflare API Token"
  type        = string
  default     = ""
}

variable "cloudflare_zone_id" {
  description = "Cloudflare Zone ID"
  type        = string
  default     = ""
}
`;
  }

  /**
   * Cloudflare provider 5.x rejects tokens that aren't 40 characters during validation, even
   * when no Cloudflare resource is planned. With no domains the token is passed only when it
   * looks real (so records left from removed domains can still be deleted); otherwise null,
   * which skips that validation and leaves the provider unconfigured.
   */
  private getCloudflareProviderBlock(): string {
    return `provider "cloudflare" {
  api_token = length(var.infrastructure.networking.domains) > 0 || length(var.cloudflare_api_token) == 40 ? var.cloudflare_api_token : null
}
`;
  }

  private getProviderConfiguration(provider: Provider, infrastructureConfig?: any): string {
    const objectStorageEnabled = infrastructureConfig?.storage?.object_storage?.enabled === true;

    switch (provider) {
      case 'oci':
        return `
provider "oci" {
  tenancy_ocid = var.tenancy_ocid
  user_ocid    = var.user_ocid
  fingerprint  = var.fingerprint
  private_key_path = var.private_key_path
  region       = var.oci_region
}

${this.getCloudflareProviderBlock()}`;
      case 'scaleway':
        return `
provider "scaleway" {
  access_key      = var.scaleway_access_key
  secret_key      = var.scaleway_secret_key
  organization_id = var.scaleway_organization_id
  project_id      = var.scaleway_project_id
  region          = var.scaleway_region
  zone            = var.scaleway_zone
}

${this.getCloudflareProviderBlock()}`;
      case 'vultr':
        return `
provider "vultr" {
  api_key = var.vultr_api_key
  rate_limit = 700
}

${this.getCloudflareProviderBlock()}`;
      case 'hetzner': {
        const awsObjectStorageBlock = objectStorageEnabled
          ? `
# S3-compatible API for Hetzner Object Storage (not AWS). Credentials and endpoint from terraform.tfvars.
provider "aws" {
  alias = "object_storage"

  region = var.object_storage_region

  access_key = var.object_storage_access_key
  secret_key = var.object_storage_secret_key

  skip_credentials_validation = true
  skip_requesting_account_id    = true
  skip_metadata_api_check     = true

  endpoints {
    s3 = local.object_storage_effective_endpoint
  }

  s3_use_path_style = true
}
`
          : '';
        return `
provider "hcloud" {
  token = var.hcloud_token
}

${this.getCloudflareProviderBlock()}${awsObjectStorageBlock || ''}
`;
      }
      case 'digitalocean':
        return `
provider "digitalocean" {
  token = var.digitalocean_token
}

${this.getCloudflareProviderBlock()}`;
      default:
        return '';
    }
  }

  private getProviderOutputs(provider: Provider, infrastructureConfig?: any): string {
    const objectStorageEnabled = infrastructureConfig?.storage?.object_storage?.enabled === true;
    const objectStorageOutputs =
      provider === 'hetzner' && objectStorageEnabled
        ? `
output "object_storage_bucket_id" {
  description = "Object storage bucket name (S3-compatible)"
  value       = try(aws_s3_bucket.object_storage.id, null)
}

output "object_storage_endpoint" {
  description = "S3-compatible endpoint URL used for this bucket (explicit or derived from object_storage_location)"
  value       = local.object_storage_effective_endpoint != "" ? local.object_storage_effective_endpoint : null
}
`
        : '';

    return `
output "public_ip" {
  description = "Public IP address of the instance"
  value       = ${this.getPublicIpOutput(provider)}
}

output "instance_id" {
  description = "ID of the created instance"
  value       = ${this.getInstanceIdOutput(provider)}
}

output "volume_id" {
  description = "ID of the attached volume (if enabled)"
  value       = var.infrastructure.storage.external_volume.enabled ? ${this.getVolumeIdOutput(provider)} : null
}

${objectStorageOutputs}${this.getRootPasswordOutput(provider)}
`;
  }

  private getPublicIpOutput(provider: Provider): string {
    switch (provider) {
      case 'oci':
        return 'oci_core_instance.instance.public_ip';
      case 'scaleway':
        return 'scaleway_instance_ip.ip.address';
      case 'vultr':
        return 'vultr_instance.instance.main_ip';
      case 'digitalocean':
        return 'digitalocean_droplet.instance.ipv4_address';
      case 'hetzner':
        return 'hcloud_server.instance.ipv4_address';
      default:
        return 'null';
    }
  }

  private getInstanceIdOutput(provider: Provider): string {
    switch (provider) {
      case 'oci':
        return 'oci_core_instance.instance.id';
      case 'scaleway':
        return 'scaleway_instance_server.instance.id';
      case 'vultr':
        return 'vultr_instance.instance.id';
      case 'digitalocean':
        return 'digitalocean_droplet.instance.id';
      case 'hetzner':
        return 'hcloud_server.instance.id';
      default:
        return 'null';
    }
  }

  private getVolumeIdOutput(provider: Provider): string {
    switch (provider) {
      case 'oci':
        return 'oci_core_volume.volume[0].id';
      case 'scaleway':
        return 'scaleway_block_volume.volume[0].id';
      case 'vultr':
        return 'vultr_block_storage.volume[0].id';
      case 'digitalocean':
        return 'digitalocean_volume.volume[0].id';
      case 'hetzner':
        return 'hcloud_volume.volume[0].id';
      default:
        return 'null';
    }
  }

  private getRootPasswordOutput(provider: Provider): string {
    switch (provider) {
      case 'vultr':
        return `
output "root_password" {
  description = "Root password for the Vultr instance (if available)"
  value       = vultr_instance.instance.default_password
  sensitive   = true
}`;
      default:
        return '';
    }
  }

  private getOCITemplate(data: any): string {
    const { project, environment, infrastructureConfig, userDataScript } = data;
    
    return `# OCI Infrastructure for ${project} (${environment})

# Data sources
data "oci_identity_availability_domains" "ads" {
  compartment_id = var.tenancy_ocid
}

# Instance
resource "oci_core_instance" "instance" {
  availability_domain = var.oci_availability_domain
  compartment_id      = var.tenancy_ocid
  display_name        = "${project}-${environment}"
  shape               = var.infrastructure.compute.oci_shape != null ? var.infrastructure.compute.oci_shape : "VM.Standard.A1.Flex"
  
  shape_config {
    ocpus = var.infrastructure.compute.vcpus
    memory_in_gbs = var.infrastructure.compute.ram_gb
  }
  
  create_vnic_details {
    subnet_id = var.oci_subnet_id
    assign_public_ip = true
  }
  
  source_details {
    source_type = "image"
    source_id   = data.oci_core_images.ubuntu.images[0].id
  }
  
  metadata = {
    ssh_authorized_keys = var.infrastructure.access.ssh_public_key
    user_data = base64encode(file("user_data.sh"))
  }
}

# Ubuntu Image
data "oci_core_images" "ubuntu" {
  compartment_id = var.tenancy_ocid
  operating_system = "Canonical Ubuntu"
  operating_system_version = var.infrastructure.compute.ubuntu_version
  state = "AVAILABLE"
  sort_by = "TIMECREATED"
  sort_order = "DESC"
}

# Volume (if enabled)
resource "oci_core_volume" "volume" {
  count = var.infrastructure.storage.external_volume.enabled ? 1 : 0
  
  availability_domain = var.oci_availability_domain
  compartment_id      = var.tenancy_ocid
  display_name        = "${project}-${environment}-volume"
  size_in_gbs         = var.infrastructure.storage.external_volume.size_gb
}

resource "oci_core_volume_attachment" "volume_attachment" {
  count = var.infrastructure.storage.external_volume.enabled ? 1 : 0
  
  attachment_type = "paravirtualized"
  instance_id     = oci_core_instance.instance.id
  volume_id       = oci_core_volume.volume[0].id
}

# DNS Records (only if domains are configured and Cloudflare is configured)
# Note: DNS records will be managed separately via the DNS management system
# resource "cloudflare_record" "dns_records" {
#   for_each = length(var.infrastructure.networking.domains) > 0 ? toset(var.infrastructure.networking.domains) : []
#   
#   zone_id = var.cloudflare_zone_id
#   name    = each.value
#   value   = oci_core_instance.instance.public_ip
#   type    = "A"
#   ttl     = 1
# }
`;
  }

  private getScalewayTemplate(data: any): string {
    const { project, environment, infrastructureConfig, scalewaySshKeyId } = data;
    const serverType = scalewayServerType(infrastructureConfig.compute.vcpus, infrastructureConfig.compute.ram_gb);
    const imageLabel = scalewayImageLabel(String(infrastructureConfig.compute.ubuntu_version));
    const nameBase = this.sanitizeHetznerHostname(`${project}-${environment}`) || 'instance';
    const keyCount = typeof scalewaySshKeyId === 'string' ? 0 : 1;
    const serverLifecycle = this.computeLifecycleBlock(infrastructureConfig, ['image', 'user_data']);

    return `# Scaleway Infrastructure for ${project} (${environment})

# SSH key. Scaleway installs every enabled key in the project on the server at first boot, and
# refuses a second key with the same body, so deploy looks the key up first (count = 0 when found).
resource "scaleway_iam_ssh_key" "main" {
  count      = ${keyCount}
  name       = "${nameBase}-ssh-key"
  public_key = var.infrastructure.access.ssh_public_key
}

# Flexible IP, kept when the server is replaced
resource "scaleway_instance_ip" "ip" {
  zone = var.scaleway_zone
}

# Instance
resource "scaleway_instance_server" "instance" {
  name  = "${nameBase}"
  type  = "${serverType}"
  image = "${imageLabel}"
  zone  = var.scaleway_zone
  ip_id = scaleway_instance_ip.ip.id

  root_volume {
    volume_type = "sbs_volume"
    size_in_gb  = var.infrastructure.compute.disk_gb
  }

  # Scaleway attaches an SBS volume listed here to the running server without a restart.
  additional_volume_ids = var.infrastructure.storage.external_volume.enabled ? [scaleway_block_volume.volume[0].id] : []

  user_data = {
    "cloud-init" = file("user_data.sh")
  }

  tags = ["project:${project}", "environment:${environment}"]

  # A key created here must exist before first boot, when cloud-init installs the project keys.
  depends_on = [scaleway_iam_ssh_key.main]${serverLifecycle}
}

# Volume (if enabled)
resource "scaleway_block_volume" "volume" {
  count = var.infrastructure.storage.external_volume.enabled ? 1 : 0

  name       = "${nameBase}-volume"
  zone       = var.scaleway_zone
  size_in_gb = var.infrastructure.storage.external_volume.size_gb
  iops       = 5000
}

# DNS Records
resource "cloudflare_dns_record" "dns_records" {
  for_each = toset(var.infrastructure.networking.domains)

  zone_id = var.cloudflare_zone_id
  name    = each.value
  content = scaleway_instance_ip.ip.address
  type    = "A"
  ttl     = 1
}
`;
  }

  private getVultrPlan(vcpus: number, ramGb: number): string {
    const plan = vultrPlanFor(vcpus, ramGb);
    if (plan.vcpus !== vcpus || plan.ramGb !== ramGb) {
      console.warn(
        `Vultr has no plan with ${vcpus} vCPUs and ${ramGb} GB RAM; using ${plan.id} (${plan.vcpus} vCPUs, ${plan.ramGb} GB).`
      );
    }
    return plan.id;
  }

  private getDigitalOceanSize(vcpus: number, ramGb: number): string {
    return digitalOceanSize(vcpus, ramGb);
  }

  private getHetznerServerType(vcpus: number, ramGb: number): string {
    return hetznerServerType(vcpus, ramGb);
  }

  /** Compute MD5 fingerprint from SSH public key for reliable cross-provider matching */
  private computeSshKeyFingerprint(infrastructureConfig: any): string {
    try {
      const pubKey = infrastructureConfig?.access?.ssh_public_key?.trim() || '';
      if (pubKey) {
        const key = sshpk.parseKey(pubKey, 'ssh');
        return key.fingerprint('md5').toString();
      }
    } catch {
      // Invalid key; return empty
    }
    return '';
  }

  /**
   * True when the compute instance should be preserved across config edits:
   * `compute.preserve_instance` (preferred) or legacy `compute.ignore_import_drift`.
   */
  private shouldPreserveInstance(infrastructureConfig: any): boolean {
    const compute = infrastructureConfig?.compute;
    return compute?.preserve_instance === true || compute?.ignore_import_drift === true;
  }

  /** `compute.grow_disk`: let a resize also grow the root disk (Hetzner, DigitalOcean). Default false. */
  private shouldGrowDisk(infrastructureConfig: any): boolean {
    return infrastructureConfig?.compute?.grow_disk === true;
  }

  /**
   * Lifecycle block that stops boot-time-only attributes (user_data, image, SSH keys) from
   * forcing replacement of a long-lived instance. Empty string when preservation is off.
   */
  private computeLifecycleBlock(infrastructureConfig: any, ignoreAttrs: string[]): string {
    if (!this.shouldPreserveInstance(infrastructureConfig)) {
      return '';
    }
    return `
  lifecycle {
    # user_data only runs on first boot; image / SSH key drift (e.g. after import) should not rebuild the instance.
    ignore_changes = [${ignoreAttrs.join(', ')}]
  }`;
  }

  private getVultrSshKeyBlock(project: string, environment: string, vultrSshKeyId: string | null | undefined): string {
    if (typeof vultrSshKeyId === 'string') {
      return `# SSH key already in the Vultr account (found by public key before generating)
locals {
  ssh_key_id = "${vultrSshKeyId}"
}
`;
    }
    if (vultrSshKeyId === null) {
      // count keeps the vultr_ssh_key.main[0] address used by earlier templates and import-state.
      return `# SSH key not in the Vultr account yet
resource "vultr_ssh_key" "main" {
  count = 1

  name    = "${project}-${environment}-ssh-key"
  ssh_key = var.infrastructure.access.ssh_public_key
}

locals {
  ssh_key_id = vultr_ssh_key.main[0].id
}
`;
    }
    return `# Existing SSH key, found by public key content (plan fails if the account doesn't have it)
data "vultr_ssh_key" "existing" {
  filter {
    name   = "ssh_key"
    values = [var.infrastructure.access.ssh_public_key]
  }
}

locals {
  ssh_key_id = data.vultr_ssh_key.existing.id
}
`;
  }

  private getVultrTemplate(data: any): string {
    const { project, environment, infrastructureConfig, userDataScript, vultrSshKeyId } = data;
    const plan = this.getVultrPlan(infrastructureConfig.compute.vcpus, infrastructureConfig.compute.ram_gb);
    const instanceLifecycle = this.computeLifecycleBlock(infrastructureConfig, ['user_data', 'os_id', 'ssh_key_ids']);
    const blockType = vultrBlockType(infrastructureConfig);
    
    return `# Vultr Infrastructure for ${project} (${environment})

${this.getVultrSshKeyBlock(project, environment, vultrSshKeyId)}
# Instance
resource "vultr_instance" "instance" {
  plan   = "${plan}"
  region = var.vultr_region
  os_id  = data.vultr_os.ubuntu.id
  label  = "${project}-${environment}"
  
  ssh_key_ids = [local.ssh_key_id]
  user_data = file("user_data.sh")
  
  # Enable root password generation for SSH access
  enable_ipv6 = false
  ddos_protection = false
  
  tags = [
    "${project}",
    "${environment}"
  ]${instanceLifecycle}
}

# Ubuntu OS
data "vultr_os" "ubuntu" {
  filter {
    name   = "name"
    values = ["Ubuntu ${infrastructureConfig.compute.ubuntu_version} LTS x64"]
  }
}

# Volume (if enabled)
resource "vultr_block_storage" "volume" {
  count = var.infrastructure.storage.external_volume.enabled ? 1 : 0
  
  size_gb = var.infrastructure.storage.external_volume.size_gb
  region  = var.vultr_region
  label   = "${project}-${environment}-volume"
  block_type = "${blockType}"
  attached_to_instance = vultr_instance.instance.id
  # Attach without restarting the instance
  live = true
}

# DNS Records
resource "cloudflare_dns_record" "dns_records" {
  for_each = toset(var.infrastructure.networking.domains)
  
  zone_id = var.cloudflare_zone_id
  name    = each.value
  content = vultr_instance.instance.main_ip
  type    = "A"
  ttl     = 1
}
`;
  }

  /** Sanitize for RFC 1123 hostname (Hetzner server/volume names): lowercase, alphanumeric + hyphens only */
  private sanitizeHetznerHostname(s: string): string {
    return s
      .toLowerCase()
      .replace(/_/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
  }

  private getHetznerTemplate(data: any): string {
    const { project, environment, infrastructureConfig } = data;
    const serverType = this.getHetznerServerType(infrastructureConfig.compute.vcpus, infrastructureConfig.compute.ram_gb);
    // Hetzner uses "ubuntu-24.04" format (with dot), not "ubuntu-24-04". Use the same slug for
    // `image` as the API returns after import (numeric ID in config would force replacement vs slug in state).
    const ubuntuImageName = `ubuntu-${infrastructureConfig.compute.ubuntu_version}`;
    const sshKeyFingerprint = this.computeSshKeyFingerprint(infrastructureConfig);
    const hostnameBase = this.sanitizeHetznerHostname(`${project}-${environment}`) || 'instance';
    const objectStorageEnabled = infrastructureConfig?.storage?.object_storage?.enabled === true;
    const preserveInstance = this.shouldPreserveInstance(infrastructureConfig);
    const extVolEnabled = infrastructureConfig?.storage?.external_volume?.enabled === true;
    const serverLifecycle = this.computeLifecycleBlock(infrastructureConfig, ['image', 'ssh_keys', 'user_data']);
    const volumeLifecycle =
      preserveInstance && extVolEnabled
        ? `
  lifecycle {
    ignore_changes = [format]
  }`
        : '';

    const objectStorageResources = objectStorageEnabled
      ? `
# Object storage (Hetzner Object Storage — S3-compatible API; see providers.tf aws.object_storage)
locals {
  object_storage_effective_endpoint = (
    trimspace(var.object_storage_s3_endpoint) != "" ? trimspace(var.object_storage_s3_endpoint) : (
      trimspace(var.object_storage_location) != "" ? "https://\${trimspace(var.object_storage_location)}.your-objectstorage.com" : ""
    )
  )
  object_storage_bucket_input = try(trimspace(var.infrastructure.storage.object_storage.bucket), "")
  object_storage_bucket_name = local.object_storage_bucket_input != "" ? lower(replace(local.object_storage_bucket_input, "_", "-")) : "${hostnameBase}-object-storage"
}

resource "aws_s3_bucket" "object_storage" {
  provider = aws.object_storage
  bucket   = local.object_storage_bucket_name
}

resource "aws_s3_bucket_public_access_block" "object_storage" {
  provider = aws.object_storage

  bucket = aws_s3_bucket.object_storage.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
`
      : '';

    return `# Hetzner Cloud Infrastructure for ${project} (${environment})

# SSH Key - use existing if public key already registered (Hetzner requires unique keys per account)
data "hcloud_ssh_keys" "all" {}
locals {
  ssh_key_name        = "${hostnameBase}-ssh-key"
  ssh_key_fingerprint = "${sshKeyFingerprint}"
  # Match by fingerprint (most reliable), name (from prior deploy), or public key content
  existing_ssh_key_id = try([
    for k in data.hcloud_ssh_keys.all.ssh_keys : k.id
    if (local.ssh_key_fingerprint != "" && k.fingerprint == local.ssh_key_fingerprint) || k.name == local.ssh_key_name || trimspace(k.public_key) == trimspace(var.infrastructure.access.ssh_public_key)
  ][0], null)
}
resource "hcloud_ssh_key" "main" {
  count      = local.existing_ssh_key_id == null ? 1 : 0
  name       = local.ssh_key_name
  public_key = var.infrastructure.access.ssh_public_key
}
locals {
  ssh_key_id = local.existing_ssh_key_id != null ? local.existing_ssh_key_id : hcloud_ssh_key.main[0].id
}

# Ubuntu Image (validates name exists; server uses image slug to match import state and API)
data "hcloud_image" "ubuntu" {
  most_recent = true
  name        = "${ubuntuImageName}"
}

# Instance
resource "hcloud_server" "instance" {
  name        = "${hostnameBase}"
  server_type = "${serverType}"
  image       = "${ubuntuImageName}"
  location    = var.hetzner_location
  # Growing the disk on resize can't be undone; only with compute.grow_disk.
  keep_disk   = ${!this.shouldGrowDisk(infrastructureConfig)}

  ssh_keys = [local.ssh_key_id]
  user_data = filebase64("user_data.sh.gz")

  labels = {
    project     = "${project}"
    environment = "${environment}"
  }${serverLifecycle}
}

# Volume (if enabled)
resource "hcloud_volume" "volume" {
  count     = var.infrastructure.storage.external_volume.enabled ? 1 : 0
  name      = "${hostnameBase}-volume"
  size      = var.infrastructure.storage.external_volume.size_gb
  location  = var.hetzner_location
  format    = "ext4"${volumeLifecycle}
}

resource "hcloud_volume_attachment" "volume_attachment" {
  count     = var.infrastructure.storage.external_volume.enabled ? 1 : 0
  volume_id = hcloud_volume.volume[0].id
  server_id = hcloud_server.instance.id
  automount = true
}
${objectStorageResources}
# DNS Records (using Cloudflare)
resource "cloudflare_dns_record" "dns_records" {
  for_each = toset(var.infrastructure.networking.domains)

  zone_id = var.cloudflare_zone_id
  name    = each.value
  content = hcloud_server.instance.ipv4_address
  type    = "A"
  ttl     = 1
}
`;
  }

  private getDigitalOceanTemplate(data: any): string {
    const { project, environment, infrastructureConfig, userDataScript } = data;
    const size = this.getDigitalOceanSize(infrastructureConfig.compute.vcpus, infrastructureConfig.compute.ram_gb);
    const sshKeyFingerprint = this.computeSshKeyFingerprint(infrastructureConfig);
    const dropletLifecycle = this.computeLifecycleBlock(infrastructureConfig, ['user_data', 'image', 'ssh_keys']);
    // ipv6 and monitoring force a new droplet when they change, so an imported droplet that has
    // them needs them in config. Left out unless set, so existing deployments' plans don't change.
    const dropletFeatures = (['ipv6', 'monitoring'] as const)
      .filter((feature) => infrastructureConfig.compute?.[feature] === true)
      .map((feature) => `\n  ${feature.padEnd(10)} = true`)
      .join('');
    const volume = infrastructureConfig.storage?.external_volume ?? {};
    if (volume.name !== undefined && !/^[a-z][a-z0-9-]{0,63}$/.test(String(volume.name))) {
      throw new Error(
        `storage.external_volume.name ${JSON.stringify(volume.name)} isn't a valid DigitalOcean volume name: use lowercase letters, digits and hyphens, starting with a letter, at most 64 characters`
      );
    }
    const volumeName =
      volume.name !== undefined
        ? JSON.stringify(volume.name)
        : `replace(replace("${project}-${environment}-volume", ".", ""), "-", "")`;
    const volumeDescription = JSON.stringify(
      typeof volume.description === 'string' ? volume.description : `Volume for ${project}-${environment}`
    );
    // The initial_filesystem_* fields only apply when the volume is created and an imported volume
    // has none in state, so without this the plan after import-state replaces the volume.
    const volumeIgnore = this.shouldPreserveInstance(infrastructureConfig)
      ? '\n    ignore_changes = [initial_filesystem_type, initial_filesystem_label]'
      : '';

    return `# DigitalOcean Infrastructure for ${project} (${environment})

# SSH Key - use existing if fingerprint matches, otherwise create (DigitalOcean references keys by fingerprint)
data "digitalocean_ssh_keys" "all" {
  filter {
    key    = "fingerprint"
    values = ["${sshKeyFingerprint}"]
  }
}
locals {
  existing_ssh_key_fingerprint = try(data.digitalocean_ssh_keys.all.ssh_keys[0].fingerprint, null)
}
resource "digitalocean_ssh_key" "main" {
  count      = local.existing_ssh_key_fingerprint == null ? 1 : 0
  name       = "${project}-${environment}-ssh-key"
  public_key = var.infrastructure.access.ssh_public_key
}
locals {
  ssh_key_fingerprint = local.existing_ssh_key_fingerprint != null ? local.existing_ssh_key_fingerprint : digitalocean_ssh_key.main[0].fingerprint
}

# Create volume (if enabled)
resource "digitalocean_volume" "volume" {
  count = var.infrastructure.storage.external_volume.enabled ? 1 : 0

  name        = ${volumeName}
  size        = var.infrastructure.storage.external_volume.size_gb
  region      = var.digitalocean_region
  description = ${volumeDescription}
  initial_filesystem_type = "ext4"
  initial_filesystem_label = "ubuntu"

  # Allow destruction for cleanup
  lifecycle {
    prevent_destroy = false${volumeIgnore}
  }
}

# Instance
resource "digitalocean_droplet" "instance" {
  name   = "${project}-${environment}"
  image  = data.digitalocean_image.ubuntu.id
  size   = "${size}"
  region = var.digitalocean_region
  # Growing the disk on resize can't be undone; only with compute.grow_disk.
  resize_disk = ${this.shouldGrowDisk(infrastructureConfig)}

  ssh_keys = [local.ssh_key_fingerprint]
  user_data = file("user_data.sh")${dropletFeatures}

  tags = [
    replace("${project}", ".", "-"),
    "${environment}"
  ]${dropletLifecycle}
}

# Ubuntu Image - use slug instead of name_regex
data "digitalocean_image" "ubuntu" {
  slug = "ubuntu-${infrastructureConfig.compute.ubuntu_version.replace('.', '-')}-x64"
}

# Volume attachment (only if volume is enabled)
resource "digitalocean_volume_attachment" "volume_attachment" {
  count = var.infrastructure.storage.external_volume.enabled ? 1 : 0

  droplet_id = digitalocean_droplet.instance.id
  volume_id  = digitalocean_volume.volume[0].id
}

# DNS Records (using Cloudflare)
resource "cloudflare_dns_record" "dns_records" {
  for_each = toset(var.infrastructure.networking.domains)

  zone_id = var.cloudflare_zone_id
  name    = each.value
  content = digitalocean_droplet.instance.ipv4_address
  type    = "A"
  ttl     = 1
}
`;
  }

  private getAWSTemplate(data: any): string {
    // Placeholder for AWS template
    return `# AWS Infrastructure for ${data.project} (${data.environment})
# AWS template not yet implemented
`;
  }

  private getGCPTemplate(data: any): string {
    // Placeholder for GCP template
    return `# GCP Infrastructure for ${data.project} (${data.environment})
# GCP template not yet implemented
`;
  }

  private getAzureTemplate(data: any): string {
    // Placeholder for Azure template
    return `# Azure Infrastructure for ${data.project} (${data.environment})
# Azure template not yet implemented
`;
  }
} 