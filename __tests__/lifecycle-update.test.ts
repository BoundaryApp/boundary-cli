import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { ZodError } from 'zod';
import {
  parseLifecycleUpdate,
  extractLifecycleUpdateFromConfig,
  resolveUpdateWorkdir,
  resolveUpdateScriptPath,
  buildRemoteTempScriptPath,
  describeUpdateStep,
  buildLocalStepEnv,
  MAX_UPDATE_SCRIPT_BYTES,
  LifecycleUpdateError,
} from '../src/utils/lifecycle-update';

describe('parseLifecycleUpdate', () => {
  it('parses builtin, script, and run steps', () => {
    const recipe = parseLifecycleUpdate({
      workdir: { relative_to: 'github-clone' },
      steps: [
        { builtin: 'sync-files' },
        { script: './scripts/update.sh' },
        { run: 'docker compose ps' },
      ],
    });
    expect(recipe.steps).toHaveLength(3);
    expect(recipe.workdir).toEqual({ relative_to: 'github-clone' });
  });

  it('accepts env on script, run, and local steps but not builtins', () => {
    const recipe = parseLifecycleUpdate({
      workdir: 'app',
      steps: [
        { script: './a.sh', env: { BRANCH: 'main' } },
        { run: 'true', env: { A_1: 'x' } },
        { local: 'true', env: {} },
      ],
    });
    expect(recipe.steps[0]).toEqual({ script: './a.sh', env: { BRANCH: 'main' } });
    expect(() =>
      parseLifecycleUpdate({ workdir: 'app', steps: [{ builtin: 'sync-files', env: { A: 'b' } }] })
    ).toThrow();
  });

  it('rejects invalid or reserved step env names', () => {
    expect(() =>
      parseLifecycleUpdate({ workdir: 'app', steps: [{ run: 'true', env: { 'BAD-NAME': 'x' } }] })
    ).toThrow(/valid shell variable names/);
    expect(() =>
      parseLifecycleUpdate({ workdir: 'app', steps: [{ run: 'true', env: { BOUNDARY_ENV: 'x' } }] })
    ).toThrow(/reserved/);
    expect(() =>
      parseLifecycleUpdate({ workdir: 'app', steps: [{ run: 'true', env: { A: 1 } }] })
    ).toThrow();
  });

  it('accepts string workdir', () => {
    const recipe = parseLifecycleUpdate({
      workdir: '/home/deploy/app',
      steps: [{ run: 'true' }],
    });
    expect(recipe.workdir).toBe('/home/deploy/app');
  });

  it('rejects multi-key steps', () => {
    expect(() =>
      parseLifecycleUpdate({
        workdir: '/tmp',
        steps: [{ builtin: 'sync-files', run: 'echo hi' }],
      })
    ).toThrow(ZodError);
  });

  it('rejects empty steps', () => {
    expect(() =>
      parseLifecycleUpdate({
        workdir: '/tmp',
        steps: [],
      })
    ).toThrow(ZodError);
  });

  it('rejects unknown builtin', () => {
    expect(() =>
      parseLifecycleUpdate({
        workdir: '/tmp',
        steps: [{ builtin: 'terraform' }],
      })
    ).toThrow(ZodError);
  });
});

describe('extractLifecycleUpdateFromConfig', () => {
  it('returns null when missing', () => {
    expect(extractLifecycleUpdateFromConfig({ infrastructure: {} })).toBeNull();
    expect(extractLifecycleUpdateFromConfig(null)).toBeNull();
  });

  it('extracts and validates lifecycle.update', () => {
    const recipe = extractLifecycleUpdateFromConfig({
      infrastructure: {
        lifecycle: {
          update: {
            workdir: { relative_to: 'github-clone' },
            steps: [{ script: './update.sh' }],
          },
        },
      },
    });
    expect(recipe?.steps[0]).toEqual({ script: './update.sh' });
  });
});

