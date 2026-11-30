// Jornadas e Segmentos (motor Evo Flow). Só funciona em CRMs com o Evo Flow ligado (EVO_FLOW_ENABLED no CRM);
// o CRM faz proxy de /journeys* e /segments* para o motor. Ligue com JORNADAS_ENABLED=true.
import { z } from 'zod';
import { CrmError, type CrmClient } from '../crm-client.js';
import { id, requireChanges } from './shared.js';
import type { Register } from './types.js';

const json = z.record(z.string(), z.unknown());
const nodes = z.array(json).max(200);

export const GUIA_JORNADAS = `Guia rápido de Jornadas (Evo Flow)

Uma Jornada = flowTriggers (o que dispara) + flowData { nodes, edges } (o desenho, formato React Flow).
O jeito mais seguro de criar: copie uma Jornada existente (journey_get) e ajuste, ou use journey_duplicate.
Um contato fica em uma só sessão ativa por Jornada; ao reaplicar o gatilho com sessão ativa, nada acontece.

GATILHOS (flowTriggers[]): { id, type, name, enabled: true, metadata: {...} }
- Label: metadata { labelId, labelName, labelAction: "applied" | "removed" }
- ContactCreated, ContactUpdated: metadata opcional com filtros de campo
- PipelineStageChanged: metadata { pipelineId, stageId } (etapa de destino)
- CustomAttribute: metadata { attributeName, ... }
- Segment: metadata { segmentId, segmentAction: "entered" | "exited" }
- Webhook: dispara por POST /journeys/trigger/:journeyId
- Event: metadata { eventName } (eventos rastreados)

NÓS (flowData.nodes[]): { id, type, position: {x,y}, data: {...} }
- journey-trigger-node: o início (data { label }). Toda Jornada começa nele.
- wait-node: data { waitType: "time", duration: 1, timeUnit: "minutes"|"hours"|"days" }
  (também waitType "event" com eventType, ou espera por segmento com segmentId/segmentAction)
- send-message-node: data { inboxId, messageMode: "text", message } ou
  { inboxId, messageMode: "template", templateId, templateName, templateLanguage, templateParams }
  WhatsApp oficial fora da janela de 24 h: só template APPROVED. Use variáveis {{contact.name}}.
- add-label-node / remove-label-node: data { labelId, labelName }
- update-contact-node: data { updates: { campo: valor } }
- update-custom-attribute-node: data { attributeName, value }
- assign-to-pipeline-node / move-to-pipeline-stage-node: data { pipeline_id, stage_id }
- create-pipeline-task-node: data { title, description, task_type, priority, assigned_to_id }
- conditional-node: data { paths: [{ id, name, conditions: [{ id, type: "contact"|"trigger"|"system"|"custom", field, operator, value }] }] }
  cada caminho sai por uma edge com sourceHandle = id do caminho (e "default" para o senão)
- split-node: data { variants: [{ id, name, percentage }] } (teste A/B; edges com sourceHandle = id da variante)
- send-webhook-node: data { webhookUrl, method, bodyType: "json", body }
- assign-agent-node, assign-team-node, assign-bot-node, resolve-conversation-node, mute-conversation-node
- send-email-team-node, transfer-journey-node, exit-journey-node

LIGAÇÕES (flowData.edges[]): { id, source, target, sourceHandle? }

SEGMENTOS (definition): { entryNode: { id, type: "And"|"Or"|"Everyone", children: [ids] }, nodes: [...] }
- Label: { id, type: "Label", labelId, condition: "has" | "not_has" }
- Trait: { id, type: "Trait", path: "name", operator: { type: "Equals"|"Exists"|..., value } }
- CustomAttribute: { id, type: "CustomAttribute", attributeName, operator }
- Performed: { id, type: "Performed", event, times, timesOperator: ">=" }
Use segment_preview antes de criar para ver quantos contatos entram.`;

