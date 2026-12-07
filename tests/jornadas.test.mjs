import test from 'node:test';
import assert from 'node:assert/strict';
const { registerJornadas, GUIA_JORNADAS } = await import('../dist/tools/jornadas.js');

const UUID = '11111111-2222-4333-8444-555555555555';
function fakeCrm() {
  const calls = [];
  return { calls, request: async (method, path, query = {}, body) => { calls.push({ method, path, query, body }); return { data: { ok: true } }; } };
}

test('jornadas: leitura e escrita separadas, apagar é destrutivo', () => {
  const t = {}; registerJornadas((n, d, s, w, run, destr) => { t[n] = { w, destr: !!destr }; }, fakeCrm());
  const leitura = Object.entries(t).filter(([, v]) => !v.w).map(([k]) => k).sort();
  assert.deepEqual(leitura, ['journey_get', 'journey_sessions_list', 'journey_sessions_stats', 'journeys_list', 'jornadas_guia',
    'segment_contact_ids', 'segment_get', 'segment_preview', 'segments_list'].sort());
  assert.deepEqual(Object.entries(t).filter(([, v]) => v.destr).map(([k]) => k).sort(), ['journey_delete', 'journey_session_cancel', 'journey_trigger', 'segment_delete']);
});

test('jornadas: caminhos e corpos no formato do Evo Flow', async () => {
  const t = {}; const crm = fakeCrm();
  registerJornadas((n, d, s, w, run) => { t[n] = run; }, crm);
  await t.journey_create({ name: 'Boas-vindas', is_active: false, flow_triggers: [{ id: 't', type: 'Label' }], flow_data: { nodes: [], edges: [] } });
  assert.deepEqual(crm.calls.at(-1), { method: 'POST', path: '/journeys', query: {}, body: { name: 'Boas-vindas', description: undefined, isActive: false, flowTriggers: [{ id: 't', type: 'Label' }], flowData: { nodes: [], edges: [] } } });
  await t.journey_toggle_active({ journey_id: UUID });
  assert.equal(crm.calls.at(-1).path, `/journeys/${UUID}/toggle-active`);
  await t.journey_trigger({ journey_id: UUID, contact_id: UUID, payload: { origem: 'site' }, usuario_confirmou: true });
  assert.deepEqual(crm.calls.at(-1).body, { contact_id: UUID, data: { origem: 'site' } });
  await t.journey_sessions_list({ journey_id: UUID, status: 'failed', page: 1, limit: 20 });
  assert.deepEqual(crm.calls.at(-1), { method: 'GET', path: `/journeys/${UUID}/sessions`, query: { status: 'failed', page: 1, limit: 20 }, body: undefined });
  await t.segment_preview({ definition: { entryNode: { id: 'e', type: 'Everyone' }, nodes: [] } });
  assert.equal(crm.calls.at(-1).path, '/segments/preview');
  await assert.rejects(() => t.journey_update({ journey_id: UUID }), /ao menos um campo/);
  assert.match(GUIA_JORNADAS, /send-message-node/);
});

const { registerCampanhas } = await import('../dist/tools/campanhas.js');
test('campanhas: envio e retomada são destrutivos; corpo em camelCase', async () => {
  const t = {}; const flags = {}; const crm = fakeCrm();
  registerCampanhas((n, d, s, w, run, destr) => { t[n] = run; flags[n] = { w, destr: !!destr }; }, crm);
  assert.deepEqual(Object.entries(flags).filter(([, v]) => v.destr).map(([k]) => k).sort(),
    ['campaign_delete', 'campaign_execute', 'campaign_resume', 'campaign_schedule', 'campaign_stop']);
  await t.campaign_create({ title: 'Black', name: 'black-a', type: 'simple', channel_type: 'Channel::Whatsapp', inbox_id: UUID, send_to_all: false, tags: ['lead'] });
  const b = crm.calls.at(-1).body;
  assert.equal(crm.calls.at(-1).path, '/campaigns');
  assert.equal(b.channelType, 'Channel::Whatsapp'); assert.equal(b.inboxId, UUID); assert.deepEqual(b.tags, ['lead']);
  await assert.rejects(() => t.campaign_execute({ campaign_id: UUID, usuario_confirmou: false }), /usuario_confirmou/);
  await assert.rejects(() => t.campaign_update({ campaign_id: UUID, changes: { scheduleTo: 'x' } }), /não editáveis/);
  await t.campaign_schedule({ campaign_id: UUID, schedule_to: '2026-12-01T09:00:00-03:00', usuario_confirmou: true });
  assert.deepEqual(crm.calls.at(-1).body, { scheduleTo: '2026-12-01T09:00:00-03:00' });
  await t.campaign_template_add({ campaign_id: UUID, message_template_id: UUID, variant: 'B' });
  assert.deepEqual(crm.calls.at(-1), { method: 'POST', path: `/campaigns/${UUID}/templates`, query: {}, body: { messageTemplateId: UUID, variant: 'B' } });
});

test('campanhas: execute, schedule e resume recusam confirmação ausente ou false antes da API', async () => {
  const t = {}; const crm = fakeCrm();
  registerCampanhas((n, d, s, w, run) => { t[n] = run; }, crm);

  for (const input of [undefined, false]) {
    await assert.rejects(() => t.campaign_execute({ campaign_id: UUID, ...(input === undefined ? {} : { usuario_confirmou: input }) }),
      /usuario_confirmou/);
    await assert.rejects(() => t.campaign_schedule({ campaign_id: UUID, schedule_to: '2026-12-01T09:00:00-03:00', ...(input === undefined ? {} : { usuario_confirmou: input }) }),
      /usuario_confirmou/);
    await assert.rejects(() => t.campaign_resume({ campaign_id: UUID, ...(input === undefined ? {} : { usuario_confirmou: input }) }),
      /usuario_confirmou/);
    assert.equal(crm.calls.length, 0, 'nenhuma chamada upstream pode ocorrer sem confirmação explícita');
  }
});
