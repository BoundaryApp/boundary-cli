# Experimental providers

These guides are for providers that still have Terraform generators in the CLI but are **not** part of the Boundary CLI v0.0.1 supported surface.

**Supported in v0.0.1:** Hetzner Cloud, Vultr, DigitalOcean, Scaleway (plus Cloudflare DNS). Scaleway's guide is [SCALEWAY_PROVIDER_GUIDE.md](../SCALEWAY_PROVIDER_GUIDE.md).

| Provider | Status | Guide |
|----------|--------|-------|
| OCI | Experimental | [OCI_PROVIDER_GUIDE.md](./OCI_PROVIDER_GUIDE.md) |
| AWS / GCP / Azure | Unsupported | Templates are stubs; the CLI rejects these providers |

Using experimental providers may work for your account, but behavior is not covered by the public docs promise. Expect breakage and missing import/repair coverage.
