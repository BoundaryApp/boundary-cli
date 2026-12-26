import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';

const generateTerraformConfig = vi.fn();
const waitAndDeliverBootFiles = vi.fn();

vi.mock('../src/utils/terraform-generator', () => ({
  TerraformGenerator: vi.fn().mockImplementation(() => ({ generateTerraformConfig })),
}));
vi.mock('../src/utils/vultr-ssh-key', () => ({ findVultrSshKeyId: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/utils/ssh-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/ssh-target')>()),
  resolvePublicIp: vi.fn().mockResolvedValue('203.0.113.10'),
}));
vi.mock('../src/utils/boot-files', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/boot-files')>()),
  waitAndDeliverBootFiles: (...args: unknown[]) => waitAndDeliverBootFiles(...args),
}));

import { DeployManager } from '../src/commands/deploy';
import { FILES_BEGIN } from '../src/utils/user-data-files';
import { FILES_GATE_BEGIN } from '../src/utils/boot-files';
import { CUSTOM_BEGIN, CUSTOM_END } from '../src/utils/user-data-assembler';

describe('deploy initialization.files delivery', () => {
  let ws: string;
  let log: ReturnType<typeof vi.spyOn>;
  const prevRoot = process.env['BOUNDARY_WORKSPACE_ROOT'];

  async function writeConfig(initialization: Record<string, unknown>) {
    await fs.writeJson(path.join(ws, 'infra.json'), {
      infrastructure: {
        compute: { ubuntu_version: '24.04' },
        initialization: {
          startup_script: 'user_data',
          files: [{ source: '.env.production', destination: '/home/deployer/app/.env' }],
          ...initialization,
        },
      },
    });
  }

  const options = () => ({
    project: path.basename(ws),
    environment: 'production',
    provider: 'vultr',
    workingDir: path.join(ws, '.boundary', 'production', 'vultr'),
    dryRun: true,
  });

  function renderedUserData(): string {
    const call = generateTerraformConfig.mock.calls.at(-1)![0];
    return call.infrastructureConfig.initialization.startup_script;
  }

  beforeEach(async () => {
    ws = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-deploy-files-'));
    process.env['BOUNDARY_WORKSPACE_ROOT'] = ws;
    await fs.writeFile(path.join(ws, '.env.production'), 'SECRET_KEY=hunter2\n');
    await fs.writeFile(path.join(ws, '.env.user_data'), 'sudo_username=deployer\n');
    await fs.writeFile(
      path.join(ws, 'user_data.tftpl'),
      ['#!/bin/bash', 'echo modules', CUSTOM_BEGIN, 'docker compose up -d', CUSTOM_END, ''].join('\n')
    );
    generateTerraformConfig.mockReset().mockResolvedValue(undefined);
    waitAndDeliverBootFiles.mockReset();
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    log.mockRestore();
    if (prevRoot === undefined) delete process.env['BOUNDARY_WORKSPACE_ROOT'];
    else process.env['BOUNDARY_WORKSPACE_ROOT'] = prevRoot;
    await fs.remove(ws);
  });

  it('dry-run user_data has the gate and no file contents by default', async () => {
    await writeConfig({});
    const manager = new DeployManager();
    await (manager as any).convertConfig(options());

    const userData = renderedUserData();
    expect(userData).not.toContain(FILES_BEGIN);
    expect(userData).not.toContain('hunter2');
    expect(userData).toContain(FILES_GATE_BEGIN);
    expect(userData.indexOf(FILES_GATE_BEGIN)).toBeLessThan(userData.indexOf(CUSTOM_BEGIN));
    expect((manager as any).bootFiles.map((f: any) => f.destination)).toEqual(['/home/deployer/app/.env']);
  });

  it('files_delivery "user_data" embeds the contents and warns', async () => {
    await writeConfig({ files_delivery: 'user_data' });
    const manager = new DeployManager();
    await (manager as any).convertConfig(options());

    const userData = renderedUserData();
    expect(userData).toContain(FILES_BEGIN);
    expect(userData).not.toContain(FILES_GATE_BEGIN);
    expect((manager as any).bootFiles).toEqual([]);
    const output = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(output).toMatch(/Warning: .*169\.254\.169\.254/);
  });

  it('pushes the files as sudo_username first after apply', async () => {
    const manager = new DeployManager();
    const bootFiles = [{ sourcePath: '/ws/.env', destination: '/x/.env', mode: '0600', size: 1 }];
    (manager as any).bootFiles = bootFiles;
    waitAndDeliverBootFiles.mockResolvedValue({ outcome: 'delivered', user: 'deployer' });

    await (manager as any).deliverBootFiles({ ...options(), dryRun: false });

    expect(waitAndDeliverBootFiles).toHaveBeenCalledTimes(1);
    const args = waitAndDeliverBootFiles.mock.calls[0]![0];
    expect(args.host).toBe('203.0.113.10');
    expect(args.files).toBe(bootFiles);
    expect(args.candidates).toEqual(['deployer', 'root', 'ubuntu']);
    expect(args.environment).toBe('production');
  });

  it('does nothing when there are no files to deliver', async () => {
    const manager = new DeployManager();
    await (manager as any).deliverBootFiles({ ...options(), dryRun: false });
    expect(waitAndDeliverBootFiles).not.toHaveBeenCalled();
  });
});
