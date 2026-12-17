const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mc-api-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.MC_DATA_DIR = path.join(home, 'data');
const { startServer } = require('../dist/server');
let server, base, port;
after(async () => { if (server) await new Promise(resolve => server.close(resolve)); });

test('dashboard stays on loopback and requires a current scan for archiving', async () => {
  server = await startServer(0, false);
  const address = server.address();
  assert.equal(address.address, '127.0.0.1');
  port = address.port;
  base = `http://127.0.0.1:${port}`;
  const state = await fetch(`${base}/api/state`);
  assert.equal(state.status, 200);
  const body = await state.json();
  assert.equal(body.home, home);
  assert.equal(body.dataDir, path.join(home, 'data'));
  assert.equal(state.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(state.headers.get('x-frame-options'), 'DENY');
  assert.match(state.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await (await fetch(`${base}/workspace.css`)).text(), /--attention/);

  const stale = await fetch(`${base}/api/archive`, {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'missing', scan: 0, mode: 'copy' }),
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, 'changed');
  const empty = await fetch(`${base}/api/schedules`, {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ moduleIds: [], mode: 'quarantine' }),
  });
  assert.equal(empty.status, 400);
  assert.equal(fs.existsSync(path.join(home, 'data', 'schedules.json')), false);
});
