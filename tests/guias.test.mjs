import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../dist/config.js';
import { CrmClient } from '../dist/crm-client.js';
import { createMcpServer } from '../dist/server.js';
import { GUIAS } from '../dist/tools/guias.js';

const env = { EVOCRM_BASE_URL: 'https://crm.example.invalid', EVOCRM_API_TOKEN: randomBytes(32).toString('hex') };
const parsed = r => JSON.parse(r.content[0].text);
async function connect(t, jornadas, scope = 'write') {
  const antes = process.env.JORNADAS_ENABLED;
  process.env.JORNADAS_ENABLED = jornadas ? 'true' : 'false';
  const config = loadConfig(env);
  const server = createMcpServer(config, scope, new CrmClient(config, async () => Response.json({ success: true, data: [] })));
  process.env.JORNADAS_ENABLED = antes ?? '';
  const client = new Client({ name: 'guias-test', version: '1.1.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a); await client.connect(b);
  return client;
}

test('guias: toda ferramenta citada existe no servidor completo', async t => {
  const client = await connect(t, true);
  const nomes = new Set((await client.listTools()).tools.map(x => x.name));
  for (const g of GUIAS) {
    for (const f of g.ferramentas) assert.ok(nomes.has(f), `${g.nome} cita ${f}, que não existe`);
    // nomes de ferramenta escritos no texto também precisam existir
    for (const m of g.texto.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)) {
      if (['is_active', 'assignee_type', 'stage_type', 'operation_outcome_unknown', 'follow_up', 'card_fields'].includes(m[0])) continue;
      assert.ok(nomes.has(m[0]), `${g.nome} cita ${m[0]} no texto, que não existe`);
    }
  }
});

test('guias: nenhuma escrita aparece antes de pedir o sim', async t => {
  const client = await connect(t, true);
  const escrita = new Set((await client.listTools()).tools.filter(x => !x.annotations.readOnlyHint).map(x => x.name));
  for (const g of GUIAS) {
    const corpo = g.texto.split('Regras que valem')[0];
    const sim = corpo.search(/espere o sim|com o sim do usuário/);
    for (const m of corpo.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)) {
      if (escrita.has(m[0])) assert.ok(sim >= 0 && m.index > sim, `${g.nome}: ${m[0]} aparece antes do pedido de confirmação`);
    }
  }
  const jornada = GUIAS.find(g => g.nome === 'criar_jornada').texto;
  assert.ok(jornada.indexOf('Ligar é outro sim') < jornada.indexOf('journey_toggle_active'), 'ligar a Jornada precisa de um segundo sim');
  assert.doesNotMatch(jornada, /journey_duplicate e|journey_duplicate,/, 'Jornada não deve ser criada por cópia');
  const lead = GUIAS.find(g => g.nome === 'recuperar_lead_parado').texto;
  for (const f of ['labels_add', 'task_create']) assert.ok(lead.indexOf('espere o sim') < lead.indexOf(f), `${f} só depois do sim`);
});

test('guias: lista e leitura; Jornada só aparece com o módulo ligado', async t => {
  const sem = await connect(t, false);
  const lista = parsed(await sem.callTool({ name: 'guias_listar', arguments: {} })).guias.map(g => g.nome);
  assert.deepEqual(lista, ['montar_funil', 'recuperar_lead_parado', 'resumo_do_dia', 'configurar_agente_sdr']);
  const r = await sem.callTool({ name: 'guia_ler', arguments: { nome: 'criar_jornada' } });
  assert.equal(r.isError, true);
  assert.equal(parsed(r).error, 'not_found');
  const com = await connect(t, true);
  assert.ok(parsed(await com.callTool({ name: 'guias_listar', arguments: {} })).guias.some(g => g.nome === 'criar_jornada'));
  const g = parsed(await com.callTool({ name: 'guia_ler', arguments: { nome: 'recuperar_lead_parado' } }));
  assert.match(g.guia, /conversation_reply_window/);
  assert.match(g.guia, /espere o sim/);
});

test('guias: leitura no escopo read e marcadas como só leitura', async t => {
  const client = await connect(t, false, 'read');
  const tools = (await client.listTools()).tools.filter(x => x.name.startsWith('guia'));
  assert.equal(tools.length, 2);
  for (const x of tools) assert.equal(x.annotations.readOnlyHint, true);
});
