import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import {
  applyUserDataFiles,
  buildFilesInstallSnippet,
  FILES_BEGIN,
  FILES_END,
  injectFilesSnippet,
  MAX_FILE_BYTES,
  resolveDestination,
  resolveWorkspaceSource,
  UserDataFilesError,
  validateUserDataFiles,
} from '../src/utils/user-data-files';
import { MODULE_BEGIN, MODULE_END, CUSTOM_BEGIN, CUSTOM_END } from '../src/utils/user-data-assembler';

describe('user-data-files', () => {
  let workspaceRoot: string;

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-files-'));
  });

  afterEach(async () => {
    await fs.remove(workspaceRoot);
  });

  describe('resolveWorkspaceSource', () => {
    it('resolves a file under the workspace', async () => {
      const rel = path.join('secrets', 'app.env');
      await fs.ensureDir(path.join(workspaceRoot, 'secrets'));
      await fs.writeFile(path.join(workspaceRoot, rel), 'SECRET=1\n');
      const resolved = await resolveWorkspaceSource(workspaceRoot, './secrets/app.env');
      expect(resolved).toBe(await fs.realpath(path.join(workspaceRoot, rel)));
    });

    it('rejects path traversal outside the workspace', async () => {
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-outside-'));
      try {
        const outsideFile = path.join(outside, 'leak.txt');
        await fs.writeFile(outsideFile, 'nope');
        // Symlink inside workspace pointing outside
        const linkPath = path.join(workspaceRoot, 'escape');
        await fs.symlink(outsideFile, linkPath);
        await expect(resolveWorkspaceSource(workspaceRoot, 'escape')).rejects.toThrow(
          /escapes workspace/
        );
      } finally {
        await fs.remove(outside);
      }
    });

    it('rejects missing source', async () => {
      await expect(resolveWorkspaceSource(workspaceRoot, './missing.txt')).rejects.toThrow(
        /not found/
      );
    });
  });

  describe('resolveDestination', () => {
    it('expands absolute destinations with env placeholders', () => {
      const dest = resolveDestination(
        { source: './a', destination: '/home/${sudo_username}/app/.env' },
        { envVars: { sudo_username: 'deploy' } }
      );
      expect(dest).toBe('/home/deploy/app/.env');
    });

    it('resolves relative_to github-clone', () => {
      const dest = resolveDestination(
        {
          source: './.django',
          destination: '.compose/.production/.django',
          relative_to: 'github-clone',
        },
        { envVars: { sudo_username: 'deploy' }, githubClonePath: 'myapp' }
      );
      expect(dest).toBe('/home/deploy/myapp/.compose/.production/.django');
    });

    it('rejects relative destination without relative_to', () => {
      expect(() =>
        resolveDestination(
          { source: './a', destination: 'relative/path' },
          { envVars: { sudo_username: 'deploy' } }
        )
      ).toThrow(/absolute path/);
    });

    it('rejects absolute destination with relative_to github-clone', () => {
      expect(() =>
        resolveDestination(
          {
            source: './a',
            destination: '/etc/passwd',
            relative_to: 'github-clone',
          },
          { envVars: { sudo_username: 'deploy' } }
        )
      ).toThrow(/must be relative/);
    });
  });

  describe('injectFilesSnippet', () => {
    const snippet = `${FILES_BEGIN}\necho hi\n${FILES_END}`;

    it('injects after github-clone module end', () => {
      const script = [
        '#!/bin/bash',
        MODULE_BEGIN('github-clone'),
        'clone...',
        MODULE_END('github-clone'),
        CUSTOM_BEGIN,
        '# custom',
        CUSTOM_END,
        '',
      ].join('\n');
      const out = injectFilesSnippet(script, snippet);
      const ghEnd = out.indexOf(MODULE_END('github-clone'));
      const filesBegin = out.indexOf(FILES_BEGIN);
      const customBegin = out.indexOf(CUSTOM_BEGIN);
      expect(filesBegin).toBeGreaterThan(ghEnd);
      expect(filesBegin).toBeLessThan(customBegin);
    });

    it('injects before CUSTOM END when no github-clone', () => {
      const script = ['#!/bin/bash', CUSTOM_BEGIN, '# custom', CUSTOM_END, ''].join('\n');
      const out = injectFilesSnippet(script, snippet);
      expect(out.indexOf(FILES_BEGIN)).toBeLessThan(out.indexOf(CUSTOM_END));
      expect(out.indexOf(FILES_BEGIN)).toBeGreaterThan(out.indexOf(CUSTOM_BEGIN));
    });

    it('appends when no markers', () => {
      const script = '#!/bin/bash\necho start\n';
      const out = injectFilesSnippet(script, snippet);
      expect(out.trimEnd().endsWith(FILES_END)).toBe(true);
    });

    it('replaces an existing BOUNDARY-FILES block idempotently', () => {
      const script = [
        '#!/bin/bash',
        FILES_BEGIN,
        'echo old',
        FILES_END,
        'echo after',
      ].join('\n');
      const out = injectFilesSnippet(script, snippet);
      expect(out).toContain('echo hi');
      expect(out).not.toContain('echo old');
      expect((out.match(new RegExp(FILES_BEGIN, 'g')) || []).length).toBe(1);
    });
  });

  describe('applyUserDataFiles', () => {
    it('embeds file contents as base64 and installs to destination', async () => {
      await fs.writeFile(path.join(workspaceRoot, '.django'), 'SECRET_KEY=abc\n');
      const baseScript = [
        '#!/bin/bash',
        MODULE_BEGIN('github-clone'),
        'git clone ...',
        MODULE_END('github-clone'),
        CUSTOM_BEGIN,
        '# app',
        CUSTOM_END,
      ].join('\n');

      const result = await applyUserDataFiles({
        script: baseScript,
        files: [
          {
            source: './.django',
            destination: '.compose/.production/.django',
            relative_to: 'github-clone',
            mode: '0600',
          },
        ],
        workspaceRoot,
        envVars: { sudo_username: 'ubuntu' },
        githubClonePath: 'app',
      });

      expect(result.fileCount).toBe(1);
      expect(result.destinations[0]).toBe('/home/ubuntu/app/.compose/.production/.django');
      expect(result.script).toContain(FILES_BEGIN);
      expect(result.script).toContain(Buffer.from('SECRET_KEY=abc\n').toString('base64'));
      expect(result.script).toContain("base64 -d | tee '/home/ubuntu/app/.compose/.production/.django'");
    });

    it('hard-fails on missing source', async () => {
      await expect(
        applyUserDataFiles({
          script: '#!/bin/bash\n',
          files: [{ source: './nope', destination: '/tmp/x' }],
          workspaceRoot,
          envVars: {},
        })
      ).rejects.toThrow(UserDataFilesError);
    });

    it('hard-fails when a single file exceeds size limit', async () => {
      const big = Buffer.alloc(MAX_FILE_BYTES + 1, 0x61);
      await fs.writeFile(path.join(workspaceRoot, 'big.bin'), big);
      await expect(
        applyUserDataFiles({
          script: '#!/bin/bash\n',
          files: [{ source: './big.bin', destination: '/tmp/big.bin' }],
          workspaceRoot,
          envVars: {},
        })
      ).rejects.toThrow(/exceeds/);
    });
  });

  describe('validateUserDataFiles', () => {
    it('reports errors for invalid schema and missing files', async () => {
      const result = await validateUserDataFiles({
        files: [{ source: './missing', destination: '/tmp/x' }],
        workspaceRoot,
        envVars: {},
      });
      expect(result.errors.some((e) => /not found/.test(e))).toBe(true);
    });

    it('warns when relative_to github-clone has no clone path configured', async () => {
      await fs.writeFile(path.join(workspaceRoot, 'f.txt'), 'x');
      const result = await validateUserDataFiles({
        files: [
          {
            source: './f.txt',
            destination: 'f.txt',
            relative_to: 'github-clone',
          },
        ],
        workspaceRoot,
        envVars: { sudo_username: 'u' },
      });
      expect(result.warnings.some((w) => /defaulting clone path/.test(w))).toBe(true);
      expect(result.errors.length).toBe(0);
    });
  });

  describe('buildFilesInstallSnippet', () => {
    it('includes install, base64 decode, chown, and chmod', () => {
      const snippet = buildFilesInstallSnippet([
        {
          sourcePath: '/ws/a',
          destination: '/home/u/a',
          mode: '0600',
          owner: 'u',
          content: Buffer.from('hi'),
          size: 2,
        },
      ]);
      expect(snippet).toContain("boundary_files_dir '/home/u' 'u'");
      expect(snippet).toContain("chown 'u':'u'");
      expect(snippet).toContain("chmod '0600'");
      // The snippet ends up in user_data.tftpl, where ${…} is a Terraform interpolation.
      expect(snippet).not.toContain('${');
    });

    it('gives only the directories it creates to the owner', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'boundary-files-snippet-'));
      try {
        const app = path.join(root, 'app');
        await fs.mkdir(app);
        const bin = path.join(root, 'bin');
        await fs.mkdir(bin);
        // Fake chown: record the call instead of needing root.
        await fs.writeFile(
          path.join(bin, 'chown'),
          `#!/bin/sh\necho "$*" >> '${root}/chown.log'\n`,
          { mode: 0o755 }
        );
        const entry = (destination: string) => ({
          sourcePath: '/ws/x',
          destination,
          mode: '0600',
          owner: 'deploy',
          content: Buffer.from('X=1\n'),
          size: 4,
        });
        const nested = path.join(app, '.envs', '.production', '.env');
        const flat = path.join(app, 'app.conf');
        const snippet = buildFilesInstallSnippet([entry(nested), entry(flat)]);

        execFileSync('bash', ['-c', snippet], {
          env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
          stdio: 'ignore',
        });

        expect(await fs.readFile(nested, 'utf8')).toBe('X=1\n');
        expect((await fs.stat(path.join(app, '.envs'))).mode & 0o777).toBe(0o755);
        expect((await fs.readFile(path.join(root, 'chown.log'), 'utf8')).trim().split('\n')).toEqual([
          `-R deploy:deploy ${path.join(app, '.envs')}`,
          `deploy:deploy ${nested}`,
          `deploy:deploy ${flat}`,
        ]);
      } finally {
        await fs.remove(root);
      }
    });
  });
});
