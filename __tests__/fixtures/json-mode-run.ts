/** Runs a phase list in JSON mode whose phases write to stdout every way a real run does. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { enterJsonMode } from '../../src/utils/json-output';
import { MigrationRunLog } from '../../src/utils/migration-log';
import { RunEvents } from '../../src/utils/run-events';
import { runPhaseList } from '../../src/utils/phase-runner';
import { sshSpawn, sshSpawnWithInput, sshExec } from '../../src/utils/ssh-remote';
import { localSpawn } from '../../src/utils/local-exec';
import { logger } from '../../src/utils/logger';
import { Readable } from 'stream';
import type { MigrationRecord } from '../../src/db/migration-records';

enterJsonMode();
const log = new MigrationRunLog(fs.mkdtempSync(path.join(os.tmpdir(), 'json-mode-run-')), []);
const record = { id: 'r', status: 'running', completedPhases: [], details: {} } as unknown as MigrationRecord;
await runPhaseList({
  record,
  phases: ['stop', 'copy', 'start'],
  events: new RunEvents(log, 'archive'),
  mode: 'run',
  logDir: log.dir,
  ids: { archiveId: 'a1' },
  save: async () => {},
  resumeCommand: 'boundary-cli archive x --resume',
  run: async (phase) => {
    console.log(`console.log in ${phase}`);
    logger.info(`logger in ${phase}`);
    process.stdout.write(`stdout write in ${phase}\n`);
    if (phase === 'stop') await sshSpawn('example.test', 'root', 'true');
    if (phase === 'copy') await sshSpawnWithInput('example.test', 'root', 'cat', Readable.from(['x']));
    if (phase === 'start') {
      await sshExec('example.test', 'root', 'true');
      await localSpawn('sh', ['-c', 'echo local child']);
      const sink = log.sink('terraform apply');
      sink('stdout', 'terraform output line\n');
      sink.flush();
    }
  },
});
