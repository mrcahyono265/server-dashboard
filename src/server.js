import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, chmod, readdir, stat, access, rename, rm, unlink } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolve, join, basename } from 'node:path';
import { lookup } from 'node:dns/promises';
import { cpus, freemem, totalmem, uptime, loadavg } from 'node:os';

const root = resolve(import.meta.dirname, '..');
const dataDir = process.env.DATA_DIR || join(root, 'data');
const appsDir = process.env.APPS_DIR || '/home/ubuntu/apps';
const infraDir = process.env.INFRA_DIR || '/home/ubuntu/infra/reverse-proxy';
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3100);
const adminPassword = process.env.ADMIN_PASSWORD;
const sessionKey = process.env.SESSION_SECRET;
const encryptionKey = process.env.ENCRYPTION_KEY;
const publicIp = process.env.PUBLIC_IP || '';
const dbContainer = process.env.SHARED_DB_CONTAINER || 'server-dashboard-postgres';
const dbNetwork = process.env.SHARED_DB_NETWORK || 'server-dashboard-db';
const dbUser = process.env.SHARED_DB_USER || 'dashboard_admin';
const dbPassword = process.env.SHARED_DB_PASSWORD || '';
const dbName = process.env.SHARED_DB_NAME || 'dashboard';

if (!adminPassword || !sessionKey || !encryptionKey) throw new Error('ADMIN_PASSWORD, SESSION_SECRET, and ENCRYPTION_KEY are required');
if (Buffer.from(encryptionKey, 'base64').length !== 32) throw new Error('ENCRYPTION_KEY must be a base64-encoded 32-byte key');

const projectsFile = join(dataDir, 'projects.json');
const logsDir = join(dataDir, 'logs');
const sessions = new Map();
const loginAttempts = new Map();
const running = new Set();

const validName = /^[a-z][a-z0-9-]{1,62}$/;
const validService = /^[a-z][a-z0-9_-]{0,62}$/;
const validBranch = /^(?!-)[A-Za-z0-9._/-]{1,120}$/;
const validDomain = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const validRepo = /^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?|git@github\.com:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?)$/;
const adoptedProjects = [
  { name: 'utc-chatbot', directory: 'UTC-chatbot', domain: 'utc.birrul.xyz', service: 'app', port: 8000, database: 'existing', composeFile: 'docker-compose.yml', composeProject: 'utc-chatbot', repoUrl: 'https://github.com/mrcahyono265/UTC-chatbot.git', branch: 'main' },
  { name: 'dashboard-analytics', directory: 'dashboard-analytics', domain: 'analitics.birrul.xyz', service: 'web', port: 80, database: 'existing', composeFile: 'docker-compose.yml', composeProject: 'dashboard-analytics', repoUrl: 'https://github.com/mrcahyono265/dashboard-analytics.git', branch: 'main' },
  { name: 'famfibot', directory: 'famfibot', domain: 'famfibot.birrul.xyz', service: 'api', port: 8000, database: 'existing', composeFile: 'compose.yaml', composeProject: 'famfibot', repoUrl: 'https://github.com/mrcahyono265/famfibot', branch: 'main' },
  { name: 'mandiri-dashboard', directory: 'mandiri-dashboard', domain: 'xlsales.dashboard.birrul.xyz', service: 'web', port: 80, database: 'existing', composeFile: 'docker-compose.yml', composeProject: 'mandiri-dashboard', repoUrl: 'https://github.com/mrcahyono265/mandiri-dashboard.git', branch: 'main' },
];

await mkdir(logsDir, { recursive: true, mode: 0o700 });
await chmod(dataDir, 0o700);

async function adoptExistingProjects() {
  const projects = await readProjects();
  let changed = false;
  for (const project of adoptedProjects) {
    if (projects.some((item) => item.name === project.name)) continue;
    try {
      await access(join(appsDir, project.directory, '.git'));
      await access(join(appsDir, project.directory, project.composeFile));
      projects.push({ ...project, mode: 'adopted', environment: {}, status: 'running', createdAt: new Date().toISOString() });
      changed = true;
    } catch { /* This server does not have the legacy project. */ }
  }
  if (changed) await saveProjects(projects);
}

await adoptExistingProjects();

function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
}

