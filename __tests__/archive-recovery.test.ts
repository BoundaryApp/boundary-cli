import { describe, it, expect } from 'vitest';
import {
  lockOnResume,
  restartAfterFailure,
  interruptedMessage,
  phasesAfterRestart,
  deleteArchiveDecision,
  restoreStopProblem,
  cloudInitProblem,
  type ArchiveEntry,
} from '../src/utils/archive-format';

const entry = (index: number, sha256?: string): ArchiveEntry => ({
  index,
  source: `/srv/${index}`,
  role: 'data',
  kind: 'dir',
  serverPath: `/srv/${index}`,
  bytes: 1,
  files: 1,
  stream: `data/${index}.tar.zst`,
  ...(sha256 ? { sha256 } : {}),
});

describe('phasesAfterRestart', () => {
  it('forgets every copied stream once the app has run again, so resume copies all of them', () => {
    const entries = [entry(0, 'a'.repeat(64)), entry(1)];
    const completed = phasesAfterRestart(['snapshot', 'stop', 'copy'], entries);
    expect(completed).toEqual(['snapshot']);
    expect(entries.every((e) => e.sha256 === undefined)).toBe(true);
  });

  it('sends a failed verification back through copy', () => {
    const entries = [entry(0, 'a'.repeat(64))];
    expect(phasesAfterRestart(['stop', 'copy'], entries)).toEqual([]);
  });
});

describe('deleteArchiveDecision', () => {
  it('refuses to delete the archive the environment is archived as', () => {
    expect(deleteArchiveDecision({ archivedId: 'a1', id: 'a1', forget: false })).toBe('refuse');
  });

  it('deletes it and marks the environment no longer archived with --forget', () => {
    expect(deleteArchiveDecision({ archivedId: 'a1', id: 'a1', forget: true })).toBe('delete-and-forget');
  });

  it('deletes an older archive', () => {
    expect(deleteArchiveDecision({ archivedId: 'a2', id: 'a1', forget: false })).toBe('delete');
    expect(deleteArchiveDecision({ archivedId: null, id: 'a1', forget: false })).toBe('delete');
  });
});

describe('restoreStopProblem', () => {
  it('fails the Docker default stop when the new server runs no containers', () => {
    expect(restoreStopProblem({ appSteps: 'docker', containers: 0 })).toMatch(/no containers/);
  });

  it('accepts running containers or configured steps', () => {
    expect(restoreStopProblem({ appSteps: 'docker', containers: 3 })).toBeNull();
    expect(restoreStopProblem({ appSteps: 'config', containers: 0 })).toBeNull();
  });
});

describe('cloudInitProblem', () => {
  it('reports a cloud-init run that ended in error', () => {
    expect(cloudInitProblem('status: error\n')).toMatch(/error/);
  });

  it('accepts done, and a server without cloud-init', () => {
    expect(cloudInitProblem('status: done\n')).toBeNull();
    expect(cloudInitProblem('no-cloud-init\n')).toBeNull();
  });
});

describe('interruptedMessage', () => {
  it('tells an interrupted archive run that the app may be stopped and how to continue', () => {
    expect(interruptedMessage('archive', 'production', 'hetzner', 'run')).toEqual([
      'Interrupted. Releasing the server lock before exiting.',
      'The app may still be stopped. `boundary-cli archive production hetzner --resume` continues from the interrupted phase.',
    ]);
  });

  it('gives a restore the restore command', () => {
    expect(interruptedMessage('restore', 'production', 'hetzner', 'resume')[1]).toContain('`boundary-cli restore production hetzner --resume`');
  });

  it('only mentions the lock for modes that change nothing', () => {
    expect(interruptedMessage('archive', 'production', 'hetzner', 'dry-run')).toEqual(['Interrupted. Releasing the server lock before exiting.']);
  });
});

describe('restartAfterFailure', () => {
  it('saves the record without stop, copy and verify-archive before the app starts again', async () => {
    const record = { completedPhases: ['snapshot', 'stop'] };
    const entries = [entry(0, 'a'.repeat(64))];
    const events: string[] = [];
    await restartAfterFailure(record, entries, {
      save: async () => void events.push(`save ${record.completedPhases.join(',')} ${entries[0]!.sha256 ?? 'none'}`),
      start: async () => void events.push('start'),
    });
    expect(events).toEqual(['save snapshot none', 'start']);
  });

  it('keeps the saved record when the start is cut short', async () => {
    const record = { completedPhases: ['snapshot', 'stop', 'copy'] };
    const saved: string[][] = [];
    await expect(
      restartAfterFailure(record, [], {
        save: async () => void saved.push([...record.completedPhases]),
        start: async () => {
          throw new Error('killed');
        },
      })
    ).rejects.toThrow('killed');
    expect(saved).toEqual([['snapshot']]);
  });
});

describe('lockOnResume', () => {
  it('takes the lock when a resumed archive stopped the app and has not reached destroy', () => {
    expect(lockOnResume('archive', ['snapshot', 'stop'])).toBe(true);
    expect(lockOnResume('archive', ['snapshot'])).toBe(false);
    expect(lockOnResume('archive', ['snapshot', 'stop', 'copy', 'verify-archive', 'destroy'])).toBe(false);
  });

  it('does not take the lock when only destroy is left, since the server may be gone', () => {
    expect(lockOnResume('archive', ['snapshot', 'stop', 'copy', 'verify-archive'])).toBe(false);
  });

  it('takes the lock when a resumed restore stopped the app and has not started it', () => {
    expect(lockOnResume('restore', ['deploy', 'wait', 'stop'])).toBe(true);
    expect(lockOnResume('restore', ['deploy', 'wait'])).toBe(false);
    expect(lockOnResume('restore', ['deploy', 'wait', 'stop', 'extract', 'start'])).toBe(false);
  });
});
