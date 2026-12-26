import { describe, it, expect } from 'vitest';
import { imageScript, parseImageReport, imageReportProblems } from '../src/utils/archive-format';

const T = '\t';
const line = (...f: string[]) => ['image', ...f].join(T);
const recorded = {
  'gcr.io/zenika-hub/alpine-chrome:124': 'gcr.io/zenika-hub/alpine-chrome@sha256:aaa',
  'ghcr.io/karakeep-app/karakeep:release': 'ghcr.io/karakeep-app/karakeep@sha256:bbb',
};

describe('imageScript', () => {
  it('pulls each image quietly and falls back to a local copy', () => {
    const s = imageScript(['a/b:1', "odd'name"], 'pull');
    expect(s).toContain("for img in 'a/b:1' 'odd'\\''name'; do");
    expect(s).toContain('docker pull -q "$img"');
    expect(s).toContain('docker image inspect "$img"');
    expect(s).toContain('echo no-docker');
  });

  it('checks the registry without pulling in check mode', () => {
    const s = imageScript(['a/b:1'], 'check');
    expect(s).toContain('docker manifest inspect "$img"');
    expect(s).not.toContain('docker pull');
    expect(s).toContain('echo no-manifest');
  });
});

describe('parseImageReport', () => {
  it('reads one line per image', () => {
    const out = [
      line('a:1', 'ok', 'a@sha256:1 mirror/a@sha256:1', ''),
      line('b:2', 'failed', '', 'Error response from daemon: requires billing'),
      'noise',
    ].join('\n');
    expect(parseImageReport(out)).toEqual({
      docker: true,
      manifest: true,
      results: [
        { image: 'a:1', status: 'ok', digests: ['a@sha256:1', 'mirror/a@sha256:1'], message: '' },
        { image: 'b:2', status: 'failed', digests: [], message: 'Error response from daemon: requires billing' },
      ],
    });
  });

  it('notices a server without Docker or without docker manifest', () => {
    expect(parseImageReport('no-docker\n')).toEqual({ docker: false, manifest: true, results: [] });
    expect(parseImageReport('no-manifest\n')).toEqual({ docker: true, manifest: false, results: [] });
  });
});

describe('imageReportProblems', () => {
  it('stops a restore when an image cannot be pulled', () => {
    const report = parseImageReport(
      [
        line('gcr.io/zenika-hub/alpine-chrome:124', 'failed', '', 'requires billing to be enabled'),
        line('ghcr.io/karakeep-app/karakeep:release', 'ok', 'ghcr.io/karakeep-app/karakeep@sha256:bbb', ''),
      ].join('\n')
    );
    const p = imageReportProblems(report, recorded, 'pull');
    expect(p.warnings).toEqual([]);
    expect(p.errors).toHaveLength(1);
    expect(p.errors[0]).toContain('gcr.io/zenika-hub/alpine-chrome:124');
    expect(p.errors[0]).toContain('requires billing to be enabled');
    expect(p.errors[0]).toContain('gcr.io/zenika-hub/alpine-chrome@sha256:aaa');
  });

  it('accepts a local copy tagged under the same name, with a warning', () => {
    const report = parseImageReport(
      line('gcr.io/zenika-hub/alpine-chrome:124', 'local', 'zenika/alpine-chrome@sha256:ccc', 'denied')
    );
    const p = imageReportProblems(report, recorded, 'pull');
    expect(p.errors).toEqual([]);
    expect(p.warnings.join('\n')).toContain('copy already on the server');
    expect(p.warnings.join('\n')).toContain('different image than at archive time');
  });

  it('warns when a tag now resolves to a different image', () => {
    const report = parseImageReport(line('ghcr.io/karakeep-app/karakeep:release', 'ok', 'ghcr.io/karakeep-app/karakeep@sha256:new', ''));
    const p = imageReportProblems(report, recorded, 'pull');
    expect(p.errors).toEqual([]);
    expect(p.warnings).toHaveLength(1);
    expect(p.warnings[0]).toContain('ghcr.io/karakeep-app/karakeep:release');
    expect(p.warnings[0]).toContain('sha256:bbb');
  });

  it('matches a recorded digest by its sha256, whatever repository name it was recorded under', () => {
    const report = parseImageReport(line('ghcr.io/karakeep-app/karakeep:release', 'ok', 'mirror.example.com/karakeep@sha256:bbb', ''));
    expect(imageReportProblems(report, recorded, 'pull')).toEqual({ errors: [], warnings: [] });
  });

  it('warns rather than fails when the new server has no Docker', () => {
    const p = imageReportProblems({ docker: false, manifest: true, results: [] }, recorded, 'pull');
    expect(p.errors).toEqual([]);
    expect(p.warnings[0]).toContain("Docker isn't installed");
  });

  it('only warns in check mode, before archive stops anything', () => {
    const report = parseImageReport(line('gcr.io/zenika-hub/alpine-chrome:124', 'failed', '', 'requires billing'));
    const p = imageReportProblems(report, recorded, 'check');
    expect(p.errors).toEqual([]);
    expect(p.warnings).toHaveLength(1);
    expect(p.warnings[0]).toContain('gcr.io/zenika-hub/alpine-chrome:124');
    expect(p.warnings[0]).toContain('restore');
  });

  it('says so when the server cannot check registries', () => {
    const p = imageReportProblems({ docker: true, manifest: false, results: [] }, recorded, 'check');
    expect(p.warnings[0]).toContain('docker manifest');
  });

  it('reports nothing when there are no images', () => {
    expect(imageReportProblems({ docker: true, manifest: true, results: [] }, {}, 'pull')).toEqual({ errors: [], warnings: [] });
  });
});