function html(res) {
  return readFile(join(root, 'public', 'index.html')).then((body) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  });
}

async function asset(res, filename, type) {
  const body = await readFile(join(root, 'public', filename));
  res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=300' });
  res.end(body);
}

async function body(req) {
  let value = '';
  for await (const chunk of req) {
    value += chunk;
    if (value.length > 100_000) throw new Error('Request is too large');
  }
  try { return value ? JSON.parse(value) : {}; } catch { throw new Error('Invalid JSON'); }
}

async function readProjects() {
  try { return JSON.parse(await readFile(projectsFile, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function saveProjects(projects) {
  const temporary = `${projectsFile}.tmp`;
  await writeFile(temporary, `${JSON.stringify(projects, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, projectsFile);
}

function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(encryptionKey, 'base64'), iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${ciphertext.toString('base64')}`;
}

function decrypt(value) {
  const [iv, tag, ciphertext] = value.split('.').map((part) => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(encryptionKey, 'base64'), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function cookie(req, name) {
  return req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

function session(req) {
  const token = cookie(req, 'sid');
  const value = token && sessions.get(token);
  if (!value || value.expiresAt < Date.now()) return null;
  return { token, ...value };
}

function requireAuth(req, res, csrf = false) {
  const value = session(req);
  if (!value) { json(res, 401, { error: 'Authentication required' }); return null; }
  if (csrf && req.headers['x-csrf-token'] !== value.csrf) { json(res, 403, { error: 'Invalid CSRF token' }); return null; }
  return value;
}

function makeSession() {
  const token = randomBytes(32).toString('base64url');
  const value = { csrf: randomBytes(24).toString('base64url'), expiresAt: Date.now() + 8 * 60 * 60 * 1000 };
  sessions.set(token, value);
  return { token, ...value };
}

function equal(left, right) {
  const a = scryptSync(left, 'server-dashboard', 32);
  const b = scryptSync(right, 'server-dashboard', 32);
  return timingSafeEqual(a, b);
}

function rateLimited(req) {
  const key = req.socket.remoteAddress || 'unknown';
  const attempts = loginAttempts.get(key) || [];
  const fresh = attempts.filter((time) => time > Date.now() - 15 * 60 * 1000);
  loginAttempts.set(key, fresh);
  return fresh.length >= 8;
}

function command(file, args, options = {}) {
  return new Promise((resolveCommand, rejectCommand) => {
    const child = spawn(file, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, shell: false });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', rejectCommand);
    child.on('close', (code) => code === 0 ? resolveCommand(output) : rejectCommand(new Error(`${file} exited ${code}: ${output.slice(-1500)}`)));
  });
}

function redact(project, value, extra = []) {
  const secrets = [...Object.values(project.environment || {}).map(decrypt), project.databaseSecret ? decrypt(project.databaseSecret.password) : '', ...extra].filter(Boolean);
  return secrets.reduce((result, secret) => result.replaceAll(secret, '[REDACTED]'), value);
}

async function commandLogged(project, file, args, options = {}) {
  const logFile = join(logsDir, `${project.name}.log`);
  const loggedArgs = args.map((arg) => redact(project, arg, options.redactions));
  const started = `[${new Date().toISOString()}] ${file} ${loggedArgs.join(' ')}\n`;
  await writeFile(logFile, started, { flag: 'a', mode: 0o600 });
  try {
    const output = await command(file, args, options);
    await writeFile(logFile, `${redact(project, output, options.redactions)}\n`, { flag: 'a', mode: 0o600 });
    return output;
  } catch (error) {
    await writeFile(logFile, `${redact(project, error.message, options.redactions)}\n`, { flag: 'a', mode: 0o600 });
    throw error;
  }
}

function composeFile(projectDir) {
  return ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'].map((name) => join(projectDir, name));
}

async function existingCompose(projectDir) {
  for (const file of composeFile(projectDir)) {
    try { await access(file); return file; } catch { /* continue */ }
  }
  return null;
}

function envFile(project, dbSecret) {
  const lines = ['# Generated by server-dashboard. Do not commit this file.'];
  if (dbSecret) {
    const password = decrypt(dbSecret.password);
    lines.push(`DATABASE_URL=postgresql://${dbSecret.user}:${password}@${dbSecret.host}:5432/${dbSecret.database}`);
    lines.push(`POSTGRES_HOST=${dbSecret.host}`, `POSTGRES_DB=${dbSecret.database}`, `POSTGRES_USER=${dbSecret.user}`, `POSTGRES_PASSWORD=${password}`);
  }
  for (const [key, value] of Object.entries(project.environment || {})) lines.push(`${key}=${decrypt(value)}`);
  return `${lines.join('\n')}\n`;
}

function generatedCompose(project, dbSecret) {
  const networks = ['      proxy:', `        aliases: [${project.service}]`];
  if (dbSecret) networks.push(`      ${dbSecret.network}: {}`);
  const environment = dbSecret ? [
    '    environment:',
    '      DATABASE_URL: ${DATABASE_URL}',
    '      POSTGRES_HOST: ${POSTGRES_HOST}',
    '      POSTGRES_DB: ${POSTGRES_DB}',
    '      POSTGRES_USER: ${POSTGRES_USER}',
    '      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}',
  ] : [];
  const dependsOn = project.database === 'dedicated' ? ['    depends_on:', '      managed_db:', '        condition: service_healthy'] : [];
  const dedicated = project.database === 'dedicated' ? [
    '  managed_db:',
    '    image: postgres:17-alpine',
    '    restart: unless-stopped',
    '    environment:',
    '      POSTGRES_DB: ${POSTGRES_DB}',
    '      POSTGRES_USER: ${POSTGRES_USER}',
    '      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}',
    '    volumes:',
    '      - managed_pgdata:/var/lib/postgresql/data',
    '    healthcheck:',
    '      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]',
    '      interval: 10s',
    '      timeout: 5s',
    '      retries: 5',
    `    networks: [${dbSecret.network}]`,
  ] : [];
  return [
    'services:',
    `  ${project.service}:`,
    '    restart: unless-stopped',
    `    expose: ["${project.port}"]`,
    ...environment,
    ...dependsOn,
    '    networks:',
    ...networks,
    ...dedicated,
    'networks:',
    '  proxy:',
    '    external: true',
    ...(dbSecret ? [`  ${dbSecret.network}:`, ...(dbSecret.network === dbNetwork ? ['    external: true'] : ['    driver: bridge'])] : []),
    ...(project.database === 'dedicated' ? ['volumes:', '  managed_pgdata:'] : []),
    '',
  ].join('\n');
}

function dockerfileCompose(project, dbSecret) {
  const override = generatedCompose(project, dbSecret).split('\n');
  override.splice(2, 0, '    build: .');
  return override.join('\n');
}

function nginxConfig(project, tls) {
  const certificate = `/etc/letsencrypt/live/${project.domain}`;
  const upstream = `http://${project.service}:${project.port}`;
  const proxy = `proxy_pass ${upstream};\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;`;
  const challenge = 'location /.well-known/acme-challenge/ { root /var/www/certbot; }';
  if (!tls) return `server {\n    listen 80;\n    server_name ${project.domain};\n    ${challenge}\n    location / { return 444; }\n}\n`;
  return `server {\n    listen 80;\n    server_name ${project.domain};\n    ${challenge}\n    location / { return 301 https://$host$request_uri; }\n}\n\nserver {\n    listen 443 ssl;\n    server_name ${project.domain};\n    ssl_certificate ${certificate}/fullchain.pem;\n    ssl_certificate_key ${certificate}/privkey.pem;\n    location / {\n        ${proxy}\n    }\n}\n`;
}

async function nginxReload(project) {
  await commandLogged(project, 'docker', ['exec', 'global-nginx', 'nginx', '-t']);
  await commandLogged(project, 'docker', ['exec', 'global-nginx', 'nginx', '-s', 'reload']);
}

async function ensureDatabase(project) {
  if (project.database === 'none') return null;
  if (project.databaseSecret) return project.databaseSecret;
  const user = `${project.name.replace(/-/g, '_')}_app`;
  const database = `${project.name.replace(/-/g, '_')}_db`;
  const password = randomBytes(24).toString('base64url');
  if (project.database === 'dedicated') {
    project.databaseSecret = { user, database, host: 'managed_db', network: 'managed-db', password: encrypt(password) };
    return project.databaseSecret;
  }
  if (!dbPassword) throw new Error('SHARED_DB_PASSWORD is required for shared PostgreSQL');
  const sql = `CREATE ROLE ${user} LOGIN PASSWORD '${password.replace(/'/g, "''")}'; CREATE DATABASE ${database} OWNER ${user};`;
  await commandLogged(project, 'docker', ['exec', '-e', `PGPASSWORD=${dbPassword}`, dbContainer, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', dbUser, '-d', dbName, '-c', sql], { redactions: [dbPassword, password] });
  project.databaseSecret = { user, database, host: dbContainer, network: dbNetwork, password: encrypt(password) };
  return project.databaseSecret;
}

async function validateDns(project) {
  if (!publicIp) return;
  const records = await lookup(project.domain, { all: true });
  if (!records.some((record) => record.address === publicIp)) throw new Error(`DNS for ${project.domain} does not point to this server`);
}

function projectDirectory(project) {
  const directory = resolve(appsDir, project.directory || project.name);
  if (!directory.startsWith(`${resolve(appsDir)}/`)) throw new Error('Invalid project directory');
  return directory;
}

async function projectRuntime(project) {
  const directory = projectDirectory(project);
  const [containers, dirty, commit] = await Promise.allSettled([
    command('docker', ['ps', '-a', '--filter', `label=com.docker.compose.project=${project.composeProject || project.name}`, '--format', '{{.Names}}\t{{.Status}}']),
    command('git', ['status', '--porcelain'], { cwd: directory }),
    command('git', ['rev-parse', '--short', 'HEAD'], { cwd: directory }),
  ]);
  const services = containers.status === 'fulfilled' && containers.value.trim() ? containers.value.trim().split('\n').map((line) => {
    const [name, status] = line.split('\t');
    return { name, status };
  }) : [];
  const summary = services.some((service) => service.status.includes('unhealthy')) ? 'unhealthy' : services.some((service) => service.status.startsWith('Up')) ? 'running' : 'stopped';
  return {
    services,
    status: summary,
    dirty: dirty.status === 'fulfilled' ? Boolean(dirty.value.trim()) : null,
    commit: commit.status === 'fulfilled' ? commit.value.trim() : null,
  };
}

async function deployAdopted(project, local) {
  if (running.has(project.name)) throw new Error('An operation is already running');
  running.add(project.name);
  project.status = 'deploying';
  project.lastDeployAt = new Date().toISOString();
  try {
    const directory = projectDirectory(project);
    if (!local) {
      const dirty = await commandLogged(project, 'git', ['status', '--porcelain'], { cwd: directory });
      if (dirty.trim()) throw new Error('Local changes detected. Use “Build local changes” only when you intend to deploy them.');
      await commandLogged(project, 'git', ['pull', '--ff-only', 'origin', project.branch], { cwd: directory });
    }
    await commandLogged(project, 'docker', ['compose', '-f', project.composeFile, 'up', '-d', '--build'], { cwd: directory });
    await commandLogged(project, 'docker', ['image', 'prune', '-f']).catch(() => {});
    project.status = 'running';
    project.lastError = null;
  } catch (error) {
    project.status = 'failed';
    project.lastError = error.message.slice(0, 1000);
    throw error;
  } finally {
    running.delete(project.name);
    const projects = await readProjects();
    const index = projects.findIndex((item) => item.name === project.name);
    if (index >= 0) { projects[index] = project; await saveProjects(projects); }
  }
}

async function lifecycle(project, action) {
  if (running.has(project.name)) throw new Error('An operation is already running');
  running.add(project.name);
  const directory = projectDirectory(project);
  const compose = project.composeFile || basename((await existingCompose(directory)) || '.server-dashboard.compose.yaml');
  const args = action === 'restart' ? ['compose', '-f', compose, 'restart'] : ['compose', '-f', compose, action];
  try {
    const output = await commandLogged(project, 'docker', args, { cwd: directory });
    const runtime = await projectRuntime(project);
    project.status = runtime.status;
    project.lastError = null;
    return { output, runtime };
  } catch (error) {
    project.status = 'failed';
    project.lastError = error.message.slice(0, 1000);
    throw error;
  } finally {
    running.delete(project.name);
    const projects = await readProjects();
    const index = projects.findIndex((item) => item.name === project.name);
    if (index >= 0) { projects[index] = project; await saveProjects(projects); }
  }
}

async function deletionPreview(project) {
  const directory = projectDirectory(project);
  const composeProject = project.composeProject || project.name;
  const [size, volumes, nginx] = await Promise.allSettled([
    command('du', ['-sb', directory]),
    command('docker', ['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${composeProject}`]),
    access(join(infraDir, 'conf.d', `${project.domain}.conf`)),
  ]);
  return {
    sourceBytes: size.status === 'fulfilled' ? Number(size.value.trim().split(/\s+/)[0]) || 0 : 0,
    volumes: volumes.status === 'fulfilled' ? volumes.value.trim().split('\n').filter(Boolean) : [],
    database: project.database === 'shared' ? project.databaseSecret?.database || null : null,
    nginxConfig: nginx.status === 'fulfilled',
  };
}

async function deleteSharedDatabase(project) {
  if (project.database !== 'shared' || !project.databaseSecret) return;
  const { user, database } = project.databaseSecret;
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(user) || !/^[a-z][a-z0-9_]{0,62}$/.test(database)) throw new Error('Invalid managed database name');
  const sql = `DROP DATABASE IF EXISTS ${database} WITH (FORCE); DROP ROLE IF EXISTS ${user};`;
  await commandLogged(project, 'docker', ['exec', '-e', `PGPASSWORD=${dbPassword}`, dbContainer, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', dbUser, '-d', dbName, '-c', sql], { redactions: [dbPassword] });
}

async function deleteProject(project) {
  if (running.has(project.name)) throw new Error('An operation is already running');
  running.add(project.name);
  try {
    const directory = projectDirectory(project);
    const compose = project.composeFile || basename((await existingCompose(directory)) || '.server-dashboard.compose.yaml');
    await commandLogged(project, 'docker', ['compose', '-f', compose, 'down', '--volumes', '--remove-orphans', '--rmi', 'local'], { cwd: directory });
    await deleteSharedDatabase(project);
    await unlink(join(infraDir, 'conf.d', `${project.domain}.conf`)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await nginxReload(project);
    await commandLogged(project, 'docker', ['compose', '-f', 'compose.yaml', 'run', '--rm', '--entrypoint', 'certbot', 'certbot', 'delete', '--cert-name', project.domain, '--non-interactive'], { cwd: infraDir });
    await rm(directory, { recursive: true, force: true });
    const projects = (await readProjects()).filter((item) => item.name !== project.name);
    await saveProjects(projects);
    await rm(join(logsDir, `${project.name}.log`), { force: true });
  } finally {
    running.delete(project.name);
  }
}

async function cleanupDocker() {
  const images = await command('docker', ['image', 'prune', '-f']);
  const buildCache = await command('docker', ['builder', 'prune', '-f', '--filter', 'until=168h']);
  return `${images}\n${buildCache}`.trim();
}

async function deploy(project) {
  if (running.has(project.name)) throw new Error('A deployment is already running');
  running.add(project.name);
  project.status = 'deploying';
  project.lastDeployAt = new Date().toISOString();
  try {
    await validateDns(project);
    const projectDir = projectDirectory(project);
    try { await stat(join(projectDir, '.git')); await commandLogged(project, 'git', ['fetch', '--depth', '1', 'origin', project.branch], { cwd: projectDir }); }
    catch { await commandLogged(project, 'git', ['clone', '--depth', '1', '--branch', project.branch, project.repoUrl, projectDir]); }
    await commandLogged(project, 'git', ['checkout', '--detach', 'FETCH_HEAD'], { cwd: projectDir });
    const dbSecret = await ensureDatabase(project);
    await writeFile(join(projectDir, '.server-dashboard.env'), envFile(project, dbSecret), { mode: 0o600 });
    const compose = await existingCompose(projectDir);
    const override = join(projectDir, '.server-dashboard.compose.yaml');
    if (!compose) {
      try { await access(join(projectDir, 'Dockerfile')); } catch { throw new Error('Repository must contain a Compose file or root Dockerfile'); }
      await writeFile(override, dockerfileCompose(project, dbSecret), { mode: 0o600 });
      await commandLogged(project, 'docker', ['compose', '--env-file', '.server-dashboard.env', '-f', '.server-dashboard.compose.yaml', 'up', '-d', '--build'], { cwd: projectDir });
    } else {
      await writeFile(override, generatedCompose(project, dbSecret), { mode: 0o600 });
      await commandLogged(project, 'docker', ['compose', '--env-file', '.server-dashboard.env', '-f', basename(compose), '-f', '.server-dashboard.compose.yaml', 'up', '-d', '--build'], { cwd: projectDir });
    }
    await writeFile(join(infraDir, 'conf.d', `${project.domain}.conf`), nginxConfig(project, false), { mode: 0o644 });
    await nginxReload(project);
    await commandLogged(project, 'docker', ['compose', '-f', 'compose.yaml', 'run', '--rm', '--entrypoint', 'certbot', 'certbot', 'certonly', '--keep-until-expiring', '--webroot', '-w', '/var/www/certbot', '-d', project.domain, '--non-interactive', '--agree-tos', '--register-unsafely-without-email'], { cwd: infraDir });
    await writeFile(join(infraDir, 'conf.d', `${project.domain}.conf`), nginxConfig(project, true), { mode: 0o644 });
    await nginxReload(project);
    await commandLogged(project, 'docker', ['image', 'prune', '-f']).catch(() => {});
    project.status = 'running';
    project.lastError = null;
  } catch (error) {
    project.status = 'failed';
    project.lastError = error.message.slice(0, 1000);
    throw error;
  } finally {
    running.delete(project.name);
    const projects = await readProjects();
    const index = projects.findIndex((item) => item.name === project.name);
    if (index >= 0) { projects[index] = project; await saveProjects(projects); }
  }
}

async function projectView(project) {
  const { environment, databaseSecret, ...safe } = project;
  return { ...safe, runtime: await projectRuntime(project) };
}

function validateProject(input) {
  const project = {
    name: String(input.name || '').toLowerCase(), repoUrl: String(input.repoUrl || ''), branch: String(input.branch || 'main'),
    domain: String(input.domain || '').toLowerCase(), service: String(input.service || 'app'), port: Number(input.port),
    database: String(input.database || 'none'), mode: 'managed', environment: {},
  };
  if (!validName.test(project.name)) throw new Error('Project name must be lowercase letters, digits, and hyphens');
  if (!validRepo.test(project.repoUrl)) throw new Error('Repository must be a GitHub HTTPS or SSH URL');
  if (!validBranch.test(project.branch)) throw new Error('Invalid branch');
  if (!validDomain.test(project.domain)) throw new Error('Invalid domain');
  if (!validService.test(project.service)) throw new Error('Invalid Docker service name');
  if (!Number.isInteger(project.port) || project.port < 1 || project.port > 65535) throw new Error('Invalid internal port');
  if (!['none', 'shared', 'dedicated'].includes(project.database)) throw new Error('Invalid database option');
  const environment = input.environment && typeof input.environment === 'object' ? input.environment : {};
  for (const [key, value] of Object.entries(environment)) {
    if (!/^[A-Z][A-Z0-9_]{0,80}$/.test(key) || typeof value !== 'string' || value.length > 4000 || /[\r\n\0]/.test(value)) throw new Error('Invalid environment value');
    project.environment[key] = encrypt(value);
  }
  return project;
}

async function hostStatus() {
  const [disk, docker, containers] = await Promise.allSettled([
    command('df', ['-B1', '--output=size,used,avail,pcent', '/']),
    command('docker', ['system', 'df', '--format', '{{json .}}']),
    command('docker', ['ps', '-a', '--format', '{{.Status}}']),
  ]);
  const diskLine = disk.status === 'fulfilled' ? disk.value.trim().split('\n').at(-1).trim().split(/\s+/) : [];
  const dockerRows = docker.status === 'fulfilled' ? docker.value.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const containerStates = containers.status === 'fulfilled' ? containers.value.trim().split('\n').filter(Boolean) : [];
  const memoryTotal = totalmem(); const memoryFree = freemem();
  const memoryPercent = Math.round(((memoryTotal - memoryFree) / memoryTotal) * 100);
  const diskPercent = diskLine.length ? Number(diskLine[3].replace('%', '')) : null;
  const cpuLoad = loadavg()[0] / cpus().length;
  const level = (value, warning, critical) => value >= critical ? 'critical' : value >= warning ? 'warning' : 'healthy';
  const sizeBytes = (value) => {
    const match = String(value).match(/([\d.]+)\s*(B|KB|MB|GB|TB)/i);
    if (!match) return 0;
    return Number(match[1]) * (1024 ** ['B', 'KB', 'MB', 'GB', 'TB'].indexOf(match[2].toUpperCase()));
  };
  const dockerData = dockerRows.map((row) => ({ type: row.Type, total: Number(row.TotalCount), active: Number(row.Active), size: row.Size, reclaimable: row.Reclaimable, reclaimableBytes: sizeBytes(row.Reclaimable) }));
  const recommendations = [];
  if (memoryPercent >= 80) recommendations.push({ level: level(memoryPercent, 80, 92), text: `Memori ${memoryPercent}% terpakai. Tersisa ${Math.round(memoryFree / 1024 / 1024)} MB.` });
  if (diskPercent >= 75) recommendations.push({ level: level(diskPercent, 75, 90), text: `Disk ${diskPercent}% terpakai. Tinjau image dan backup yang tidak dibutuhkan.` });
  if (cpuLoad >= 0.8) recommendations.push({ level: level(cpuLoad, 0.8, 1), text: `CPU load ${cpuLoad.toFixed(2)} per core dalam satu menit terakhir.` });
  if (containerStates.some((state) => state.includes('unhealthy'))) recommendations.push({ level: 'critical', text: 'Ada container unhealthy yang perlu diperiksa.' });
  const reclaimableImages = dockerData.find((item) => item.type === 'Images')?.reclaimableBytes || 0;
  if (reclaimableImages >= 2 * 1024 ** 3) recommendations.push({ level: 'warning', text: `${Math.round(reclaimableImages / 1024 ** 2)} MB image Docker dapat dibersihkan dengan aman.` });
  return {
    cpu: { cores: cpus().length, load: loadavg().map((value) => Number(value.toFixed(2))), level: level(cpuLoad, 0.8, 1) },
    memory: { total: memoryTotal, used: memoryTotal - memoryFree, free: memoryFree, percent: memoryPercent, level: level(memoryPercent, 80, 92) },
    disk: diskLine.length ? { total: Number(diskLine[0]), used: Number(diskLine[1]), available: Number(diskLine[2]), percent: diskPercent, level: level(diskPercent, 75, 90) } : null,
    uptime: uptime(),
    containers: { total: containerStates.length, running: containerStates.filter((state) => state.startsWith('Up')).length, unhealthy: containerStates.filter((state) => state.includes('unhealthy')).length, stopped: containerStates.filter((state) => !state.startsWith('Up')).length },
    docker: dockerData,
    recommendations,
  };
}

async function discover() {
  const entries = await readdir(appsDir, { withFileTypes: true });
  const projects = await readProjects();
  return Promise.all(entries.filter((entry) => entry.isDirectory() && !projects.some((project) => project.name === entry.name || project.directory === entry.name)).map(async (entry) => {
    const directory = join(appsDir, entry.name);
    try { await access(join(directory, '.git')); return { name: entry.name, hasCompose: Boolean(await existingCompose(directory)), observed: true }; } catch { return null; }
  })).then((items) => items.filter(Boolean));
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET' && url.pathname === '/') return html(res);
    if (req.method === 'GET' && url.pathname === '/app.js') return asset(res, 'app.js', 'application/javascript; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/styles.css') return asset(res, 'styles.css', 'text/css; charset=utf-8');
    if (req.method === 'POST' && url.pathname === '/api/login') {
      if (rateLimited(req)) return json(res, 429, { error: 'Try again later' });
      const input = await body(req);
      if (!equal(String(input.password || ''), adminPassword)) {
        const key = req.socket.remoteAddress || 'unknown'; loginAttempts.set(key, [...(loginAttempts.get(key) || []), Date.now()]);
        return json(res, 401, { error: 'Invalid password' });
      }
      const value = makeSession();
      return json(res, 200, { csrf: value.csrf }, { 'set-cookie': `sid=${value.token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800` });
    }
    if (req.method === 'POST' && url.pathname === '/api/logout') {
      const value = requireAuth(req, res, true); if (!value) return;
      sessions.delete(value.token); return json(res, 200, {}, { 'set-cookie': 'sid=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0' });
    }
    if (req.method === 'GET' && url.pathname === '/api/session') {
      const value = requireAuth(req, res); if (!value) return;
      return json(res, 200, { csrf: value.csrf });
    }
    if (req.method === 'GET' && url.pathname === '/api/projects') {
      if (!requireAuth(req, res)) return;
      return json(res, 200, await Promise.all((await readProjects()).map(projectView)));
    }
    if (req.method === 'GET' && url.pathname === '/api/observed') {
      if (!requireAuth(req, res)) return;
      return json(res, 200, await discover());
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      if (!requireAuth(req, res)) return;
      return json(res, 200, await hostStatus());
    }
    if (req.method === 'POST' && url.pathname === '/api/maintenance/cleanup') {
      if (!requireAuth(req, res, true)) return;
      return json(res, 200, { output: await cleanupDocker() });
    }
    if (req.method === 'POST' && url.pathname === '/api/projects') {
      if (!requireAuth(req, res, true)) return;
      const project = validateProject(await body(req));
      const projects = await readProjects();
      if (projects.some((item) => item.name === project.name || item.domain === project.domain)) return json(res, 409, { error: 'Project name or domain already exists' });
      project.createdAt = new Date().toISOString(); project.status = 'pending'; projects.push(project); await saveProjects(projects);
      return json(res, 201, await projectView(project));
    }
    const projectPreview = url.pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/deletion-preview$/);
    if (req.method === 'GET' && projectPreview) {
      if (!requireAuth(req, res)) return;
      const project = (await readProjects()).find((item) => item.name === projectPreview[1]);
      if (!project) return json(res, 404, { error: 'Project not found' });
      return json(res, 200, await deletionPreview(project));
    }
    const deletion = url.pathname.match(/^\/api\/projects\/([a-z0-9-]+)$/);
    if (req.method === 'DELETE' && deletion) {
      if (!requireAuth(req, res, true)) return;
      const input = await body(req);
      if (input.confirmation !== deletion[1]) return json(res, 400, { error: 'Type the exact project name to delete it permanently' });
      const project = (await readProjects()).find((item) => item.name === deletion[1]);
      if (!project) return json(res, 404, { error: 'Project not found' });
      await deleteProject(project);
      return json(res, 200, { deleted: project.name });
    }
    const action = url.pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/(deploy|deploy-local|restart|start|stop|cleanup)$/);
    if (req.method === 'POST' && action) {
      if (!requireAuth(req, res, true)) return;
      const projects = await readProjects(); const project = projects.find((item) => item.name === action[1]);
      if (!project) return json(res, 404, { error: 'Project not found' });
      if (action[2] === 'cleanup') {
        const output = await commandLogged(project, 'docker', ['image', 'prune', '-f']);
        return json(res, 200, { output });
      }
      if (['restart', 'start', 'stop'].includes(action[2])) {
        return json(res, 200, { status: action[2], ...(await lifecycle(project, action[2])) });
      }
      if (project.mode === 'adopted') deployAdopted(project, action[2] === 'deploy-local').catch(() => {});
      else deploy(project).catch(() => {});
      return json(res, 202, { status: 'deploying' });
    }
    const logs = url.pathname.match(/^\/api\/projects\/([a-z0-9-]+)\/logs$/);
    if (req.method === 'GET' && logs) {
      if (!requireAuth(req, res)) return;
      const projects = await readProjects(); if (!projects.some((item) => item.name === logs[1])) return json(res, 404, { error: 'Project not found' });
      try { return json(res, 200, { log: (await readFile(join(logsDir, `${logs[1]}.log`), 'utf8')).slice(-20_000) }); } catch { return json(res, 200, { log: '' }); }
    }
    return json(res, 404, { error: 'Not found' });
  } catch (error) {
    console.error(error);
    return json(res, 400, { error: error.message || 'Bad request' });
  }
}).listen(port, host, () => console.log(`Server Dashboard listening on ${host}:${port}`));
