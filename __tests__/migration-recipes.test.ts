import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import {
  migrationPhases,
  movePathProblems,
  volumeDevicePath,
  bindFstabLine,
  preflightScript,
  mountScript,
  copyScript,
  switchScript,
  unswitchScript,
  cleanupScript,
  serverStateScript,
  openWritersScript,
  volumeTarget,
  targetCollisions,
  shq
} from '../src/utils/migration-recipes';

function bashSyntaxOk(script: string): void {
  execFileSync('bash', ['-n'], { input: script });
}

describe('migrationPhases', () => {
  it('runs a resize in its own stop/start window', () => {
    expect(migrationPhases({ kind: 'resize', withResize: false, movePaths: [], snapshot: true })).toEqual([
      'snapshot',
      'resize-stop',
      'resize-apply',
      'resize-wait',
      'resize-start'
    ]);
  });

  it('resizes before any volume work when both are planned', () => {
    expect(
      migrationPhases({ kind: 'add-volume', withResize: true, movePaths: ['/srv/data'], snapshot: false })
    ).toEqual([
      'preflight',
      'resize-stop',
      'resize-apply',
      'resize-wait',
      'resize-start',
      'volume-apply',
      'volume-mount',
      'copy',
      'stop',
      'sync',
      'switch',
      'start'
    ]);
  });

  it('attaches through the server without stopping the app (Scaleway hot-plugs the volume)', () => {
    expect(
      migrationPhases({ kind: 'add-volume', withResize: false, movePaths: [], snapshot: true, attachedByServer: true })
    ).toEqual(['snapshot', 'volume-apply', 'volume-mount']);
  });

  it('creates and attaches the volume in the resize apply when the server attaches it', () => {
    expect(
      migrationPhases({ kind: 'add-volume', withResize: true, movePaths: ['/srv'], snapshot: true, attachedByServer: true })
    ).toEqual([
      'preflight', 'snapshot', 'resize-stop', 'resize-apply', 'resize-wait', 'resize-start',
      'volume-mount', 'copy', 'stop', 'sync', 'switch', 'start'
    ]);
  });

  it('only attaches and mounts when nothing moves', () => {
    expect(migrationPhases({ kind: 'add-volume', withResize: false, movePaths: [], snapshot: false })).toEqual([
      'volume-apply',
      'volume-mount'
    ]);
  });
});

describe('movePathProblems', () => {
  it('rejects paths under the mount directory and a mount directory inside a path', () => {
    expect(movePathProblems('/mnt/data', ['/mnt/data/x'])).toEqual(['/mnt/data/x is already under mount_directory /mnt/data']);
    expect(movePathProblems('/srv/app/vol', ['/srv/app'])).toEqual(['mount_directory /srv/app/vol is inside /srv/app']);
    expect(movePathProblems('/mnt/data/', ['/home/app/uploads'])).toEqual([]);
  });
});

describe('volumeDevicePath', () => {
  it('uses each provider\'s stable by-id name', () => {
    expect(volumeDevicePath('vultr_block_storage', { mount_id: 'ewr-abc123' })).toBe('/dev/disk/by-id/virtio-ewr-abc123');
    expect(volumeDevicePath('hcloud_volume', { linux_device: '/dev/disk/by-id/scsi-0HC_Volume_42' })).toBe(
      '/dev/disk/by-id/scsi-0HC_Volume_42'
    );
    expect(volumeDevicePath('scaleway_block_volume', { id: 'fr-par-1/11111111-2222-3333-4444-555555555555' })).toBe(
      '/dev/disk/by-id/scsi-0SCW_sbs_volume-11111111-2222-3333-4444-555555555555'
    );
    expect(volumeDevicePath('digitalocean_volume', { name: 'appdevvolume' })).toBe(
      '/dev/disk/by-id/scsi-0DO_Volume_appdevvolume'
    );
  });

  it('refuses when state lacks the field', () => {
    expect(() => volumeDevicePath('vultr_block_storage', {})).toThrow(/mount_id/);
  });
});

