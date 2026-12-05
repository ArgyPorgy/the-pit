#!/usr/bin/env node
// One command for the stack: the API server and the web app.
//
//   pnpm dev      server + Vite dev server with hot reload (http://127.0.0.1:5173)
//   pnpm start    builds the web app, then runs the server, which serves it (http://127.0.0.1:8787)
//
// The server reads .env itself. Ctrl-C stops everything.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const prod = process.argv.includes('--prod');
const port = process.env.PORT ?? '8787';
const base = `http://127.0.0.1:${port}`;
const env = { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '), PIT_URL: process.env.PIT_URL ?? base };
const bin = (name) => resolve(root, 'node_modules', '.bin', name);
const children = new Set();
let stopping = false;

function run(name, cmd, args, cwd = root) {
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  const prefix = `[${name}]`.padEnd(9);
  const pipe = (stream, out) => {
    let buf = '';
    stream.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const l of lines) out.write(`${prefix} ${l}\n`);
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code, signal) => {
    children.delete(child);
    if (!stopping) {
      console.error(`${prefix} exited (${signal ?? code}); stopping the rest`);
      shutdown(code ?? 1);
    }
  });
}

async function waitReady(timeoutMs = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${base}/v1/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill('SIGTERM');
  setTimeout(() => {
    for (const c of children) c.kill('SIGKILL');
    process.exit(code);
  }, 8000).unref();
  const check = setInterval(() => {
    if (children.size === 0) {
      clearInterval(check);
      process.exit(code);
    }
  }, 100);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

if (prod && !existsSync(resolve(root, 'apps/web/dist/index.html'))) {
  console.error('apps/web/dist is missing: run `pnpm build` first (pnpm start does this for you).');
  process.exit(1);
}

run('server', bin('tsx'), ['apps/server/src/main.ts']);
if (!(await waitReady())) {
  console.error(`[dev]     server did not become ready on ${base}`);
  shutdown(1);
} else {
  if (!prod) run('web', bin('vite'), [], resolve(root, 'apps/web'));
  console.log(`[dev]     The Pit is up: ${prod ? base : 'http://127.0.0.1:5173'} (API ${base})`);
}
