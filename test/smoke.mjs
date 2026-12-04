import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const dataDir = await mkdtemp(join(tmpdir(), 'server-dashboard-'));
const port = 39001 + Math.floor(Math.random() * 1000);
const server = spawn(process.execPath, ['src/server.js'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    DATA_DIR: dataDir,
    APPS_DIR: dataDir,
    INFRA_DIR: dataDir,
    PORT: String(port),
    ADMIN_PASSWORD: 'test-password',
    SESSION_SECRET: 'a'.repeat(64),
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  },
});

try {
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => String(chunk).includes('listening') && resolve());
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`Server exited ${code}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'test-password' }) });
  assert.equal(login.status, 200);
  const { csrf } = await login.json();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const created = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ name: 'sample-app', repoUrl: 'https://github.com/example/sample-app.git', domain: 'sample.example.com', branch: 'main', service: 'app', port: 3000, database: 'none', environment: { APP_SECRET: 'not-returned' } }),
  });
  assert.equal(created.status, 201);
  const project = await created.json();
  assert.equal(project.name, 'sample-app');
  assert.equal('environment' in project, false);
  assert.equal(project.runtime.status, 'stopped');
  const dedicated = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ name: 'dedicated-app', repoUrl: 'https://github.com/example/dedicated-app.git', domain: 'dedicated.example.com', branch: 'main', service: 'app', port: 8000, database: 'dedicated' }),
  });
  assert.equal(dedicated.status, 201);
  const unsafeEnvironment = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
    body: JSON.stringify({ name: 'unsafe-app', repoUrl: 'https://github.com/example/unsafe-app.git', domain: 'unsafe.example.com', branch: 'main', service: 'app', port: 8000, database: 'none', environment: { APP_SECRET: 'one\nINJECTED=value' } }),
  });
  assert.equal(unsafeEnvironment.status, 400);
  const rejectedDelete = await fetch(`${base}/api/projects/sample-app`, {
    method: 'DELETE', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ confirmation: 'different-project' }),
  });
  assert.equal(rejectedDelete.status, 400);
  const list = await fetch(`${base}/api/projects`, { headers: { cookie } });
  assert.equal((await list.json()).length, 2);
  const health = await fetch(`${base}/api/status`, { headers: { cookie } });
  assert.equal(health.status, 200);
  const host = await health.json();
  assert.equal(typeof host.containers.total, 'number');
  assert.ok(Array.isArray(host.recommendations));
  console.log('Smoke test passed');
} finally {
  server.kill();
  await rm(dataDir, { recursive: true, force: true });
}
