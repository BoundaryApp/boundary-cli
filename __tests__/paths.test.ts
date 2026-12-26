import { describe, it, expect, afterEach } from 'vitest';
import { tmpdir } from 'os';
import { join, resolve, basename } from 'path';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import {
  getInfrastructureWorkspaceRoot,
  getBoundaryDir,
  getBoundaryDbPath,
  getDeploymentWorkingDir,
  inferProjectName,
  setWorkspaceRoot,
  getWorkspaceConfigPaths,
  getBundledVersionsTfPath,
  resolveMigrationsDir,
} from '../src/utils/paths';
import { pathToFileURL } from 'url';

describe('workspace path helpers', () => {
  const origCwd = process.cwd();

  afterEach(() => {
    process.chdir(origCwd);
    delete process.env['BOUNDARY_WORKSPACE_ROOT'];
  });

  it('uses process.cwd() when BOUNDARY_WORKSPACE_ROOT is unset', () => {
    process.chdir(origCwd);
    expect(getInfrastructureWorkspaceRoot()).toBe(resolve(origCwd));
  });

  it('respects BOUNDARY_WORKSPACE_ROOT', () => {
    process.env['BOUNDARY_WORKSPACE_ROOT'] = origCwd;
    process.chdir(tmpdir());
    expect(getInfrastructureWorkspaceRoot()).toBe(resolve(origCwd));
  });

  it('setWorkspaceRoot updates BOUNDARY_WORKSPACE_ROOT', () => {
    const nested = join(tmpdir(), `boundary-ws-${Date.now()}`);
    mkdirSync(nested, { recursive: true });
    setWorkspaceRoot(nested);
    expect(getInfrastructureWorkspaceRoot()).toBe(resolve(nested));
    expect(inferProjectName()).toBe(basename(nested));
  });

  it('inferProjectName prefers the top-level project in infra.json', () => {
    const nested = join(tmpdir(), `boundary-ws-${Date.now()}-named`);
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'infra.json'), JSON.stringify({ project: 'my-site', infrastructure: {} }));
    setWorkspaceRoot(nested);
    expect(inferProjectName()).toBe('my-site');
  });

  it('inferProjectName falls back to the directory name when project is unset', () => {
    const nested = join(tmpdir(), `boundary-ws-${Date.now()}-unnamed`);
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'infra.json'), JSON.stringify({ infrastructure: {} }));
    setWorkspaceRoot(nested);
    expect(inferProjectName()).toBe(basename(nested));
  });

  it('inferProjectName rejects project values unsafe for labels', () => {
    const nested = join(tmpdir(), `boundary-ws-${Date.now()}-bad`);
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'infra.json'), JSON.stringify({ project: 'my "site"' }));
    setWorkspaceRoot(nested);
    expect(() => inferProjectName()).toThrow(/Invalid "project"/);
  });

  it('resolves .boundary storage paths under workspace', () => {
    const nested = join(tmpdir(), `boundary-ws-${Date.now()}`);
    mkdirSync(nested, { recursive: true });
    setWorkspaceRoot(nested);

    expect(getBoundaryDir()).toBe(resolve(nested, '.boundary'));
    expect(existsSync(getBoundaryDir())).toBe(true);
    expect(getBoundaryDbPath()).toBe(resolve(nested, '.boundary', 'boundary.db'));
    expect(getDeploymentWorkingDir('dev', 'hetzner')).toBe(
      resolve(nested, '.boundary', 'dev', 'hetzner')
    );
  });

  it('lists flat root config candidates', () => {
    setWorkspaceRoot(origCwd);
    const paths = getWorkspaceConfigPaths();
    expect(paths).toContain(resolve(origCwd, 'infra.json'));
    expect(paths).toContain(resolve(origCwd, 'infrastructure-config.json'));
  });

  it('resolves bundled versions.tf from package root', () => {
    const versionsPath = getBundledVersionsTfPath();
    expect(versionsPath).not.toBeNull();
    expect(versionsPath!.endsWith('versions.tf')).toBe(true);
    expect(existsSync(versionsPath!)).toBe(true);
  });

  it('resolveMigrationsDir points at a migrations sibling folder', () => {
    const fakeModule = join(origCwd, 'src', 'db', 'connection.ts');
    const migrationsDir = resolveMigrationsDir(pathToFileURL(fakeModule).href);
    expect(migrationsDir).toBe(resolve(origCwd, 'src', 'db', 'migrations'));
  });
});
