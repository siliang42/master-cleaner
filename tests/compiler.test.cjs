const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mc-build-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.MC_DATA_DIR = path.join(home, 'settings');
const { compilerItems, buildStillIdle } = require('../dist/modules/compiler');
const { runScan, runClean } = require('../dist/core/engine');
const repo = path.join(home, 'Documents', 'sample');
const mac = process.platform === 'darwin';
const now = Date.now();
function write(rel, content, fresh = false) {
  const name = path.join(repo, rel);
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, content, { flag: 'wx' });
  const old = new Date(now - 3 * 86400000);
  if (!fresh) fs.utimesSync(name, old, old);
  return name;
}

test('only stale, untracked, ignored compiler files with supporting evidence', async () => {
  write('.gitignore', 'bin/\nobj/\ntarget/\n');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  write('demo.csproj', '<Project/>');
  const dll = write('bin/Debug/net9.0/module.dll', 'generated');
  write('obj/Debug/net9.0/demo.csproj.FileListAbsolute.txt', dll + '\n');
  write('bin/Debug/net9.0/custom.dll', 'personal');
  write('bin/Debug/net9.0/app.db', 'data');
  write('pom.xml', '<project/>');
  const magic = Buffer.from('cafebabe0012', 'hex');
  const cls = write('target/classes/Old.class', magic);
  write('target/classes/Recent.class', magic, true);
  write('target/classes/Invalid.class', 'not bytecode');
  write('target/classes/Tracked.class', magic);
  execFileSync('git', ['add', '-f', 'target/classes/Tracked.class'], { cwd: repo });
  write('Cargo.toml', '');
  write('target/.rustc_info.json', '{}');
  const lib = write('target/debug/deps/libsample-cafe01234567abcd.rlib', '!<arch>\n');
  write('target/release/demo', 'keep');
  const groups = await compilerItems(repo, now);
  assert.deepEqual(groups.flatMap(g => g.paths).sort(), [dll, cls, lib].sort());
  assert.ok(groups.every(i => !i.defaultSelected && i.strategy === (mac ? 'quarantine' : 'info')));
  const java = groups.find(i => i.paths.includes(cls));
  if (mac) assert.equal(await buildStillIdle(java), true);
  fs.appendFileSync(cls, 'changed');
  assert.equal(await buildStillIdle(java), false);
  const { record } = await runClean([java], { mode: 'quarantine' });
  assert.equal(record.removed, 0);
  assert.ok(fs.existsSync(cls));
});

test('separate package downloads from installed packages; never select history', async () => {
  for (const rel of ['.local/share/NuGet/http-cache/a.dat', '.nuget/packages/d.dll', '.claude/projects/demo/history.jsonl']) {
    const name = path.join(home, rel);
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, 'example');
  }
  const scan = await runScan({ moduleIds: ['dev-caches', 'ai-residue'], opts: { includeExpert: true } });
  const items = scan.modules.flatMap(m => m.items);
  assert.equal(items.find(i => i.label === 'NuGet packages').defaultSelected, false);
  assert.equal(items.find(i => i.label === 'NuGet HTTP cache').defaultSelected, true);
  assert.ok(items.every(i => !i.defaultSelected || (!i.duplicate && i.risk === 'safe' && i.strategy === 'quarantine')));
  assert.equal(items.find(i => i.path === path.join(home, '.claude', 'projects')).defaultSelected, false);
});
