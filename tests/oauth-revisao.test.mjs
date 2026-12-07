// Achados da revisão Codex de 07/12: flood no /register, bloqueio do dono por erros de terceiros, estado sumido ou sem gravação,
// replay por outro cliente, callbacks do ChatGPT e estado no formato da 0.8.0. Servidor real em 127.0.0.1, sem rede externa.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDir, start, conectar, postForm, mcpStatus, sha, CLAUDE_CB } from './oauth-harness.mjs';

const agora = () => Math.floor(Date.now() / 1000);
const registrar = async (base, redirect_uris = [CLAUDE_CB], extra = {}) => { const r = await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ client_name: 'x', redirect_uris, ...extra }) }); return { status: r.status, ...(await r.json()) }; };
const abrir = async (base, client_id, redirect_uri = CLAUDE_CB, state = 's') => {
  const verifier = randomBytes(40).toString('base64url');
  const q = new URLSearchParams({ client_id, redirect_uri, response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state });
  const r = await fetch(`${base}/authorize?${q}`); return { status: r.status, verifier, txn: (await r.text()).match(/name="txn" value="([^"]+)"/)?.[1] };
};
const enviar = (base, txn, password = 'senha-conector', headers = {}) => fetch(`${base}/authorize`, { method: 'POST', redirect: 'manual',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams({ txn, password }).toString() });
const renovar = (base, client_id, refresh_token, extra = {}) => postForm(`${base}/token`, { grant_type: 'refresh_token', client_id, refresh_token, ...extra });

test('flood que lota a fila de cadastros: nada vai ao disco, o formulário aberto conclui e cadastro novo continua possível', async t => {
  const run = runDir(t); const { base } = await start(t, run, { PENDING_CLIENTS_MAX: '100' });
  const dono = await registrar(base, [CLAUDE_CB], { token_endpoint_auth_method: 'client_secret_post' });
  const form = await abrir(base, dono.client_id), semForm = await registrar(base);
  for (let i = 0; i < 300; i += 100) await Promise.all(Array.from({ length: 100 }, () => registrar(base)));
  assert.equal(existsSync(join(run, 'state.json')), false, 'cadastro sem login não grava');
  assert.equal((await abrir(base, semForm.client_id)).status, 400, 'a fila de fato girou');
  const r = await enviar(base, form.txn); assert.equal(r.status, 302);
  const troca = { grant_type: 'authorization_code', code: new URL(r.headers.get('location')).searchParams.get('code'), redirect_uri: CLAUDE_CB, client_id: dono.client_id, code_verifier: form.verifier };
  assert.equal((await postForm(`${base}/token`, troca)).status, 401, 'o secret continua exigido');
  assert.equal((await postForm(`${base}/token`, { ...troca, client_secret: dono.client_secret })).status, 200);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(run, 'state.json'))).clients), [dono.client_id]);
  assert.equal((await conectar(base)).status, 200);
});

test('erros de terceiros não bloqueiam o navegador que já entrou; cookie falso não ajuda e cookie não dispensa a senha', async t => {
  const { base } = await start(t, runDir(t)); const { client_id } = await registrar(base);
  const ok = await enviar(base, (await abrir(base, client_id)).txn); assert.equal(ok.status, 302);
  const setCookie = ok.headers.get('set-cookie'); assert.match(setCookie, /Secure; HttpOnly; SameSite=Lax/);
  const Cookie = setCookie.split(';')[0]; const { txn } = await abrir(base, client_id);
  for (let i = 0; i < 30; i++) assert.equal((await enviar(base, txn, 'errada', { 'X-Forwarded-For': `203.0.113.${i}` })).status, 401);
  assert.equal((await enviar(base, txn)).status, 429, 'anônimo: limite global vale');
  assert.equal((await enviar(base, txn, 'senha-conector', { Cookie: Cookie.slice(0, -3) + 'AAA' })).status, 429, 'cookie forjado');
  assert.equal((await enviar(base, txn, 'errada', { Cookie })).status, 401, 'senha ainda obrigatória');
  assert.equal((await enviar(base, txn, 'senha-conector', { Cookie })).status, 302);
  const b = await abrir(base, client_id);
  for (let i = 0; i < 4; i++) await enviar(base, b.txn, 'errada', { Cookie });
  assert.equal((await enviar(base, b.txn, 'senha-conector', { Cookie })).status, 429, 'cookie tem o próprio limite de 5');
});

test('callbacks do ChatGPT concluem o login; tamanho exagerado e domínio parecido são recusados', async t => {
  const { base } = await start(t, runDir(t));
  for (const cb of ['https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth', 'https://chatgpt.com/connector/oauth/abc_123-X']) {
    const c = await registrar(base, [cb]); assert.equal(c.status, 201, cb);
    const r = await enviar(base, (await abrir(base, c.client_id, cb, 'é'.repeat(1024))).txn);
    assert.equal(r.status, 302, cb); assert.ok(r.headers.get('location').startsWith(`${cb}?code=`));
  }
  for (const cb of [`https://chatgpt.com/connector/oauth/${'a'.repeat(600)}`, 'https://chatgpt.com.evil.example/connector/oauth', 'http://localhost:1/callback']) assert.equal((await registrar(base, [cb])).status, 400, cb);
});

