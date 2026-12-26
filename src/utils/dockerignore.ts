import fs from 'fs-extra';
import path from 'path';

interface IgnorePattern {
  regex: RegExp;
  exclusion: boolean;
}

/**
 * Translate one .dockerignore pattern to a regex, following Docker's
 * patternmatcher: `*` and `?` stay within a path segment, `**` crosses
 * segments, `[...]` is a character class, and `\` escapes.
 */
function patternToRegex(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end === -1) {
        out += '\\[';
      } else {
        let cls = pattern.slice(i + 1, end);
        if (cls.startsWith('!')) {
          cls = `^${cls.slice(1)}`;
        }
        out += `[${cls.replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else if (ch === '\\' && i + 1 < pattern.length) {
      i++;
      out += pattern[i]!.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    }
  }
  return new RegExp(`${out}$`);
}

/** Clean a pattern the way Docker does (filepath.Clean, no leading slash). */
function cleanPattern(raw: string): string {
  const cleaned = path.posix.normalize(raw);
  const trimmed = cleaned.replace(/\/+$/, '');
  return trimmed.length > 1 ? trimmed.replace(/^\/+/, '') : trimmed;
}

export class DockerIgnore {
  private readonly patterns: IgnorePattern[];

  constructor(contents: string) {
    this.patterns = [];
    for (const rawLine of contents.split(/\r?\n/)) {
      if (rawLine.startsWith('#')) {
        continue;
      }
      let line = rawLine.trim();
      if (!line) {
        continue;
      }
      let exclusion = false;
      if (line.startsWith('!')) {
        exclusion = true;
        line = line.slice(1).trim();
        if (!line) {
          continue;
        }
      }
      const cleaned = cleanPattern(line);
      if (cleaned === '.' || cleaned === '') {
        continue;
      }
      this.patterns.push({ regex: patternToRegex(cleaned), exclusion });
    }
  }

  /** True when some `!` pattern may re-include paths under an ignored directory. */
  get hasExclusions(): boolean {
    return this.patterns.some((p) => p.exclusion);
  }

  /**
   * Whether a context-relative path (forward slashes) is left out of the build
   * context. A pattern matches a path or any of its parent directories; the
   * last matching pattern wins.
   */
  ignores(relPath: string): boolean {
    const parts = relPath.split('/').filter(Boolean);
    const candidates = parts.map((_, idx) => parts.slice(0, idx + 1).join('/'));
    let ignored = false;
    for (const pattern of this.patterns) {
      if (candidates.some((candidate) => pattern.regex.test(candidate))) {
        ignored = !pattern.exclusion;
      }
    }
    return ignored;
  }
}

/**
 * Load the ignore file Docker would use: `<dockerfile>.dockerignore` next to
 * the Dockerfile wins over `<context>/.dockerignore`.
 */
export async function loadDockerIgnore(
  contextDir: string,
  dockerfilePath: string
): Promise<{ ignore: DockerIgnore; source: string | null }> {
  for (const candidate of [
    `${dockerfilePath}.dockerignore`,
    path.join(contextDir, '.dockerignore'),
  ]) {
    if (await fs.pathExists(candidate)) {
      return { ignore: new DockerIgnore(await fs.readFile(candidate, 'utf8')), source: candidate };
    }
  }
  return { ignore: new DockerIgnore(''), source: null };
}
