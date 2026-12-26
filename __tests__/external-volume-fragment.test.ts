import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';

const fragment = fs.readFileSync(path.join(__dirname, '..', 'user-data-modules', 'external-volume', 'fragment.sh'), 'utf8');

/** The scaleway_volume_device function from the fragment, as bash source. */
function scalewayFunction(): string {
  const m = /^scaleway_volume_device\(\) \{\n[\s\S]*?\n\}\n/m.exec(fragment);
  if (!m) throw new Error('scaleway_volume_device not found in the external-volume fragment');
  return m[0];
}

/**
 * Run scaleway_volume_device against a fake by-id directory. `lsblk` and `findmnt` are stubbed:
 * the root filesystem is on sda1 (parent sda), and `mounted` lists disks that have a mountpoint.
 */
function pick(byId: string, mounted: string[] = []): string {
  const stubs = `
findmnt() { echo /dev/sda1; }
lsblk() {
  case "$*" in
    *PKNAME*) echo sda ;;
    *MOUNTPOINTS*) for d in ${mounted.map((m) => `'${m}'`).join(' ')}; do [ "$(basename "$3")" = "$d" ] && echo /x; done; true ;;
  esac
}
`;
  return execFileSync('bash', ['-c', `${stubs}\n${scalewayFunction()}\nscaleway_volume_device "$1"`, 'test', byId], {
    encoding: 'utf8',
  }).trim();
}

describe('external-volume fragment: Scaleway device', () => {
  let dir: string;
  let byId: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scw-byid-'));
    byId = path.join(dir, 'by-id');
    await fs.ensureDir(byId);
    for (const d of ['sda', 'sda1', 'sdb', 'sdc']) await fs.writeFile(path.join(dir, d), '');
  });
  afterEach(async () => {
    await fs.remove(dir);
  });

  const link = (name: string, target: string) => fs.symlink(path.join(dir, target), path.join(byId, name));

  it('picks the SBS data volume, skipping the root disk and partition links', async () => {
    await link('scsi-0SCW_sbs_volume-root', 'sda');
    await link('scsi-0SCW_sbs_volume-root-part1', 'sda1');
    await link('scsi-0SCW_sbs_volume-data', 'sdb');
    expect(pick(byId)).toBe(path.join(fs.realpathSync(dir), 'sdb'));
  });

  it('skips a disk that is already mounted', async () => {
    await link('scsi-0SCW_sbs_volume-root', 'sda');
    await link('scsi-0SCW_sbs_volume-a', 'sdb');
    await link('scsi-0SCW_sbs_volume-b', 'sdc');
    expect(pick(byId, ['sdb'])).toBe(path.join(fs.realpathSync(dir), 'sdc'));
  });

  it('prints nothing when only the root volume is there', async () => {
    await link('scsi-0SCW_sbs_volume-root', 'sda');
    expect(pick(byId)).toBe('');
  });
});
