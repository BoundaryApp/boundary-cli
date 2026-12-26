# Changelog

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.0.1] - Unreleased

First public release.

- `deploy` and `destroy` for servers, volumes, firewalls and DNS on Hetzner Cloud, Vultr, DigitalOcean and Scaleway, from one `infra.json`. OCI is experimental. AWS, GCP and Azure are rejected.
- `update` and `sync-files` refresh the app on a running server over SSH, including several projects on one server.
- `migrate` resizes a server in place or moves data onto a new volume.
- `archive`, `restore` and `snapshots` copy an environment's data off its server, bring it back, and list or delete provider snapshots.
- `cost` reports what deployed resources cost, per project and environment.
- `import-state` and `repair` recover lost or drifted Terraform state.
- Cloudflare DNS records and the Mailgun IP allowlist.

[CLI_README.md](CLI_README.md) lists every command, and [docs/KNOWN_GAPS.md](docs/KNOWN_GAPS.md) the limitations.
