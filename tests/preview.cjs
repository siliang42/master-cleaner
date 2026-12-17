// Local preview: never serve the operator's actual home or history.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const sample = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mc-demo-'));
process.env.HOME = process.env.USERPROFILE = sample;
process.env.MC_DATA_DIR = path.join(sample, 'state');
fs.mkdirSync(path.join(sample, 'Documents'));
fs.mkdirSync(process.env.MC_DATA_DIR);
const { allModules } = require('../dist/core/engine');
const disabledModules = allModules().map(m => m.id).filter(id => !['dev-caches', 'large-files'].includes(id));
fs.mkdirSync(path.join(sample, '.npm', '_cacache'), { recursive: true });
fs.writeFileSync(path.join(sample, '.npm', '_cacache', 'example'), Buffer.alloc(256 * 1024, 65));
fs.writeFileSync(path.join(process.env.MC_DATA_DIR, 'config.json'), JSON.stringify({ minLargeBytes: 65536, disabledModules }));
for (const name of ['Studio.img', 'Archive.tar', 'Report.csv', 'Photo.png']) {
  fs.writeFileSync(path.join(sample, 'Documents', name), Buffer.alloc(512 * 1024, 77));
}
const { startServer } = require('../dist/server');
startServer(8962, false);