describe('resolveUpdateWorkdir', () => {
  it('resolves github-clone relative workdir', () => {
    const dir = resolveUpdateWorkdir({
      workdir: { relative_to: 'github-clone' },
      envVars: { sudo_username: 'deploy' },
      userDataOptions: { 'github-clone': { path: 'myapp' } },
    });
    expect(dir).toBe('/home/deploy/myapp');
  });

  it('defaults github-clone path to app', () => {
    const dir = resolveUpdateWorkdir({
      workdir: { relative_to: 'github-clone' },
      envVars: { sudo_username: 'ubuntu' },
    });
    expect(dir).toBe('/home/ubuntu/app');
  });

  it('requires sudo_username for github-clone workdir', () => {
    expect(() =>
      resolveUpdateWorkdir({
        workdir: { relative_to: 'github-clone' },
        envVars: {},
      })
    ).toThrow(LifecycleUpdateError);
  });

  it('expands env placeholders in absolute workdir', () => {
    const dir = resolveUpdateWorkdir({
      workdir: '/home/${sudo_username}/svc',
      envVars: { sudo_username: 'deploy' },
    });
    expect(dir).toBe('/home/deploy/svc');
  });

  it('resolves home-relative string workdir', () => {
    const dir = resolveUpdateWorkdir({
      workdir: 'services/api',
      envVars: { sudo_username: 'deploy' },
    });
    expect(dir).toBe('/home/deploy/services/api');
  });
});

describe('resolveUpdateScriptPath', () => {
  let workspaceRoot: string;

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-update-'));
  });

  afterEach(async () => {
    await fs.remove(workspaceRoot);
  });

  it('resolves a script under the workspace', async () => {
    const scriptRel = 'scripts/update.sh';
    await fs.ensureDir(path.join(workspaceRoot, 'scripts'));
    await fs.writeFile(path.join(workspaceRoot, scriptRel), '#!/bin/bash\necho ok\n');
    const resolved = await resolveUpdateScriptPath(workspaceRoot, scriptRel);
    expect(resolved.sourcePath).toContain('update.sh');
    expect(resolved.size).toBeGreaterThan(0);
  });

  it('rejects missing script', async () => {
    await expect(resolveUpdateScriptPath(workspaceRoot, './missing.sh')).rejects.toThrow(
      LifecycleUpdateError
    );
  });

  it('rejects path escape', async () => {
    await expect(
      resolveUpdateScriptPath(workspaceRoot, '../outside.sh')
    ).rejects.toThrow(LifecycleUpdateError);
  });

  it('rejects oversized scripts', async () => {
    const big = Buffer.alloc(MAX_UPDATE_SCRIPT_BYTES + 1, 0x61);
    await fs.writeFile(path.join(workspaceRoot, 'big.sh'), big);
    await expect(resolveUpdateScriptPath(workspaceRoot, './big.sh')).rejects.toThrow(
      /exceeds/
    );
  });
});

describe('buildRemoteTempScriptPath / describeUpdateStep', () => {
  it('builds unique /tmp paths', () => {
    const a = buildRemoteTempScriptPath('production');
    const b = buildRemoteTempScriptPath('production');
    expect(a).toMatch(/^\/tmp\/boundary-update-production-[a-f0-9]+\.sh$/);
    expect(a).not.toBe(b);
  });

  it('describes steps', () => {
    expect(describeUpdateStep({ builtin: 'sync-files' })).toBe('builtin: sync-files');
    expect(describeUpdateStep({ script: './u.sh' })).toBe('script: ./u.sh');
    expect(describeUpdateStep({ run: 'true' })).toBe('run: true');
  });
});

