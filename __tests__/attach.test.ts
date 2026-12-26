import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';

const resolvePublicIp = vi.fn(async (..._args: unknown[]) => '203.0.113.20');

vi.mock('../src/utils/ssh-target', () => ({
  resolvePublicIp: (...args: unknown[]) => resolvePublicIp(...args),
}));

import {
  assertNotAttached,
  assertWorkspaceNotAttached,
  extractAttachToFromConfig,
  findHostWorkspace,
  resolveTargetHost,
  withHostSudoUsername,
  AttachError,
} from '../src/utils/attach';

describe('extractAttachToFromConfig', () => {
  it('returns null without attach_to', () => {
    expect(extractAttachToFromConfig({ infrastructure: {} })).toBeNull();
    expect(extractAttachToFromConfig(null)).toBeNull();
  });

  it('reads project and workspace', () => {
    expect(
      extractAttachToFromConfig({
        attach_to: { project: 'storefront', workspace: '../storefront-infra' },
        infrastructure: { lifecycle: { update: {} } },
      })
    ).toEqual({ project: 'storefront', workspace: '../storefront-infra' });
  });

  it('rejects unknown keys and invalid project names', () => {
    expect(() => extractAttachToFromConfig({ attach_to: { project: 'a', host: 'x' } })).toThrow(
      AttachError
    );
    expect(() => extractAttachToFromConfig({ attach_to: { project: '../evil' } })).toThrow(
      /Invalid "project" in attach_to.project/
    );
  });

  it('rejects settings that configure the server', () => {
    expect(() =>
      extractAttachToFromConfig({
        attach_to: { project: 'storefront' },
        infrastructure: {
          compute: { vcpus: 2 },
          initialization: { startup_script: 'user_data', files: [] },
        },
      })
    ).toThrow(
      /can't set infrastructure.compute, infrastructure.initialization.startup_script/
    );
  });

  it('allows initialization.files for sync-files', () => {
    expect(
      extractAttachToFromConfig({
        attach_to: { project: 'storefront' },
        infrastructure: { initialization: { files: [] } },
      })
    ).toEqual({ project: 'storefront' });
  });
});

