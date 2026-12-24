import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const dir = path.dirname(fileURLToPath(import.meta.url));
const db = process.env.OUTDRAW_E2E_DB || '/tmp/outdraw-e2e.db';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:3000',
    headless: true,
  },
  webServer: [
    {
      command: `cargo run --quiet --manifest-path ../backend/Cargo.toml -- --db "${db}" --port 8080 --bind 127.0.0.1`,
      url: 'http://127.0.0.1:8080/health',
      cwd: dir,
      timeout: 180_000,
      reuseExistingServer: false,
      env: { ...process.env, OUTDRAW_E2E_DB: db },
    },
    {
      command: 'PUBLIC_API_URL=http://127.0.0.1:8080 npm run dev -- --port 3000',
      url: 'http://localhost:3000',
      cwd: dir,
      timeout: 120_000,
      reuseExistingServer: false,
      env: { ...process.env, OUTDRAW_E2E_DB: db },
    },
  ],
});
