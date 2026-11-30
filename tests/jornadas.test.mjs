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
  assert.deepEqual(Object.entries(t).filter(([, v]) => v.destr).map(([k]) => k).sort(), ['journey_delete', 'journey_session_cancel', 'segment_delete']);
});

test('jornadas: caminhos e corpos no formato do Evo Flow', async () => {
  const t = {}; const crm = fakeCrm();
  registerJornadas((n, d, s, w, run) => { t[n] = run; }, crm);
  await t.journey_create({ name: 'Boas-vindas', is_active: false, flow_triggers: [{ id: 't', type: 'Label' }], flow_data: { nodes: [], edges: [] } });
  assert.deepEqual(crm.calls.at(-1), { method: 'POST', path: '/journeys', query: {}, body: { name: 'Boas-vindas', description: undefined, isActive: false, flowTriggers: [{ id: 't', type: 'Label' }], flowData: { nodes: [], edges: [] } } });
  await t.journey_toggle_active({ journey_id: UUID });
  assert.equal(crm.calls.at(-1).path, `/journeys/${UUID}/toggle-active`);
  await t.journey_trigger({ journey_id: UUID, contact_id: UUID, payload: { origem: 'site' } });
  assert.deepEqual(crm.calls.at(-1).body, { contact_id: UUID, data: { origem: 'site' } });
  await t.journey_sessions_list({ journey_id: UUID, status: 'failed', page: 1, limit: 20 });
  assert.deepEqual(crm.calls.at(-1), { method: 'GET', path: `/journeys/${UUID}/sessions`, query: { status: 'failed', page: 1, limit: 20 }, body: undefined });
  await t.segment_preview({ definition: { entryNode: { id: 'e', type: 'Everyone' }, nodes: [] } });
  assert.equal(crm.calls.at(-1).path, '/segments/preview');
  await assert.rejects(() => t.journey_update({ journey_id: UUID }), /ao menos um campo/);
  assert.match(GUIA_JORNADAS, /send-message-node/);
});