describe('server scripts', () => {
  const paths = ['/home/app/app/uploads', "/srv/it's"];
  const scripts = {
    preflight: preflightScript({ movePaths: paths, sizeGb: 40 }),
    mount: mountScript({ migrationId: 'm1', device: '/dev/disk/by-id/virtio-x', mountDirectory: '/mnt/data', sizeGb: 40 }),
    copy: copyScript({ movePaths: paths, mountDirectory: '/mnt/data', final: false }),
    sync: copyScript({ movePaths: paths, mountDirectory: '/mnt/data', final: true }),
    switch: switchScript({ migrationId: 'm1', movePaths: paths, mountDirectory: '/mnt/data' }),
    unswitch: unswitchScript({ migrationId: 'm1', movePaths: paths, mountDirectory: '/mnt/data' }),
    cleanup: cleanupScript({ migrationId: 'm1', movePaths: paths })
  };

  it.each(Object.entries(scripts))('%s is valid bash that refuses to run as non-root', (_name, script) => {
    bashSyntaxOk(script);
    expect(script).toMatch(/^set -euo pipefail/);
    expect(script).toContain('must run as root');
  });

  it('quotes paths for bash', () => {
    expect(shq("it's")).toBe(`'it'\\''s'`);
    expect(scripts.copy).toContain(`PATHS=('/home/app/app/uploads' '/srv/it'\\''s')`);
  });

  it('only deletes on the final copy', () => {
    expect(scripts.copy).not.toContain('--delete');
    expect(scripts.sync).toContain('rsync -aHAX --numeric-ids --stats --delete');
  });

  it('bind-mounts each copy with an fstab line that waits for the volume', () => {
    expect(bindFstabLine('/mnt/data', '/home/app/app/uploads')).toBe(
      '/mnt/data/uploads /home/app/app/uploads none bind,nofail,x-systemd.requires-mounts-for=/mnt/data 0 0'
    );
    expect(scripts.switch).toContain(`'/mnt/data/uploads /home/app/app/uploads none bind`);
  });

  it('only formats a blank device of the expected size', () => {
    expect(scripts.mount).toContain('if [ -z "$fstype" ]; then');
    expect(scripts.mount).toContain('not formatting it');
  });

  it('times each rsync with markers the run log turns into spans', () => {
    expect(scripts.copy).toContain('mark begin "rsync $p"');
    expect(scripts.copy).toContain('mark end "rsync $p"');
  });

  it('names the line and command that failed', () => {
    // Shadow id so the root check passes, then fail on purpose.
    const script = `id() { echo 0; }\n${cleanupScript({ migrationId: 'm1', movePaths: [] })}false\n`;
    const r = spawnSync('bash', ['--norc', '--noprofile', '-s'], { input: script, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/ERROR: line \d+: false \(exit 1\)/);
  });

  it('server state script is valid bash that never stops early', () => {
    const script = serverStateScript({ mountDirectory: '/mnt/data', movePaths: ["/srv/it's"] });
    bashSyntaxOk(script);
    expect(script).not.toContain('set -e');
  });

  it.skipIf(process.getuid?.() === 0)('exits before touching anything when not root', () => {
    const r = spawnSync('bash', ['--norc', '--noprofile', '-s'], { input: scripts.cleanup, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('ERROR: must run as root');
    expect(r.stdout).toBe('');
  });
});

describe('Docker volume moves', () => {
  const dv = '/var/lib/docker/volumes/app_production_data/_data';

  it('puts a Docker volume copy under the volume name', () => {
    expect(volumeTarget('/mnt/data', dv)).toBe('/mnt/data/app_production_data');
    expect(targetCollisions([dv, '/srv/app_production_data'])).toEqual([
      `${dv} and /srv/app_production_data would both land at <mount_directory>/app_production_data`,
    ]);
    expect(targetCollisions([dv, '/var/lib/docker/volumes/app_media/_data'])).toEqual([]);
  });

  it('copies and bind-mounts to the per-path targets', () => {
    const copy = copyScript({ movePaths: [dv], mountDirectory: '/mnt/data', final: false });
    expect(copy).toContain("TARGETS=('/mnt/data/app_production_data')");
    const sw = switchScript({ migrationId: 'm1', movePaths: [dv], mountDirectory: '/mnt/data' });
    expect(sw).toContain(`'/mnt/data/app_production_data ${dv} none bind,nofail,x-systemd.requires-mounts-for=/mnt/data 0 0'`);
    expect(sw).toContain('docker_requires_mounts');
    expect(sw).toContain('RequiresMountsFor=');
    bashSyntaxOk(copy);
    bashSyntaxOk(sw);
  });

  it('removes the Docker drop-in on rollback', () => {
    const un = unswitchScript({ migrationId: 'm1', movePaths: [dv], mountDirectory: '/mnt/data' });
    expect(un).toContain('rm -f "/etc/systemd/system/docker.service.d/boundary-volume-$MIGRATION_ID.conf"');
    bashSyntaxOk(un);
  });

  it('has a valid open-writers check', () => {
    bashSyntaxOk(openWritersScript({ movePaths: [dv, '/srv/uploads'] }));
  });
});

