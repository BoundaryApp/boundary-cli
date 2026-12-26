import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { DockerIgnore, loadDockerIgnore } from '../src/utils/dockerignore';
import { findSecretsInBuildContext, isSecretFileName } from '../src/utils/build-context-check';

describe('DockerIgnore', () => {
  it('matches files and everything under a matched directory', () => {
    const ig = new DockerIgnore('.envs/\nnode_modules\n');
    expect(ig.ignores('.envs/.production/.django')).toBe(true);
    expect(ig.ignores('node_modules/x/index.js')).toBe(true);
    expect(ig.ignores('.env.hetzner')).toBe(false);
  });

  it('anchors patterns at the context root unless ** is used', () => {
    const ig = new DockerIgnore('*.pem\n**/*.tfstate\n');
    expect(ig.ignores('key.pem')).toBe(true);
    expect(ig.ignores('certs/key.pem')).toBe(false);
    expect(ig.ignores('terraform.tfstate')).toBe(true);
    expect(ig.ignores('.boundary/prod/hetzner/terraform.tfstate')).toBe(true);
  });

  it('applies the last matching pattern, so ! re-includes', () => {
    const ig = new DockerIgnore('.env*\n!.env.example\n');
    expect(ig.ignores('.env')).toBe(true);
    expect(ig.ignores('.env.user_data')).toBe(true);
    expect(ig.ignores('.env.example')).toBe(false);
    expect(ig.hasExclusions).toBe(true);
  });

  it('ignores comments and blank lines, strips leading slash, supports ? and classes', () => {
    const ig = new DockerIgnore('# comment\n\n/build\nfile?.txt\n[ab].log\n');
    expect(ig.ignores('build/out.js')).toBe(true);
    expect(ig.ignores('file1.txt')).toBe(true);
    expect(ig.ignores('file10.txt')).toBe(false);
    expect(ig.ignores('a.log')).toBe(true);
    expect(ig.ignores('c.log')).toBe(false);
  });

  it('treats a leading **/ as zero or more directories', () => {
    const ig = new DockerIgnore('**/.env\n');
    expect(ig.ignores('.env')).toBe(true);
    expect(ig.ignores('app/config/.env')).toBe(true);
  });
});

describe('isSecretFileName', () => {
  it('flags boundary env, terraform, and key files', () => {
    for (const name of [
      '.env', '.env.hetzner', '.env.do', '.env.user_data', '.env.user_data.production',
      '.env.cloudflare.prod', 'terraform.tfvars', 'prod.tfvars.json', 'terraform.tfstate',
      'terraform.tfstate.backup', 'tfplan', 'x.tfplan', 'oci.pem',
    ]) {
      expect(isSecretFileName(name), name).toBe(true);
    }
  });

  it('allows example env files and ordinary files', () => {
    for (const name of ['.env.example', '.env.sample', '.env.template', 'env.py', 'Dockerfile', '.envrc2']) {
      expect(isSecretFileName(name), name).toBe(false);
    }
  });
});

describe('findSecretsInBuildContext', () => {
  let ctx: string;

  async function touch(rel: string, contents = 'x') {
    await fs.ensureDir(path.dirname(path.join(ctx, rel)));
    await fs.writeFile(path.join(ctx, rel), contents);
  }

  beforeEach(async () => {
    ctx = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-ctx-'));
    // Mirrors the storefront-api report: boundary files beside a Django app.
    await touch('Dockerfile', 'FROM scratch\nCOPY . /app\n');
    await touch('manage.py');
    await touch('.env.hetzner');
    await touch('.env.user_data');
    await touch('.env.example');
    await touch('.envs/.production/.django');
    await touch('.boundary/production/hetzner/terraform.tfstate');
    await touch('.boundary/boundary.db');
    await touch('secrets/django.env');
    await touch('.git/config');
  });

  afterEach(async () => {
    await fs.remove(ctx);
  });

  it('reports boundary secrets that .dockerignore lets through', async () => {
    const found = await findSecretsInBuildContext({
      contextDir: ctx,
      ignore: new DockerIgnore('.envs/\n'),
      extraSecretPaths: [path.join(ctx, 'secrets/django.env')],
    });
    expect(found).toEqual(['.boundary/', '.env.hetzner', '.env.user_data', 'secrets/django.env']);
  });

  it('passes when everything sensitive is ignored', async () => {
    const found = await findSecretsInBuildContext({
      contextDir: ctx,
      ignore: new DockerIgnore('.envs/\n.env*\n!.env.example\n.boundary\nsecrets/\n'),
      extraSecretPaths: [path.join(ctx, 'secrets/django.env')],
    });
    expect(found).toEqual([]);
  });

  it('flags a secret dir when a ! pattern re-includes part of it', async () => {
    const found = await findSecretsInBuildContext({
      contextDir: ctx,
      ignore: new DockerIgnore('.envs/\n.env*\n!.env.example\n.boundary\n!.boundary/boundary.db\n'),
    });
    expect(found).toEqual(['.boundary/']);
  });

  it('honours allow list and ignores extra paths outside the context', async () => {
    const found = await findSecretsInBuildContext({
      contextDir: ctx,
      ignore: new DockerIgnore('.envs/\n.boundary/\n'),
      extraSecretPaths: [path.join(os.tmpdir(), 'elsewhere.env')],
      allow: ['.env.hetzner', './.env.user_data'],
    });
    expect(found).toEqual([]);
  });

  it('prefers <Dockerfile>.dockerignore over the context .dockerignore', async () => {
    await touch('.dockerignore', '');
    await touch('Dockerfile.dockerignore', '.env*\n');
    const { ignore, source } = await loadDockerIgnore(ctx, path.join(ctx, 'Dockerfile'));
    expect(source).toBe(path.join(ctx, 'Dockerfile.dockerignore'));
    expect(ignore.ignores('.env.hetzner')).toBe(true);
  });
});
