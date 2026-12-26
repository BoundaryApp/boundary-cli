import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import { tmpdir } from 'os';
import type { MigrationRecord } from '../src/db/migration-records';
import type { ResolvedSha } from '../src/utils/deploy-sha';

const state = vi.hoisted(() => ({ root: '' }));
const fns = vi.hoisted(() => ({
  startDeployRecord: vi.fn(),
  resolveShippedSha: vi.fn(),
  saveMigration: vi.fn(async () => undefined),
  deploy: vi.fn(async (_opts: unknown) => undefined as unknown),
  records: [] as unknown[],
}));
const { startDeployRecord, resolveShippedSha, saveMigration, deploy } = fns;

/** Passes through to the real recorder unless a test replaces it. */
vi.mock('../src/utils/deploy-recorder', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/deploy-recorder')>('../src/utils/deploy-recorder');
  fns.startDeployRecord.mockImplementation((...args: Parameters<typeof actual.startDeployRecord>) =>
    actual.startDeployRecord(...args)
  );
  return { startDeployRecord: (...args: unknown[]) => fns.startDeployRecord(...args) };
});

const CLONE_SHA = 'c'.repeat(40);
const resolved: ResolvedSha = {
  sha: CLONE_SHA,
  ref: 'main',
  shaSource: 'github_clone_branch',
  onRemote: true,
  repo: 'acme/api',
  warnings: [],
};
vi.mock('../src/utils/deploy-sha', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/deploy-sha')>('../src/utils/deploy-sha');
  return { ...actual, resolveShippedSha: (...args: unknown[]) => fns.resolveShippedSha(...args) };
});

vi.mock('../src/utils/paths', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/paths')>('../src/utils/paths');
  return {
    ...actual,
    inferProjectName: () => 'api',
    getBoundaryLogsDir: () => path.join(state.root, '.boundary', 'logs'),
    getBoundaryDbPath: () => path.join(state.root, '.boundary', 'boundary.db'),
  };
});

vi.mock('../src/db/migration-records', async () => {
  const actual = await vi.importActual<typeof import('../src/db/migration-records')>('../src/db/migration-records');
  return {
    ...actual,
    listMigrations: async () => fns.records,
    saveMigration: () => fns.saveMigration(),
  };
});

vi.mock('../src/utils/server-ops', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/server-ops')>('../src/utils/server-ops');
  return {
    ...actual,
    buildServerContext: async (options: unknown, log: unknown) => ({
      options,
      command: 'restore',
      project: 'api',
      workspaceRoot: state.root,
      workingDir: path.join(state.root, '.boundary', 'staging', 'vultr'),
      config: { infrastructure: {} },
      migrate: { stop: [], start: [], data_paths: [] },
      host: '',
      identity: undefined,
      sshOpts: {},
      envVars: {},
      secretSources: [],
      workdir: undefined,
      log,
    }),
  };
});

vi.mock('../src/commands/archive', async () => {
  const actual = await vi.importActual<typeof import('../src/commands/archive')>('../src/commands/archive');
  return { ...actual, resolveStore: () => ({ root: '/store' }) };
});

vi.mock('../src/commands/deploy', () => ({
  DeployManager: class {
    deploy(opts: unknown) {
      return fns.deploy(opts);
    }
  },
}));

vi.mock('../src/utils/ssh-target', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/ssh-target')>('../src/utils/ssh-target');
  return { ...actual, resolvePublicIp: async () => '203.0.113.5' };
});

vi.mock('../src/utils/deploy-credentials', () => ({ sourceDeployCredentials: () => undefined }));

import { runRestore } from '../src/commands/restore';
import { openWorkspaceDatabase } from '../src/db/workspace-db';
import { latestDeployRecords } from '../src/db/deploy-records';
import { setInterrupting } from '../src/utils/interrupt-state';

function failedRestore(status: MigrationRecord['status'] = 'interrupted'): MigrationRecord {
  return {
    id: 'm1',
    project: 'api',
    environment: 'staging',
    provider: 'vultr',
    kind: 'restore',
    status,
    completedPhases: [],
    configSha256: 'cfg',
    snapshotIds: [],
    details: {
      phases: ['deploy'],
      restoreId: 'r1',
      archiveId: 'a1',
      storePath: '/store',
      compression: 'zstd',
      entries: [],
      restoredIndexes: [],
      imageDigests: {},
      appSteps: 'docker',
    },
  };
}

const dbPath = () => path.join(state.root, '.boundary', 'boundary.db');

