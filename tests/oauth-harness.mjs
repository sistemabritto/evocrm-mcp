// Sobe o oauth-server.mjs ENTREGUE (raiz da árvore) em 127.0.0.1 com configuração sintética. Sem rede externa.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SERVER = join(root, 'oauth-server.mjs');
export const PUBLIC = 'https://mcp.example.invalid';
export const CLAUDE_CB = 'https://claude.ai/api/mcp/auth_callback';
export const sha = s => createHash('sha256').update(s).digest('hex');

function freePort() {
  return new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
}
/** Diretório de execução (state, senhas) que sobrevive a reinícios do servidor dentro do mesmo teste. */
export function runDir(t) {
  const run = mkdtempSync(join(tmpdir(), 'evo-oauth-'));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  const connSalt = randomBytes(16);
  writeFileSync(join(run, 'conn.scrypt'), `${connSalt.toString('hex')}:${scryptSync('senha-conector', connSalt, 64).toString('hex')}`, { mode: 0o600 });
  const apSalt = randomBytes(16);
  writeFileSync(join(run, 'aprov.scrypt'), `scrypt$${apSalt.toString('base64url')}$${scryptSync('senha-aprovador', apSalt, 32).toString('base64url')}`, { mode: 0o600 });
  return run;
}
export async function start(t, run, extraEnv = {}) {
  const port = await freePort();
  const env = { PATH: process.env.PATH, PORT: String(port), PUBLIC_URL: PUBLIC, CONNECTOR_PASSWORD_SCRYPT_FILE: join(run, 'conn.scrypt'),
    EVOCRM_BASE_URL: 'https://crm.example.invalid', EVOCRM_API_TOKEN: 'crm-sintetico', STATE_FILE: join(run, 'state.json'),
    APPROVAL_DIR: join(run, 'approvals'), HUMAN_APPROVAL_ADMIN_ID: 'aprovador-teste', HUMAN_APPROVAL_SCRYPT_FILE: join(run, 'aprov.scrypt'),
    LEGAL_STATE_FILE: join(run, 'juridico.json'), ...extraEnv };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const child = spawn(process.execPath, ['--require', './compat.cjs', SERVER], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', d => { stderr += d; });
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  t.after(() => child.kill('SIGKILL'));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    const code = await Promise.race([exited, new Promise(r => setTimeout(() => r('wait'), 50))]);
    if (code !== 'wait') throw new Error(`servidor saiu (${code}): ${stderr}`);
    try { if ((await fetch(`${base}/healthz`)).status === 200) return { base, stop: async () => { child.kill('SIGTERM'); await exited; } }; } catch { /* subindo */ }
  }
  throw new Error(`servidor não subiu: ${stderr}`);
}
const formBody = o => new URLSearchParams(o).toString();
export const postForm = (url, o) => fetch(url, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: formBody(o) });
/** Fluxo completo: registro → autorização com senha e PKCE → troca do código. */
export async function conectar(base) {
  const reg = await (await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: 'none' }) })).json();
  const verifier = randomBytes(40).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CLAUDE_CB, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's1' });
  const html = await (await fetch(`${base}/authorize?${q}`)).text();
  const txn = html.match(/name="txn" value="([^"]+)"/)[1];
  const auth = await postForm(`${base}/authorize`, { txn, password: 'senha-conector' });
  const code = new URL(auth.headers.get('location')).searchParams.get('code');
  const tok = await postForm(`${base}/token`, { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_CB, client_id: reg.client_id, code_verifier: verifier });
  return { client_id: reg.client_id, status: tok.status, ...(await tok.json()) };
}
/** POST /mcp initialize com o token; devolve o status HTTP. */
export async function mcpStatus(base, token) {
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } } }) });
  await r.arrayBuffer(); return r.status;
}
