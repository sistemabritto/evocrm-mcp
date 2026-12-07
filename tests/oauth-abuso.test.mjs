// /authorize sem estado antes da senha (revisões Change/Security de 01/12): o txn é um bilhete HMAC; o GET não guarda nada.
// Sem limite por IP/proxy (decisão do Felipe). Prova: GETs anônimos no MESMO client_id não deslocam o login do dono;
// integridade (HMAC), expiração, uso único (replay, inclusive simultâneo), reinício, senha errada e fluxo PKCE/callback.
// Sobe o oauth-server.mjs real em 127.0.0.1 com configuração sintética. Sem rede externa. Clientes DCR (CIMD exige internet).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { runDir, start, postForm, mcpStatus, CLAUDE_CB, PUBLIC } from './oauth-harness.mjs';

const pkce = () => { const verifier = randomBytes(40).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
const registrar = async base => (await (await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: 'none' }) })).json()).client_id;
const autorizar = async (base, clientId, challenge = pkce().challenge, state = 's1') => {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: CLAUDE_CB, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state });
  const r = await fetch(`${base}/authorize?${q}`);
  return { status: r.status, txn: (await r.text()).match(/name="txn" value="([^"]+)"/)?.[1] };
};
const enviar = (base, txn, password = 'senha-conector') => postForm(`${base}/authorize`, { txn, password });
const login = async (base, txn) => (await enviar(base, txn)).status;
async function emLotes(n, fn, lote = 50) { const out = []; for (let i = 0; i < n; i += lote) out.push(...await Promise.all(Array.from({ length: Math.min(lote, n - i) }, (_, k) => fn(i + k)))); return out; }

test('600 GETs anônimos no MESMO client_id não deslocam o login legítimo (nada é guardado antes da senha)', async t => {
  const { base } = await start(t, runDir(t));
  const cliente = await registrar(base);
  const dono = await autorizar(base, cliente);
  const ataque = await emLotes(600, () => autorizar(base, cliente));
  assert.ok(ataque.every(r => r.status === 200 && r.txn), 'nenhum 503 por capacidade');
  assert.equal(await login(base, dono.txn), 302, 'o bilhete do dono continua válido');
});

test('fluxo PKCE/callback válido: redireciona ao callback com code, state e iss; token só com o verifier certo', async t => {
  const { base } = await start(t, runDir(t));
  const cliente = await registrar(base);
  const certo = pkce();
  const r = await enviar(base, (await autorizar(base, cliente, certo.challenge, 'estado-xyz')).txn);
  assert.equal(r.status, 302);
  const back = new URL(r.headers.get('location'));
  assert.equal(`${back.origin}${back.pathname}`, CLAUDE_CB);
  assert.equal(back.searchParams.get('state'), 'estado-xyz'); assert.equal(back.searchParams.get('iss'), PUBLIC);
  const code = back.searchParams.get('code');
  const tok = await postForm(`${base}/token`, { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_CB, client_id: cliente, code_verifier: certo.verifier });
  assert.equal(tok.status, 200); const body = await tok.json();
  assert.ok(body.access_token && body.refresh_token);
  assert.equal(await mcpStatus(base, body.access_token), 200, 'token emitido funciona no /mcp');
  const outro = pkce();
  const r2 = await enviar(base, (await autorizar(base, cliente, outro.challenge)).txn);
  const code2 = new URL(r2.headers.get('location')).searchParams.get('code');
  const errado = await postForm(`${base}/token`, { grant_type: 'authorization_code', code: code2, redirect_uri: CLAUDE_CB, client_id: cliente, code_verifier: pkce().verifier });
  assert.equal(errado.status, 400, 'PKCE: verifier diferente do challenge assinado é recusado');
});

test('uso único: o mesmo bilhete com a senha certa não emite um segundo código (sequencial e simultâneo)', async t => {
  const { base } = await start(t, runDir(t));
  const cliente = await registrar(base);
  const a = await autorizar(base, cliente);
  assert.equal(await login(base, a.txn), 302);
  assert.equal(await login(base, a.txn), 400, 'replay depois do uso');
  const b = await autorizar(base, cliente);
  const corrida = await Promise.all(Array.from({ length: 5 }, () => login(base, b.txn)));
  assert.deepEqual(corrida.sort(), [302, 400, 400, 400, 400], '5 envios simultâneos = 1 código');
});

test('senha errada não consome o bilhete; depois a senha certa conclui', async t => {
  const { base } = await start(t, runDir(t));
  const a = await autorizar(base, await registrar(base));
  const errado = await enviar(base, a.txn, 'senha-errada');
  assert.equal(errado.status, 401); assert.match(await errado.text(), /Senha incorreta/);
  assert.equal(await login(base, a.txn), 302);
});

test('integridade: payload ou assinatura alterados, formato inválido e bilhete forjado são recusados', async t => {
  const { base } = await start(t, runDir(t));
  const cliente = await registrar(base);
  const a = await autorizar(base, cliente);
  const [payload, sig] = a.txn.split('.');
  const dados = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  const trocado = Buffer.from(JSON.stringify({ ...dados, q: { ...dados.q, redirect_uri: 'https://atacante.example.invalid/cb' } })).toString('base64url');
  const casos = {
    'redirect_uri trocado': `${trocado}.${sig}`,
    'exp estendido': `${Buffer.from(JSON.stringify({ ...dados, exp: dados.exp + 3600e3 })).toString('base64url')}.${sig}`,
    'assinatura alterada': `${payload}.${sig.slice(0, -2)}${sig.endsWith('AA') ? 'BB' : 'AA'}`,
    'sem assinatura': payload, 'três partes': `${a.txn}.x`, 'vazio': '',
    'forjado com outra chave': `${payload}.${createHash('sha256').update('x').digest('base64url')}`,
  };
  for (const [nome, txn] of Object.entries(casos)) assert.equal(await login(base, txn), 400, nome);
  assert.equal(await login(base, a.txn), 302, 'o bilhete original segue válido');
});

test('expiração: bilhete vencido é recusado mesmo com a senha certa', async t => {
  const { base } = await start(t, runDir(t), { AUTHZ_TXN_TTL_SECONDS: '1' });
  const a = await autorizar(base, await registrar(base));
  await new Promise(r => setTimeout(r, 1300));
  assert.equal(await login(base, a.txn), 400);
});

test('reinício troca a chave: bilhete de antes do reinício é recusado', async t => {
  const run = runDir(t);
  const s1 = await start(t, run);
  const a = await autorizar(s1.base, await registrar(s1.base));
  await s1.stop();
  const s2 = await start(t, run);
  assert.equal(await login(s2.base, a.txn), 400);
});
