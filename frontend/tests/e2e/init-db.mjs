import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const db = process.env.OUTDRAW_E2E_DB || '/tmp/outdraw-e2e.db';
for (const suffix of ['', '-wal', '-shm', '.token']) {
  rmSync(`${db}${suffix}`, { force: true });
}
const output = execFileSync(
  'cargo',
  [
    'run',
    '--quiet',
    '--manifest-path',
    path.resolve(dir, '../../../backend/Cargo.toml'),
    '--',
    '--db',
    db,
    '--init-root',
    'admin',
  ],
  { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } },
);
const match = output.match(/Secret token:\s*([A-Za-z0-9_-]{22})/);
if (!match) {
  throw new Error(`Could not parse root token from output:\n${output}`);
}
writeFileSync(`${db}.token`, match[1]);
