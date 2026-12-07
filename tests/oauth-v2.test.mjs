// OAuth escopo v2 (03/12): refresh legado exige marco confiável ou reconexão; replay revoga access legados sem family;
// fim absoluto de 90 dias; replay depois do vencimento revoga a família por lápide enquanto o access derivado ainda vale.
// Sobe o oauth-server.mjs real em 127.0.0.1 com estado sintético semeado (tokens conhecidos, só hashes no estado).
// Determinístico: vencimentos vêm do estado semeado, não de esperas. Sem rede externa nem dados reais.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = 'https://mcp.example.invalid';
const CB = 'https://claude.ai/api/mcp/auth_callback';
const SENHA = 'senha-sintetica-do-conector';
const salt = randomBytes(16);
const PASS = `${salt.toString('hex')}:${scryptSync(SENHA, salt, 64).toString('hex')}`;
const sha = s => createHash('sha256').update(s).digest('hex');
const agora = () => Math.floor(Date.now() / 1000);
const DIA = 86400;
const tok = () => randomBytes(32).toString('base64url');

const portaLivre = () => new Promise(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

async function subir(t, estado, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'evo-oauth-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state.json');
  if (estado) writeFileSync(stateFile, JSON.stringify(estado), { mode: 0o600 });
  const port = await portaLivre();
  const env = { PATH: process.env.PATH, PORT: String(port), PUBLIC_URL: PUBLIC, CONNECTOR_PASSWORD_SCRYPT: PASS, STATE_FILE: stateFile,
    EVOCRM_BASE_URL: 'https://crm.example.invalid', EVOCRM_API_TOKEN: 'crm-sintetico', ...extraEnv };
  const child = spawn(process.execPath, ['--require', './compat.cjs', 'oauth-server.mjs'], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', d => { stderr += d; });
  const saiu = new Promise(r => child.on('exit', c => r(c)));
  t.after(() => child.kill('SIGKILL'));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    const c = await Promise.race([saiu, new Promise(r => setTimeout(() => r('esperando'), 25))]);
    if (c !== 'esperando') throw new Error(`servidor saiu (${c}): ${stderr}`);
    try { if ((await fetch(`${base}/healthz`)).status === 200) return { base, estado: () => JSON.parse(readFileSync(stateFile, 'utf8')), log: () => stderr }; } catch { /* subindo */ }
  }
  throw new Error(`servidor não subiu: ${stderr}`);
}
const form = (url, corpo) => fetch(url, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(corpo).toString() });
const renovar = (base, cid, rt) => form(`${base}/token`, { grant_type: 'refresh_token', client_id: cid, refresh_token: rt });
const mcp = (base, at) => fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } } }) });
const cliente = id => ({ client_id: id, redirect_uris: [CB], client_name: 'Claude', token_endpoint_auth_method: 'none', created: agora() - DIA, usage_tracked: true });

test('TTL: REFRESH_TTL_DAYS=365 é limitado a 90 dias desde o primeiro login (login completo)', async t => {
  const { base, estado } = await subir(t, null, { REFRESH_TTL_DAYS: '365' });
  const reg = await (await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CB], token_endpoint_auth_method: 'none' }) })).json();
  const verifier = randomBytes(40).toString('base64url');
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 's' });
  const txn = (await (await fetch(`${base}/authorize?${q}`)).text()).match(/name="txn" value="([^"]+)"/)[1];
  const auth = await form(`${base}/authorize`, { txn, password: SENHA });
  assert.equal(auth.status, 302);
  const code = new URL(auth.headers.get('location')).searchParams.get('code');
  const tk = await (await form(`${base}/token`, { grant_type: 'authorization_code', code, redirect_uri: CB, client_id: reg.client_id, code_verifier: verifier })).json();
  const r = estado().refresh[sha(tk.refresh_token)];
  assert.equal(r.exp - r.first_token_at, 90 * DIA, 'fim absoluto = primeiro login + 90 dias');
  const novo = await (await renovar(base, reg.client_id, tk.refresh_token)).json();
  const r2 = estado().refresh[sha(novo.refresh_token)];
  assert.equal(r2.first_token_at, r.first_token_at, 'a rotação herda o marco');
  assert.equal(r2.exp, r.exp, 'a rotação não estende o fim');
});

test('rotação limita o fim a first_token_at + 90 dias mesmo se o registro disser mais; marco vencido é recusado', async t => {
  const t0 = agora();
  const [ok, venc] = [tok(), tok()];
  const { base, estado } = await subir(t, { clients: { c1: cliente('c1') }, access: {}, refresh: {
    [sha(ok)]: { client_id: 'c1', exp: t0 + 300 * DIA, family: 'F-ok', first_token_at: t0 - 89 * DIA },
    [sha(venc)]: { client_id: 'c1', exp: t0 + 30 * DIA, family: 'F-venc', first_token_at: t0 - 91 * DIA },
  } });
  const novo = await (await renovar(base, 'c1', ok)).json();
  const r = estado().refresh[sha(novo.refresh_token)];
  assert.equal(r.exp, t0 - 89 * DIA + 90 * DIA, 'fim recortado para o primeiro login + 90 dias');
  assert.equal(r.first_token_at, t0 - 89 * DIA);
  const res = await renovar(base, 'c1', venc);
  assert.equal(res.status, 400); assert.equal((await res.json()).error, 'invalid_grant');
});