describe('workspaces', () => {
  let parent: string;
  let hostRoot: string;
  let attachedRoot: string;
  const savedEnv = process.env['BOUNDARY_HOST_WORKSPACE'];

  beforeEach(async () => {
    parent = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-attach-'));
    hostRoot = path.join(parent, 'storefront-infra');
    attachedRoot = path.join(parent, 'indexer');
    await fs.ensureDir(hostRoot);
    await fs.ensureDir(attachedRoot);
    await fs.writeJson(path.join(hostRoot, 'infra.json'), {
      project: 'storefront',
      infrastructure: {},
    });
    delete process.env['BOUNDARY_HOST_WORKSPACE'];
    resolvePublicIp.mockClear();
  });

  afterEach(async () => {
    await fs.remove(parent);
    if (savedEnv === undefined) {
      delete process.env['BOUNDARY_HOST_WORKSPACE'];
    } else {
      process.env['BOUNDARY_HOST_WORKSPACE'] = savedEnv;
    }
  });

  it('resolves attach_to.workspace relative to this workspace', () => {
    expect(
      findHostWorkspace({ project: 'storefront', workspace: '../storefront-infra' }, attachedRoot)
    ).toBe(hostRoot);
  });

  it('prefers BOUNDARY_HOST_WORKSPACE', () => {
    process.env['BOUNDARY_HOST_WORKSPACE'] = hostRoot;
    expect(findHostWorkspace({ project: 'storefront', workspace: '../nope' }, attachedRoot)).toBe(
      hostRoot
    );
  });

  it('is undefined when nothing points at the host workspace', () => {
    expect(findHostWorkspace({ project: 'storefront' }, attachedRoot)).toBeUndefined();
  });

  it('refuses a workspace that belongs to another project', async () => {
    await fs.writeJson(path.join(hostRoot, 'infra.json'), { project: 'other' });
    expect(() =>
      findHostWorkspace({ project: 'storefront', workspace: '../storefront-infra' }, attachedRoot)
    ).toThrow(/workspace of other, not storefront/);
  });

  it('refuses a missing workspace', () => {
    expect(() =>
      findHostWorkspace({ project: 'storefront', workspace: '../missing' }, attachedRoot)
    ).toThrow(/Host workspace not found/);
  });

  it('reads the IP from the host workspace deployment', async () => {
    const wd = path.join(hostRoot, '.boundary', 'staging', 'hetzner');
    await fs.ensureDir(wd);
    const target = await resolveTargetHost({
      environment: 'staging',
      provider: 'hetzner',
      attach: { project: 'storefront' },
      hostWorkspace: hostRoot,
    });
    expect(target).toEqual({ host: '203.0.113.20', source: "storefront's deployment" });
    expect(resolvePublicIp).toHaveBeenCalledWith(wd);
  });

  it('explains a missing host deployment', async () => {
    await expect(
      resolveTargetHost({
        environment: 'staging',
        provider: 'hetzner',
        attach: { project: 'storefront' },
        hostWorkspace: hostRoot,
      })
    ).rejects.toThrow(/storefront has no staging\/hetzner deployment/);
  });

  it('needs a workspace or --host for an attached project', async () => {
    await expect(
      resolveTargetHost({ environment: 'staging', provider: 'hetzner', attach: { project: 'storefront' } })
    ).rejects.toThrow(/BOUNDARY_HOST_WORKSPACE.*--host/);
  });

  it('uses --host without reading Terraform output', async () => {
    const target = await resolveTargetHost({
      environment: 'staging',
      provider: 'hetzner',
      attach: { project: 'storefront' },
      hostOverride: ' 198.51.100.7 ',
    });
    expect(target).toEqual({ host: '198.51.100.7', source: '--host' });
    expect(resolvePublicIp).not.toHaveBeenCalled();
  });

  it("takes only sudo_username from the host workspace's .env.user_data", async () => {
    await fs.writeFile(
      path.join(hostRoot, '.env.user_data'),
      'sudo_username=deploy\ngithub_access_token=secret\n'
    );
    const vars = await withHostSudoUsername({
      envVars: { PROJECT_NAME: 'indexer' },
      hostWorkspace: hostRoot,
      hostProject: 'storefront',
      environment: 'staging',
      provider: 'hetzner',
    });
    expect(vars).toEqual({ PROJECT_NAME: 'indexer', sudo_username: 'deploy' });
  });

  it("keeps the attached project's own sudo_username", async () => {
    await fs.writeFile(path.join(hostRoot, '.env.user_data'), 'sudo_username=deploy\n');
    const vars = await withHostSudoUsername({
      envVars: { sudo_username: 'indexer' },
      hostWorkspace: hostRoot,
      hostProject: 'storefront',
      environment: 'staging',
      provider: 'hetzner',
    });
    expect(vars['sudo_username']).toBe('indexer');
  });

  it('refuses deploy and destroy in an attached workspace', async () => {
    await fs.writeJson(path.join(attachedRoot, 'infra.json'), {
      project: 'indexer',
      attach_to: { project: 'storefront' },
      infrastructure: {},
    });
    await expect(assertWorkspaceNotAttached(attachedRoot, 'staging', 'deploy')).rejects.toThrow(
      /attached to storefront/
    );
    await expect(assertWorkspaceNotAttached(hostRoot, 'staging', 'deploy')).resolves.toBeUndefined();
  });

  it('reads attach_to from the environment override', async () => {
    await fs.writeJson(path.join(attachedRoot, 'infra.json'), { project: 'indexer', infrastructure: {} });
    await fs.writeJson(path.join(attachedRoot, 'infra.staging.json'), {
      attach_to: { project: 'storefront' },
    });
    await expect(assertWorkspaceNotAttached(attachedRoot, 'staging', 'deploy')).rejects.toThrow(
      AttachError
    );
    await expect(
      assertWorkspaceNotAttached(attachedRoot, 'production', 'deploy')
    ).resolves.toBeUndefined();
  });

  it('leaves a workspace without infra config to the command', async () => {
    await expect(assertWorkspaceNotAttached(parent, 'staging', 'destroy')).resolves.toBeUndefined();
  });

  it('assertNotAttached passes host configs through', () => {
    expect(() => assertNotAttached({ infrastructure: { compute: {} } }, 'deploy')).not.toThrow();
  });
});
