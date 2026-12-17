const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const { createHash, randomBytes } = require('node:crypto');
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mc-check-'));
process.env.HOME = process.env.USERPROFILE = dir;
process.env.MC_DATA_DIR = path.join(dir, 'state');
const docs = path.join(dir, 'Documents');
fs.mkdirSync(docs);
const { archiveFile, archiveInfo } = require('../dist/core/archive');
const { runClean, runScan } = require('../dist/core/engine');
const { Vault } = require('../dist/core/vault');
const mac = process.platform === 'darwin';
const bytes = Buffer.alloc(160 * 1024, 0x57);
const sha = b => createHash('sha256').update(b).digest('hex');

function fixture(name, data = bytes) {
  const file = path.join(docs, name);
  fs.writeFileSync(file, data, { flag: 'wx' });
  return { id: name, label: name, module: 'large-files', kind: 'file', strategy: 'trash',
    path: file, bytes: data.length, meta: { logicalSize: data.length, ...archiveInfo(file) } };
}

test('a real scan offers manual local archiving and preserves original by default', async () => {
  const sample = fixture('copy.img');
  const scan = await runScan({ moduleIds: ['large-files'], opts: { minLargeBytes: 1 } });
  const item = scan.modules[0].items.find(i => i.path === sample.path);
  assert.equal(item.defaultSelected, false);
  const result = await archiveFile(item);
  assert.equal(result.replaced, false);
  assert.equal(result.sha256, sha(bytes));
  assert.equal(result.length, bytes.length);
  assert.ok(result.compressed < result.allocated);
  assert.deepEqual(fs.readFileSync(item.path), bytes);
  assert.deepEqual(gunzipSync(fs.readFileSync(item.path + '.gz')), bytes);
  if (process.platform !== 'win32') assert.equal(fs.statSync(item.path + '.gz').mode & 0o077, 0);
});

test('verified replacement on macOS; other platforms do not replace', async () => {
  const sample = fixture('offline.tar');
  if (!mac) {
    await assert.rejects(archiveFile(sample, true));
    assert.ok(fs.existsSync(sample.path));
    return;
  }
  const result = await archiveFile(sample, true);
  assert.equal(result.replaced, true);
  assert.equal(fs.existsSync(sample.path), false);
  assert.deepEqual(gunzipSync(fs.readFileSync(sample.path + '.gz')), bytes);
});

test('active file remains untouched', { skip: !mac }, async () => {
  const sample = fixture('active.iso');
  const fd = fs.openSync(sample.path, 'r');
  try { await assert.rejects(archiveFile(sample, true), /busy/); }
  finally { fs.closeSync(fd); }
  assert.deepEqual(fs.readFileSync(sample.path), bytes);
});

test('existing archive and changed inputs are never overwritten', async () => {
  const old = fixture('existing.img');
  fs.writeFileSync(old.path + '.gz', 'keep');
  await assert.rejects(archiveFile(old));
  assert.equal(fs.readFileSync(old.path + '.gz', 'utf8'), 'keep');
  const changed = fixture('changed.img');
  fs.appendFileSync(changed.path, 'changed');
  await assert.rejects(archiveFile(changed), /changed/);
  assert.equal(fs.statSync(changed.path).size, bytes.length + 7);
});

test('only regular unlinked single-file candidates in an allowed format', async () => {
  const source = fixture('other.csv');
  await assert.rejects(archiveFile(source, true));
  for (const fields of [{ strategy: 'info' }, { module: 'downloads' }, { duplicate: true }, { kind: 'dir' }]) {
    await assert.rejects(archiveFile({ ...source, ...fields }));
  }
  if (process.platform !== 'win32') {
    const alias = path.join(docs, 'link.img');
    fs.symlinkSync(source.path, alias);
    assert.deepEqual(archiveInfo(alias), {});
  }
  fs.linkSync(source.path, path.join(docs, 'shared.csv'));
  await assert.rejects(archiveFile(source));
  assert.deepEqual(fixture('source.ts').meta, { logicalSize: bytes.length });
});

test('incompressible data: no second file, no abandoned partial', async () => {
  const random = randomBytes(128 * 1024);
  const sample = fixture('random.img', random);
  await assert.rejects(archiveFile(sample), /no-gain/);
  assert.deepEqual(fs.readFileSync(sample.path), random);
  assert.equal(fs.existsSync(sample.path + '.gz'), false);
  assert.equal(fs.readdirSync(docs).some(n => n.endsWith('.partial')), false);
});

test('simulated read-back mismatch aborts before publication', async t => {
  const sample = fixture('verify.img');
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async function (name, ...args) {
    const handle = await open(name, ...args);
    if (name === sample.path) {
      const read = handle.read.bind(handle);
      handle.read = async (buffer, ...params) => {
        const result = await read(buffer, ...params);
        buffer[0] ^= 1;
        return result;
      };
    }
    return handle;
  });
  await assert.rejects(archiveFile(sample), /verify/);
  assert.deepEqual(fs.readFileSync(sample.path), bytes);
  assert.equal(fs.existsSync(sample.path + '.gz'), false);
  assert.equal(fs.readdirSync(docs).some(n => n.endsWith('.partial')), false);
});

test('vault mode remains restorable and never executes a command', async () => {
  const sample = { ...fixture('cache.log'), strategy: 'delete' };
  const command = { id: 'cmd', label: 'command', strategy: 'exec' };
  const { record, skipped } = await runClean([sample, command], {
    mode: 'quarantine', moduleExec: () => assert.fail('unexpected command'),
  });
  assert.equal(skipped.length, 1);
  assert.equal(record.removed, 1);
  assert.equal(fs.existsSync(sample.path), false);
  await new Vault().restore(record.id);
  assert.deepEqual(fs.readFileSync(sample.path), bytes);
});