test('refresh legado (sem first_token_at próprio) exige reconexão, mesmo com first_token_at no cliente', async t => {
  const t0 = agora();
  const legado = tok();
  const { base, estado } = await subir(t, { clients: { c1: { ...cliente('c1'), first_token_at: t0 - DIA } }, access: {},
    refresh: { [sha(legado)]: { client_id: 'c1', exp: t0 + 300 * DIA, family: 'F-legado' } } });
  const res = await renovar(base, 'c1', legado);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'invalid_grant', error_description: 'reauth_required' });
  assert.equal(estado().refresh[sha(legado)], undefined, 'o refresh legado é descartado');
  assert.equal(Object.keys(estado().refresh).length, 0, 'nenhum token novo emitido');
  assert.equal((await renovar(base, 'c1', legado)).status, 400);
});

test('replay de refresh usado revoga a família e os access legados (sem family) do mesmo cliente', async t => {
  const t0 = agora();
  const [r1, r2, a2, al1, al2] = [tok(), tok(), tok(), tok(), tok()];
  const { base, estado } = await subir(t, { clients: { c1: cliente('c1'), c2: cliente('c2') },
    access: { [sha(a2)]: { client_id: 'c1', exp: t0 + 1800, family: 'F' }, [sha(al1)]: { client_id: 'c1', exp: t0 + 20 * DIA }, [sha(al2)]: { client_id: 'c2', exp: t0 + 20 * DIA } },
    refresh: { [sha(r1)]: { client_id: 'c1', exp: t0 + 80 * DIA, family: 'F', first_token_at: t0 - 10 * DIA, used: true },
      [sha(r2)]: { client_id: 'c1', exp: t0 + 80 * DIA, family: 'F', first_token_at: t0 - 10 * DIA } } });
  assert.notEqual((await mcp(base, a2)).status, 401, 'antes do replay o access vale');
  assert.equal((await renovar(base, 'c1', r1)).status, 400);
  const s = estado();
  assert.equal(s.access[sha(a2)], undefined); assert.equal(s.refresh[sha(r2)], undefined);
  assert.equal(s.access[sha(al1)], undefined, 'access legado do mesmo cliente revogado');
  assert.ok(s.access[sha(al2)], 'access legado de outro cliente preservado');
  assert.equal((await mcp(base, a2)).status, 401); assert.equal((await mcp(base, al1)).status, 401);
  assert.notEqual((await mcp(base, al2)).status, 401);
});

test('replay depois do vencimento: lápide revoga a família enquanto o access derivado ainda vale', async t => {
  const t0 = agora();
  const [r1, a2] = [tok(), tok()];
  const { base, estado } = await subir(t, { clients: { c1: cliente('c1') },
    access: { [sha(a2)]: { client_id: 'c1', exp: t0 + 1800, family: 'F' } },
    refresh: { [sha(r1)]: { client_id: 'c1', exp: t0 - 60, family: 'F', first_token_at: t0 - 90 * DIA - 60, used: true } } });
  const s0 = estado();
  assert.equal(s0.refresh[sha(r1)], undefined, 'o refresh vencido saiu do estado na poda');
  assert.deepEqual(s0.tombstones[sha(r1)], { client_id: 'c1', family: 'F', exp: t0 + 1800 }, 'lápide até o fim do último access da família');
  assert.notEqual((await mcp(base, a2)).status, 401);
  assert.equal((await renovar(base, 'c1', r1)).status, 400);
  assert.equal(estado().access[sha(a2)], undefined, 'access derivado revogado');
  assert.equal(estado().tombstones[sha(r1)], undefined);
  assert.equal((await mcp(base, a2)).status, 401);
});

test('lápide só quando necessária: refresh vencido não usado ou sem access vivo não deixa lápide; lápide vencida é podada', async t => {
  const t0 = agora();
  const [naoUsado, semAccess, velha, a] = [tok(), tok(), tok(), tok()];
  const { estado } = await subir(t, { clients: { c1: cliente('c1') },
    access: { [sha(a)]: { client_id: 'c1', exp: t0 + 1800, family: 'F1' } },
    refresh: { [sha(naoUsado)]: { client_id: 'c1', exp: t0 - 60, family: 'F1', first_token_at: t0 - 90 * DIA - 60 },
      [sha(semAccess)]: { client_id: 'c1', exp: t0 - 60, family: 'F2', first_token_at: t0 - 90 * DIA - 60, used: true } },
    tombstones: { [sha(velha)]: { client_id: 'c1', family: 'F3', exp: t0 - 1 } } });
  assert.deepEqual(estado().tombstones, {});
  assert.deepEqual(estado().refresh, {});
});

test('rotação normal segue funcionando, e replay do refresh recém-usado revoga a família', async t => {
  const t0 = agora();
  const r1 = tok();
  const { base, estado } = await subir(t, { clients: { c1: cliente('c1') }, access: {},
    refresh: { [sha(r1)]: { client_id: 'c1', exp: t0 + 80 * DIA, family: 'F', first_token_at: t0 - 10 * DIA } } });
  const novo = await (await renovar(base, 'c1', r1)).json();
  assert.ok(novo.access_token && novo.refresh_token);
  assert.equal((await renovar(base, 'c1', r1)).status, 400, 'replay');
  assert.equal(estado().access[sha(novo.access_token)], undefined);
  assert.equal(estado().refresh[sha(novo.refresh_token)], undefined);
  assert.equal((await renovar(base, 'c1', novo.refresh_token)).status, 400, 'família inteira revogada');
});
