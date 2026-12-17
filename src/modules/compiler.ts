import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkItem } from './helpers';
import { isSubPath, runCmd } from '../core/util';
import type { CandidateItem } from '../core/types';

// A build directory can contain live databases, deployment keys and final releases.
// Never offer the directory itself. Only consider Git-ignored, untracked outputs.
const LIMIT = 20000;
const ignored = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
  'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--'];
const outputPattern = /(?:^|\/)(?:(?:bin|obj)\/(?:Release|Debug)\/.+\.(?:dll|pdb|resources)|target\/(?:classes|test-classes)\/.+\.class|target\/(?:debug|release)\/deps\/lib[\w-]+-[a-f0-9]{12,20}\.(?:rmeta|rlib))$/;

function regular(file: string): fs.Stats | null {
  try {
    const s = fs.lstatSync(file);
    return s.isFile() && s.nlink === 1 && fs.realpathSync.native(file) === file ? s : null;
  } catch { return null; }
}

function magic(file: string, signature: Buffer): boolean {
  const bytes = Buffer.alloc(signature.length);
  const fd = fs.openSync(file, 'r');
  try { return fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length && bytes.equals(signature); }
  finally { fs.closeSync(fd); }
}

function dotnetList(root: string, config: string): Set<string> {
  const paths = new Set<string>();
  if (!fs.readdirSync(root).some(n => n.endsWith('.csproj') && regular(path.join(root, n)))) return paths;
  const stack = [path.join(root, 'obj', config)];
  for (let n = 0; stack.length && n < 200; n++) {
    const dir = stack.pop()!;
    if (fs.realpathSync.native(dir) !== dir) continue;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const filename = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(filename);
      if (e.isFile() && e.name.endsWith('.csproj.FileListAbsolute.txt') && (regular(filename)?.size ?? Infinity) < 8_000_000) {
        for (const line of fs.readFileSync(filename, 'utf8').split(/\r?\n/)) paths.add(line);
      }
    }
  }
  return paths;
}

export async function compilerItems(repo: string, now: number): Promise<CandidateItem[]> {
  if (!fs.existsSync(path.join(repo, '.git')) || fs.realpathSync.native(repo) !== repo) return [];
  const git = await runCmd('git', ignored, { cwd: repo, timeoutMs: 8000 });
  if (!git.ok) return [];
  const outputs = git.stdout.split('\0').filter(f => outputPattern.test(f)).sort();
  if (outputs.length > LIMIT) return [];
  const groups = new Map<string, { files: string[]; bytes: number; hash: ReturnType<typeof createHash> }>();
  const lists = new Map<string, Set<string>>();
  for (const rel of outputs) {
    if (/(^|\/)(?:publish|release-bundle|uploads|wwwroot|fixtures|vendor|node_modules|\.git|\.worktrees|\.claude)(\/|$)/i.test(rel)) continue;
    const file = path.resolve(repo, rel);
    if (!isSubPath(repo, file)) continue;
    const stat = regular(file);
    if (!stat || !stat.size || now - stat.mtimeMs < 86400000) continue;
    const match = rel.match(outputPattern)!;
    const project = path.resolve(repo, rel.slice(0, match.index));
    const outputParts = rel.slice(match.index!).split(/[\\/]/).filter(Boolean);
    let kind: string;
    try {
      if (rel.endsWith('.class')) {
        kind = 'Java';
        if (!regular(path.join(project, 'pom.xml')) || !magic(file, Buffer.from('cafebabe', 'hex'))) continue;
      } else if (/\.r(meta|lib)$/.test(rel)) {
        kind = 'Rust';
        if (!regular(path.join(project, 'Cargo.toml')) || !regular(path.join(project, 'target/.rustc_info.json')) ||
            !magic(file, Buffer.from(rel.endsWith('.rlib') ? '!<arch>\n' : 'rust'))) continue;
      } else {
        kind = '.NET';
        const config = outputParts[1];
        if (!['Debug', 'Release'].includes(config)) continue;
        const key = path.join(project, 'obj', config);
        if (!lists.has(key)) lists.set(key, dotnetList(project, config));
        if (!lists.get(key)!.has(file)) continue;
      }
    } catch { continue; }
    const key = `${kind} · ${path.basename(repo)}${project === repo ? '' : '/' + path.relative(repo, project)}`;
    const group = groups.get(key) ?? { files: [], bytes: 0, hash: createHash('sha256') };
    group.files.push(file);
    group.bytes += Number.isFinite(stat.blocks) ? stat.blocks * 512 : stat.size;
    group.hash.update(JSON.stringify([file, stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs]));
    groups.set(key, group);
  }
  return Array.from(groups, ([label, g]) => mkItem({
    module: 'project-residue', category: '编译中间文件', label, paths: g.files, kind: 'group',
    count: g.files.length, detail: g.files.slice(0, 10).join('\n'), risk: 'caution', defaultSelected: false,
    strategy: process.platform === 'darwin' ? 'quarantine' : 'info', bytes: g.bytes,
    meta: { buildRoot: repo, buildKey: g.hash.digest('hex') },
  }));
}

export async function buildStillIdle(item: CandidateItem): Promise<boolean> {
  const repo = item.meta?.buildRoot;
  if (typeof repo !== 'string' || process.platform !== 'darwin') return false;
  try {
    const latest = (await compilerItems(repo, Date.now())).find(i => i.id === item.id);
    if (!latest || latest.meta?.buildKey !== item.meta?.buildKey || JSON.stringify(latest.paths) !== JSON.stringify(item.paths)) return false;
    const files = await runCmd('/usr/sbin/lsof', ['-nP', '-Fn'], { timeoutMs: 10000 });
    return files.ok && !files.stderr && files.stdout.includes('n/') && !files.stdout.split('\n').some(s => s === 'n' + repo || s.startsWith('n' + repo + '/'));
  } catch { return false; }
}
