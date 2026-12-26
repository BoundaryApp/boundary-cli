# Minimal Hetzner example

Starter workspace for Boundary CLI on **Hetzner Cloud**.

## Setup

```bash
# From the boundary-cli repo (after npm run build)
cp -R examples/minimal-hetzner /path/to/my-hetzner-box
cd /path/to/my-hetzner-box

cp /path/to/boundary-cli/env.hetzner.example .env.hetzner
# Edit .env.hetzner — set hcloud_token and hetzner_location
# Edit infra.json — set access.ssh_public_key to your real public key

boundary-cli --workspace-root "$PWD" user-data init --preset node-host
boundary-cli --workspace-root "$PWD" user-data generate
boundary-cli --workspace-root "$PWD" deploy dev hetzner --generate-only
# Review .boundary/dev/hetzner/, then:
boundary-cli --workspace-root "$PWD" deploy dev hetzner
```

Full walkthrough: [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md).

Optional Mailgun IP allowlist (when the VPS sends mail via Mailgun): see [docs/EMAIL_MAILGUN.md](../../docs/EMAIL_MAILGUN.md) and `env.mailgun.example`.

Never commit `.env.hetzner`, `.env.mailgun`, `.boundary/`, or Terraform state.
