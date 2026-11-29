import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AuthError, createAuthStore } from './auth-store.mjs';
import { createMailerFromEnv } from './mailer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 8 * 1024;

function send(response, status, payload) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new AuthError('too-large', 'Requête trop volumineuse.', 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AuthError('bad-json', 'Requête illisible.', 400);
  }
}

function bearer(request) {
  const header = String(request.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

export function createAuthServer({ store, log = console.log } = {}) {
  return createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://localhost');
    const route = `${request.method} ${url.pathname}`;
    try {
      if (route === 'GET /health') return send(response, 200, { ok: true });
      if (route === 'POST /auth/signup') {
        const body = await readJson(request);
        return send(response, 201, await store.signup(body));
      }
      if (route === 'POST /auth/login') {
        const body = await readJson(request);
        return send(response, 200, await store.login(body));
      }
      if (route === 'POST /auth/verify') {
        const body = await readJson(request);
        return send(response, 200, await store.verify(body));
      }
      if (route === 'GET /auth/me') return send(response, 200, await store.me(bearer(request)));
      if (route === 'POST /auth/logout') return send(response, 200, await store.logout(bearer(request)));
      return send(response, 404, { error: { code: 'not-found', message: 'Route inconnue.' } });
    } catch (error) {
      if (error instanceof AuthError) {
        return send(response, error.status, { error: { code: error.code, message: error.message } });
      }
      log(`[camton] erreur inattendue : ${error?.stack || error}`);
      return send(response, 500, { error: { code: 'server-error', message: 'Le serveur a rencontré un problème. Réessaie.' } });
    }
  });
}

async function main() {
  const port = Number(process.env.PORT) || 8787;
  const secret = process.env.CAMTON_AUTH_SECRET;
  if (!secret || secret.length < 16) {
    console.error('CAMTON_AUTH_SECRET manquant : génère-le avec `openssl rand -hex 32`.');
    process.exit(1);
  }
  const dataDir = process.env.CAMTON_DATA_DIR || path.join(HERE, 'data');
  const mailer = await createMailerFromEnv();
  const store = createAuthStore({ file: path.join(dataDir, 'accounts.json'), secret, mailer });
  const server = createAuthServer({ store });
  server.listen(port, () => {
    console.log(`[camton] auth sur http://0.0.0.0:${port} — transport mail : ${mailer.name}`);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[camton] démarrage impossible : ${error.message}`);
    process.exit(1);
  });
}