test('replay só é disparado pelo cliente dono do refresh', async t => {
  const { base } = await start(t, runDir(t)); const a = await conectar(base), b = await conectar(base);
  const novo = await (await renovar(base, a.client_id, a.refresh_token)).json();
  assert.equal((await renovar(base, b.client_id, a.refresh_token)).status, 400);
  assert.equal(await mcpStatus(base, novo.access_token), 200, 'outro cliente não revoga');
  assert.equal((await renovar(base, a.client_id, a.refresh_token)).status, 400);
  assert.equal(await mcpStatus(base, novo.access_token), 401);
});

test('replay sem conseguir gravar: 503, mas o access da família cai na hora e não volta ao recarregar o estado', async t => {
  const run = runDir(t), dir = join(run, 'st'), file = join(dir, 'state.json'); mkdirSync(dir);
  const { base } = await start(t, run, { STATE_FILE: file }); const a = await conectar(base);
  const novo = await (await renovar(base, a.client_id, a.refresh_token)).json();
  mkdirSync(`${file}.tmp`);   // abrir o temporário para escrita falha (EISDIR), até para root
  assert.equal((await renovar(base, a.client_id, a.refresh_token)).status, 503);
  assert.equal(await mcpStatus(base, novo.access_token), 401);
  assert.equal((await fetch(`${base}/healthz`)).status, 503);
  renameSync(file, `${file}.x`); assert.equal(await mcpStatus(base, novo.access_token), 503); renameSync(`${file}.x`, file);
  assert.equal(await mcpStatus(base, novo.access_token), 401, 'recarregado do disco, continua revogado');
  rmdirSync(`${file}.tmp`);
  for (let i = 0; i < 80 && (await fetch(`${base}/healthz`)).status !== 200; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal((await fetch(`${base}/healthz`)).status, 200, 'gravação volta sozinha');
  assert.equal(JSON.parse(readFileSync(file)).access[sha(novo.access_token)], undefined, 'revogação pendente foi ao disco');
});

test('estado válido trocado por fora passa a valer sem reiniciar', async t => {
  const run = runDir(t), file = join(run, 'state.json'); const { base } = await start(t, run); const a = await conectar(base);
  const s = JSON.parse(readFileSync(file)); s.access = {}; writeFileSync(`${file}.n`, JSON.stringify(s)); renameSync(`${file}.n`, file);
  assert.equal(await mcpStatus(base, a.access_token), 401);
});

test('estado que some ou corrompe depois de carregado: 503; volta sozinho quando o arquivo volta', async t => {
  const run = runDir(t), file = join(run, 'state.json'); const { base } = await start(t, run); const a = await conectar(base);
  renameSync(file, `${file}.x`);
  assert.equal((await fetch(`${base}/healthz`)).status, 503); assert.equal(await mcpStatus(base, a.access_token), 503);
  assert.equal(existsSync(file), false, 'não recria vazio');
  writeFileSync(file, '{'); assert.equal((await fetch(`${base}/healthz`)).status, 503);
  renameSync(`${file}.x`, file); assert.equal(await mcpStatus(base, a.access_token), 200);
});

test('estado no formato da 0.8.0: access atual vale, refresh pede reconexão e o mesmo client_id reconecta', async t => {
  const run = runDir(t), [at, rt] = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')], t0 = agora();
  writeFileSync(join(run, 'state.json'), JSON.stringify({ clients: { c_velho: { client_id: 'c_velho', redirect_uris: [CLAUDE_CB], client_name: 'Claude', token_endpoint_auth_method: 'none', created: t0 - 9e5 } },
    access: { [sha(at)]: { client_id: 'c_velho', exp: t0 + 86400 } }, refresh: { [sha(rt)]: { client_id: 'c_velho', exp: t0 + 3e7, family: 'F' } } }));
  chmodSync(join(run, 'state.json'), 0o600);
  const { base } = await start(t, run);
  assert.equal(await mcpStatus(base, at), 200);
  assert.equal((await (await renovar(base, 'c_velho', rt)).json()).error_description, 'reauth_required');
  assert.equal((await enviar(base, (await abrir(base, 'c_velho')).txn)).status, 302);
});

test('gravação pendente não sobrescreve um estado restaurado por fora', async t => {
  const run = runDir(t), file = join(run, 'state.json'); const { base } = await start(t, run); const a = await conectar(base), b = await conectar(base);
  await renovar(base, a.client_id, a.refresh_token);
  mkdirSync(`${file}.tmp`); assert.equal((await renovar(base, a.client_id, a.refresh_token)).status, 503);
  const s = JSON.parse(readFileSync(file)); delete s.access[sha(b.access_token)]; s.marca = 1; writeFileSync(`${file}.n`, JSON.stringify(s)); renameSync(`${file}.n`, file);
  rmdirSync(`${file}.tmp`);
  // Sem nenhuma requisição no meio: quem encontra o arquivo novo é o timer de 5 s.
  await new Promise(r => setTimeout(r, 6000));
  const f = JSON.parse(readFileSync(file)); assert.equal(f.marca, 1); assert.equal(f.access[sha(b.access_token)], undefined);
  assert.ok(!Object.values(f.access).some(v => v.client_id === a.client_id), 'revogação reaplicada sobre o estado restaurado');
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});
