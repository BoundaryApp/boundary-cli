# Getting started (≈10 minutes)

Deploy a small Ubuntu VPS on **Hetzner Cloud** with Boundary CLI.

## Prerequisites

- Node.js ≥ 22
- Terraform ≥ 1.0 (`terraform version`)
- A Hetzner Cloud API token ([console.hetzner.cloud](https://console.hetzner.cloud))
- An SSH public key on your machine

## 1. Install the CLI

```bash
git clone https://github.com/BoundaryApp/boundary-cli.git
cd boundary-cli
npm install
npm run build
npm link               # puts `boundary-cli` on your PATH
```

Confirm:

```bash
boundary-cli --help
# or: node dist/index.js --help
```

## 2. Copy the example workspace

```bash
cp -R examples/minimal-hetzner ~/my-hetzner-box
cd ~/my-hetzner-box
```

Project name is the directory basename (`my-hetzner-box`).

## 3. Initialize the workspace

```bash
boundary-cli init hetzner
```

This creates:

- `.env.hetzner` from the provider template
- `.env.user_data`, with a random `sudo_password`, and your SSH key copied from `infra.json` if it's already set
- `infrastructure.initialization.user_data` in `infra.json` (`--preset docker-host` by default; pass `--preset node-host` for Node) and `user_data.tftpl` from it. See [USER_DATA_MODULES.md](./USER_DATA_MODULES.md).
- `.gitignore` entries for `.env*` and `.boundary/`

It never overwrites an existing file. When it finishes, it lists every value you still need to fill in. For this example, that's:

- `infra.json`: `access.ssh_public_key` (`cat ~/.ssh/id_ed25519.pub`). Put the same key in `.env.user_data` as `ssh_public_key`.
- `.env.hetzner`: `hcloud_token`. Also check `hetzner_location` (`fsn1`, `nbg1`, `hel1`).

Run `boundary-cli init hetzner` again to see what's still missing. Do **not** commit `.env.*`.

## 4. Generate Terraform (no cloud changes)

```bash
boundary-cli deploy dev hetzner --generate-only
```

Inspect `.boundary/dev/hetzner/` (`main.tf`, `terraform.tfvars`, `user_data.sh`).

## 5. Deploy

```bash
boundary-cli deploy dev hetzner
```

Follow plan confirmation unless you pass `--force`. After apply, use:

```bash
boundary-cli status
```

## 6. Tear down

```bash
boundary-cli destroy dev hetzner
```

## Next steps

- [Hetzner provider guide](./HETZNER_PROVIDER_GUIDE.md)
- [CLI command reference](../CLI_README.md)
- [Known gaps](./KNOWN_GAPS.md)
- Other supported providers: Vultr, DigitalOcean (same layout; swap provider arg and env file)