describe('runRestore deploy record', () => {
  let spies: { mockRestore(): void }[] = [];
  beforeEach(async () => {
    state.root = await fs.mkdtemp(path.join(tmpdir(), 'boundary-restore-record-'));
    await fs.ensureDir(path.join(state.root, '.boundary'));
    fns.records = [failedRestore()];
    resolveShippedSha.mockImplementation(async () => resolved);
    deploy.mockReset();
    deploy.mockResolvedValue(undefined);
    startDeployRecord.mockClear();
    spies = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
  });

  // Not vi.restoreAllMocks(): it would also drop the pass-through implementations above.
  afterEach(async () => {
    for (const spy of spies) spy.mockRestore();
    await fs.remove(state.root);
  });

  it('records the restore, and its deploy phase writes no deploy record', async () => {
    const outcome = await runRestore({ environment: 'staging', provider: 'vultr', resume: true } as never);
    expect(outcome.status).toBe('completed');
    expect(startDeployRecord).toHaveBeenCalledTimes(1);
    expect(startDeployRecord.mock.calls[0]![0]).toMatchObject({
      command: 'restore',
      project: 'api',
      environment: 'staging',
      provider: 'vultr',
      resolved: expect.objectContaining({ sha: CLONE_SHA }),
    });
    expect(deploy).toHaveBeenCalledWith(expect.objectContaining({ recordDeploy: false }));

    const h = openWorkspaceDatabase(dbPath());
    try {
      const latest = latestDeployRecords(h.db, 'api').get('staging')!;
      expect(latest.last).toMatchObject({ command: 'restore', outcome: 'success', sha: CLONE_SHA });
    } finally {
      h.close();
    }
  });

  it('a failed restore finishes as failure', async () => {
    deploy.mockRejectedValueOnce(new Error('apply failed'));
    const outcome = await runRestore({ environment: 'staging', provider: 'vultr', resume: true } as never);
    expect(outcome.status).not.toBe('completed');
    const h = openWorkspaceDatabase(dbPath());
    try {
      expect(latestDeployRecords(h.db, 'api').get('staging')!.last.outcome).toBe('failure');
    } finally {
      h.close();
    }
  });

  it('a resume after an interrupted restore writes a new row and leaves the old one interrupted', async () => {
    const { startDeployRecord: realStart } = await vi.importActual<typeof import('../src/utils/deploy-recorder')>(
      '../src/utils/deploy-recorder'
    );
    const earlier = realStart({
      dbPath: dbPath(),
      project: 'api',
      environment: 'staging',
      provider: 'vultr',
      command: 'restore',
      resolved,
      now: () => new Date(Date.now() - 60_000),
    });
    earlier.finish('interrupted');

    await runRestore({ environment: 'staging', provider: 'vultr', resume: true } as never);

    const h = openWorkspaceDatabase(dbPath());
    try {
      const latest = latestDeployRecords(h.db, 'api').get('staging')!;
      expect(latest.last.id).not.toBe(earlier.id);
      expect(latest.last.outcome).toBe('success');
      expect(latest.lastSuccess?.id).toBe(latest.last.id);
      const old = h.db.$client.prepare(`SELECT outcome FROM deploy_records WHERE id = ?`).get(earlier.id);
      expect(old).toEqual({ outcome: 'interrupted' });
    } finally {
      h.close();
    }
  });

  it('keeps the resolved commit in the restore record for a later resume', async () => {
    const rec = failedRestore();
    fns.records = [rec];
    await runRestore({ environment: 'staging', provider: 'vultr', resume: true } as never);
    expect(rec.details['deployCommit']).toEqual({
      sha: CLONE_SHA,
      ref: 'main',
      shaSource: 'github_clone_branch',
      onRemote: true,
      repo: 'acme/api',
    });
  });

  it('a resume past the deploy phase reuses the commit the server cloned', async () => {
    const earlier = 'd'.repeat(40);
    const rec = failedRestore();
    rec.completedPhases = ['deploy'];
    rec.details['deployCommit'] = { sha: earlier, ref: 'main', shaSource: 'github_clone_branch', onRemote: true, repo: 'acme/api' };
    fns.records = [rec];
    resolveShippedSha.mockClear();
    await runRestore({ environment: 'staging', provider: 'vultr', resume: true } as never);
    expect(resolveShippedSha).not.toHaveBeenCalled();
    expect(startDeployRecord.mock.calls[0]![0]).toMatchObject({ resolved: expect.objectContaining({ sha: earlier }) });
  });

  it('a resume past the deploy phase without a kept commit records none', async () => {
    const rec = failedRestore();
    rec.completedPhases = ['deploy'];
    fns.records = [rec];
    resolveShippedSha.mockClear();
    await runRestore({ environment: 'staging', provider: 'vultr', resume: true } as never);
    expect(resolveShippedSha).not.toHaveBeenCalled();
    expect(startDeployRecord.mock.calls[0]![0]).toMatchObject({
      resolved: expect.objectContaining({ sha: null, shaSource: null }),
    });
  });

  it('marks the record interrupted on Ctrl-C', async () => {
    const recorder = { id: 'rec-1', finish: vi.fn(), discard: vi.fn() };
    startDeployRecord.mockImplementationOnce(() => recorder);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    let release!: () => void;
    deploy.mockImplementationOnce(async () => {
      process.emit('SIGINT');
      await new Promise<void>((resolve) => (release = resolve));
    });
    try {
      const run = runRestore({ environment: 'staging', provider: 'vultr', resume: true } as never);
      await vi.waitFor(() => expect(exit).toHaveBeenCalled());
      expect(recorder.finish).toHaveBeenCalledWith('interrupted');
      // process.exit is mocked, so let the run finish before its workspace is removed.
      setInterrupting(false);
      release();
      await run;
      expect(recorder.finish.mock.calls[0]).toEqual(['interrupted']);
    } finally {
      setInterrupting(false);
    }
  });
});