describe('local and ship-image steps', () => {
  it('parses local and ship-image steps', () => {
    const recipe = parseLifecycleUpdate({
      workdir: '/home/deploy/app',
      steps: [
        { local: './scripts/build.sh' },
        { builtin: 'ship-image', image: 'app:latest', build: true },
        {
          builtin: 'ship-image',
          image: 'api:1',
          build: { context: 'api', dockerfile: 'api/Dockerfile', args: { NODE_ENV: 'production' } },
          platform: 'linux/amd64',
          method: 'save-load',
        },
      ],
    });
    expect(recipe.steps).toHaveLength(3);
  });

  it('accepts git builds and requires from: git for ref', () => {
    expect(() =>
      parseLifecycleUpdate({
        workdir: '/tmp',
        steps: [
          {
            builtin: 'ship-image',
            image: 'a',
            build: { from: 'git', ref: 'origin/main', allow_secret_files: ['certs/ca.pem'] },
          },
        ],
      })
    ).not.toThrow();
    expect(() =>
      parseLifecycleUpdate({
        workdir: '/tmp',
        steps: [{ builtin: 'ship-image', image: 'a', build: { ref: 'origin/main' } }],
      })
    ).toThrow(/requires \\"from\\": \\"git\\"/);
  });

  it('rejects ship-image without image', () => {
    expect(() =>
      parseLifecycleUpdate({ workdir: '/tmp', steps: [{ builtin: 'ship-image' }] })
    ).toThrow(ZodError);
  });

  it('rejects unknown ship-image fields and methods', () => {
    expect(() =>
      parseLifecycleUpdate({
        workdir: '/tmp',
        steps: [{ builtin: 'ship-image', image: 'a', method: 'registry' }],
      })
    ).toThrow(ZodError);
    expect(() =>
      parseLifecycleUpdate({
        workdir: '/tmp',
        steps: [{ builtin: 'ship-image', image: 'a', tag: 'b' }],
      })
    ).toThrow(ZodError);
  });

  it('rejects extra keys on sync-files and local steps', () => {
    expect(() =>
      parseLifecycleUpdate({
        workdir: '/tmp',
        steps: [{ builtin: 'sync-files', image: 'a' }],
      })
    ).toThrow(ZodError);
    expect(() =>
      parseLifecycleUpdate({ workdir: '/tmp', steps: [{ local: 'x', run: 'y' }] })
    ).toThrow(ZodError);
  });

  it('describes new steps', () => {
    expect(describeUpdateStep({ local: './b.sh' })).toBe('local: ./b.sh');
    expect(describeUpdateStep({ builtin: 'ship-image', image: 'app:latest' })).toBe(
      'builtin: ship-image (app:latest)'
    );
  });

  it('buildLocalStepEnv exposes the resolved SSH target', () => {
    const env = buildLocalStepEnv({
      host: '203.0.113.10',
      user: 'deploy',
      identity: '/keys/id',
      sshWrapperPath: '/tmp/x/ssh',
      workdir: '/home/deploy/app',
      environment: 'production',
      provider: 'hetzner',
      project: 'demo',
      workspaceRoot: '/ws',
    });
    expect(env).toMatchObject({
      BOUNDARY_HOST: '203.0.113.10',
      BOUNDARY_USER: 'deploy',
      BOUNDARY_SSH_TARGET: 'deploy@203.0.113.10',
      BOUNDARY_SSH: '/tmp/x/ssh',
      BOUNDARY_SSH_IDENTITY: '/keys/id',
      BOUNDARY_WORKDIR: '/home/deploy/app',
      BOUNDARY_ENV: 'production',
      BOUNDARY_PROVIDER: 'hetzner',
      BOUNDARY_PROJECT: 'demo',
      BOUNDARY_WORKSPACE: '/ws',
    });
    const noId = buildLocalStepEnv({
      host: 'h',
      user: 'u',
      sshWrapperPath: '/s',
      workdir: '/w',
      environment: 'dev',
      provider: 'vultr',
      project: 'p',
      workspaceRoot: '/ws',
    });
    expect(noId).not.toHaveProperty('BOUNDARY_SSH_IDENTITY');
  });
});
