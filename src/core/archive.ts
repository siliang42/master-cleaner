import fs, { Stats } from 'node:fs';
import { promises as io } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createGzip, createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Transform, Writable } from 'node:stream';
import { Safety } from './safety';
import type { CandidateItem } from './types';

const safety = new Safety(process.platform);
const runFile = promisify(execFile);
const options = { timeout: 15000, maxBuffer: 32 * 1024 * 1024 };
const allocated = (s: Stats) => Number.isFinite(s.blocks) ? s.blocks * 512 : s.size;
const identity = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.nlink].join(':');
export class ArchiveError extends Error {}
function check(ok: unknown, code = 'changed'): asserts ok {
  if (!ok) throw new ArchiveError(code);
}

// Generate the scan snapshot on the server. Neither the path nor the fingerprint
// is accepted from a client requesting an operation.
export function archiveInfo(file: string) {
  try {
    if (/[\x00-\x1f\x7f]/.test(file) || !/\.(img|iso|tar|log|csv|jsonl|sql)$/i.test(file) || !safety.verdict(file).ok ||
        fs.realpathSync.native(file) !== file || fs.existsSync(file + '.gz')) return {};
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.nlink !== 1 || !s.size || !allocated(s)) return {};
    return { archiveKey: identity(s), allocated: allocated(s),
      replaceable: process.platform === 'darwin' && /\.(img|iso|tar)$/i.test(file) && s.uid === process.getuid?.() };
  } catch { return {}; }
}

async function requireIdle(file: string) {
  // Replacement is macOS only. Any incomplete probe leaves the original alone.
  try {
    const [files, mounts, attrs] = await Promise.all([
      runFile('/usr/sbin/lsof', ['-nP', '-Fpn'], options),
      runFile('/usr/bin/hdiutil', ['info'], options),
      runFile('/usr/bin/xattr', [file], options),
    ]);
    check(!files.stderr && files.stdout.includes('\np') && !files.stdout.split('\n').includes('n' + file), 'busy');
    check(!mounts.stderr && mounts.stdout.length && !mounts.stdout.includes(path.basename(file)), 'busy');
    check(!attrs.stdout.includes('com.apple.ResourceFork'), 'busy');
    // In a repository, only explicitly ignored build products may be replaced.
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, '.git'))) {
        await runFile('/usr/bin/git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', dir, 'check-ignore', '-q', '--', file], options);
        break;
      }
      if (path.dirname(dir) === dir) break;
    }
  } catch { throw new ArchiveError('busy'); }
}

function assertSame(file: string, expected: Stats) {
  check(safety.verdict(file).ok && fs.realpathSync.native(file) === file && identity(fs.lstatSync(file)) === identity(expected));
}

async function syncDirectory(dir: string) {
  const handle = await io.open(dir, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function archiveFile(item: CandidateItem, replace = false) {
  const src = item.path;
  check(src && item.kind === 'file' && item.module === 'large-files' && !item.duplicate && item.strategy !== 'info', 'unsupported');
  const info = archiveInfo(src);
  check(info.archiveKey && info.archiveKey === item.meta?.archiveKey && (!replace || info.replaceable));
  const dir = path.dirname(src);
  const dest = src + '.gz';
  const tmp = path.join(dir, `.mc-${randomUUID()}.partial`);
  check(safety.verdict(dest).ok && safety.verdict(tmp).ok, 'unsupported');
  const before = await io.lstat(src);
  check(identity(before) === info.archiveKey && before.size === item.meta?.logicalSize);
  const space = await io.statfs(dir);
  check(space.bavail * space.bsize > before.size * 1.01 + 64 * 1024 * 1024, 'space');
  if (replace) await requireIdle(src);
  const hash = createHash('sha256');
  const restored = createHash('sha256');
  let length = 0;
  let own: Stats | undefined;
  try {
    assertSame(src, before);
    const handle = await io.open(tmp, 'wx', 0o600);
    try {
      own = await handle.stat();
      const input = fs.createReadStream(src, { flags: 'r' });
      await pipeline(input, new Transform({ transform(chunk, _, next) {
        hash.update(chunk); next(null, chunk);
      } }), createGzip({ level: 1 }), fs.createWriteStream(tmp, { fd: handle.fd, autoClose: false }));
      await handle.sync();
      own = await handle.stat();
    } finally { await handle.close(); }
    assertSame(tmp, own);
    assertSame(src, before);
    check(allocated(own) > 0 && allocated(own) < allocated(before), 'no-gain');
    const original = await io.open(src, 'r');
    try {
      check(identity(await original.stat()) === identity(before));
      await pipeline(fs.createReadStream(tmp), createGunzip(), new Writable({
        write(chunk: Buffer, _, next) {
          const compare = async () => {
            const buf = Buffer.allocUnsafe(chunk.length);
            const { bytesRead } = await original.read(buf, 0, buf.length, length);
            check(bytesRead === chunk.length && chunk.equals(buf), 'verify');
            restored.update(chunk); length += chunk.length;
          };
          compare().then(() => next(), next);
        },
      }));
    } finally { await original.close(); }
    const sha256 = hash.digest('hex');
    check(length === before.size && restored.digest('hex') === sha256, 'verify');
    assertSame(src, before);
    assertSame(tmp, own);
    // Hard-link publication is exclusive: an existing archive is never overwritten.
    await io.link(tmp, dest);
    const linked = await io.lstat(dest);
    check(linked.dev === own.dev && linked.ino === own.ino && linked.size === own.size && linked.mtimeMs === own.mtimeMs);
    assertSame(tmp, linked);
    fs.unlinkSync(tmp);
    const published = await io.lstat(dest);
    check(published.ino === own.ino && published.dev === own.dev && published.nlink === 1 && published.mtimeMs === own.mtimeMs);
    own = undefined;
    if (replace) {
      await syncDirectory(dir);
      await requireIdle(src);
      assertSame(dest, published);
      assertSame(src, before);
      fs.unlinkSync(src);
      // The archive was synced before unlink. A late sync failure may retain both copies.
      await syncDirectory(dir).catch(() => undefined);
    }
    return { sha256, length, allocated: allocated(before), compressed: allocated(published), replaced: replace };
  } finally {
    if (own) {
      const leftover = await io.lstat(tmp).catch(() => null);
      if (leftover && leftover.ino === own.ino && leftover.dev === own.dev) {
        assertSame(tmp, leftover);
        fs.unlinkSync(tmp);
      }
    }
  }
}