export function registerJornadas(register: Register, crm: CrmClient) {
  register('jornadas_guia', 'Explica como montar Jornadas e Segmentos (gatilhos, tipos de nó, campos). Leia antes de criar ou editar.', {}, false,
    async () => ({ guia: GUIA_JORNADAS }));

  // ---------- Jornadas
  register('journeys_list', 'Lista as Jornadas (automações visuais) com nome, status ativo e gatilhos.', {}, false,
    async () => (await crm.request('GET', '/journeys')).data);
  register('journey_get', 'Mostra uma Jornada completa: gatilhos (flowTriggers) e desenho (flowData com nodes e edges).', { journey_id: id }, false,
    async ({ journey_id }) => (await crm.request('GET', `/journeys/${journey_id}`)).data);
  register('journey_create', 'Cria uma Jornada. Monte flow_triggers e flow_data conforme jornadas_guia. Crie desativada (is_active=false) e ative depois de revisar.', {
    name: z.string().trim().min(1).max(255).describe('Nome da Jornada.'),
    description: z.string().max(2000).optional().describe('Descrição.'),
    is_active: z.boolean().default(false).describe('Ativa ao criar? Padrão: false.'),
    flow_triggers: z.array(json).min(1).max(20).describe('Gatilhos: [{ id, type, name, enabled, metadata }].'),
    flow_data: z.object({ nodes, edges: z.array(json).max(400) }).describe('Desenho: { nodes, edges } no formato React Flow.'),
  }, true, async ({ name, description, is_active, flow_triggers, flow_data }) =>
    (await crm.request('POST', '/journeys', {}, { name, description, isActive: is_active, flowTriggers: flow_triggers, flowData: flow_data })).data);
  register('journey_update', 'Atualiza nome, descrição, gatilhos e/ou desenho de uma Jornada. flow_data e flow_triggers substituem os atuais: leia com journey_get antes.', {
    journey_id: id,
    name: z.string().trim().min(1).max(255).optional(),
    description: z.string().max(2000).optional(),
    flow_triggers: z.array(json).min(1).max(20).optional(),
    flow_data: z.object({ nodes, edges: z.array(json).max(400) }).optional(),
  }, true, async ({ journey_id, name, description, flow_triggers, flow_data }) => {
    requireChanges({ name, description, flow_triggers, flow_data });
    return (await crm.request('PATCH', `/journeys/${journey_id}`, {}, { name, description, flowTriggers: flow_triggers, flowData: flow_data })).data;
  });
  register('journey_toggle_active', 'Liga ou desliga uma Jornada (alterna o estado atual). Ligada, ela age em contatos reais e pode mandar mensagens.', { journey_id: id }, true,
    async ({ journey_id }) => (await crm.request('POST', `/journeys/${journey_id}/toggle-active`)).data);
  register('journey_duplicate', 'Duplica uma Jornada (a cópia é o melhor ponto de partida para uma nova).', { journey_id: id }, true,
    async ({ journey_id }) => (await crm.request('POST', `/journeys/${journey_id}/duplicate`)).data);
  register('journey_delete', 'Apaga uma Jornada. Irreversível.', { journey_id: id }, true,
    async ({ journey_id }) => (await crm.request('DELETE', `/journeys/${journey_id}`)).data ?? { deleted: true }, true);
  register('journey_trigger', 'Dispara uma Jornada com gatilho Webhook para um contato. Pode mandar mensagens a uma pessoa real.', {
    journey_id: id, contact_id: id, payload: json.optional().describe('Dados extras disponíveis como variáveis.'),
    usuario_confirmou: z.boolean().describe('true somente depois que o usuário confirmou explicitamente este disparo.'),
  }, true, async ({ journey_id, contact_id, payload, usuario_confirmou }) => {
    if (usuario_confirmou !== true) throw new CrmError('confirmation_required', 'Pode mandar mensagem a uma pessoa real: pergunte ao usuário e repita com usuario_confirmou=true.');
    return (await crm.request('POST', `/journeys/trigger/${journey_id}`, {}, { contact_id, data: payload ?? {} })).data;
  }, true);

  // ---------- Sessões (cada contato que passa por uma Jornada)
  register('journey_sessions_list', 'Lista as sessões de uma Jornada (quem está ou passou por ela e em que passo).', {
    journey_id: id,
    status: z.enum(['active', 'waiting', 'paused', 'completed', 'failed', 'cancelled']).optional().describe('Filtra por status.'),
    page: z.number().int().min(1).max(10000).default(1), limit: z.number().int().min(1).max(100).default(20),
  }, false, async ({ journey_id, status, page, limit }) => (await crm.request('GET', `/journeys/${journey_id}/sessions`, { status, page, limit })).data);
  register('journey_sessions_stats', 'Números de uma Jornada: sessões por status (ativas, aguardando, concluídas, com falha).', { journey_id: id }, false,
    async ({ journey_id }) => (await crm.request('GET', `/journeys/${journey_id}/sessions/stats`)).data);
  register('journey_session_cancel', 'Cancela a sessão de um contato numa Jornada (ele sai do fluxo).', { journey_id: id, session_id: id }, true,
    async ({ journey_id, session_id }) => (await crm.request('POST', `/journeys/${journey_id}/sessions/${session_id}/cancel`)).data, true);

  // ---------- Segmentos (listas automáticas de contatos)
  register('segments_list', 'Lista os Segmentos (listas automáticas de contatos por regra) com a contagem de contatos.', {
    page: z.number().int().min(1).max(10000).default(1), limit: z.number().int().min(1).max(100).default(20),
  }, false, async ({ page, limit }) => (await crm.request('GET', '/segments', { page, limit })).data);
  register('segment_get', 'Mostra um Segmento com a regra (definition) e a contagem.', { segment_id: id }, false,
    async ({ segment_id }) => (await crm.request('GET', `/segments/${segment_id}`)).data);
  register('segment_contact_ids', 'IDs dos contatos que estão num Segmento.', { segment_id: id }, false,
    async ({ segment_id }) => (await crm.request('GET', `/segments/${segment_id}/contact-ids`)).data);
  register('segment_preview', 'Simula uma regra de Segmento e mostra quantos contatos entrariam, sem salvar.', {
    definition: json.describe('Regra no formato de jornadas_guia (entryNode + nodes).'),
  }, false, async ({ definition }) => (await crm.request('POST', '/segments/preview', {}, { definition })).data);
  register('segment_create', 'Cria um Segmento. Teste a regra com segment_preview antes.', {
    name: z.string().trim().min(1).max(255), definition: json,
    status: z.enum(['running', 'paused']).default('running'),
  }, true, async ({ name, definition, status }) => (await crm.request('POST', '/segments', {}, { name, definition, status })).data);
  register('segment_update', 'Atualiza nome, regra ou status de um Segmento.', {
    segment_id: id, name: z.string().trim().min(1).max(255).optional(), definition: json.optional(),
    status: z.enum(['running', 'paused']).optional(),
  }, true, async ({ segment_id, name, definition, status }) => {
    requireChanges({ name, definition, status });
    return (await crm.request('PATCH', `/segments/${segment_id}`, {}, { name, definition, status })).data;
  });
  register('segment_recompute', 'Recalcula quem está num Segmento agora.', { segment_id: id }, true,
    async ({ segment_id }) => (await crm.request('POST', `/segments/${segment_id}/recompute`)).data);
  register('segment_delete', 'Apaga um Segmento. Irreversível; Jornadas que dependem dele param de disparar.', { segment_id: id }, true,
    async ({ segment_id }) => (await crm.request('DELETE', `/segments/${segment_id}`)).data ?? { deleted: true }, true);
}
