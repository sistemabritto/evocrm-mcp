// Campanhas do motor Evo Flow (disparo em massa por WhatsApp, e-mail ou SMS). Mesmo módulo das Jornadas
// (JORNADAS_ENABLED=true). O CRM publica /api/v1/campaigns direto no Evo Flow, que aceita o token de API do CRM.
import { z } from 'zod';
import { CrmError, type CrmClient } from '../crm-client.js';
import { id, requireChanges } from './shared.js';
import type { Register } from './types.js';

const json = z.record(z.string(), z.unknown());
// Envio real exige o "sim" do usuário: o modelo só pode passar true depois de perguntar e ouvir a confirmação.
const confirmado = z.boolean().describe('true somente depois que o usuário confirmou explicitamente este envio.');
function exigirConfirmacao(ok: boolean) {
  if (ok !== true) throw new CrmError('confirmation_required', 'Envio para pessoas reais: pergunte ao usuário e repita com usuario_confirmou=true.');
}
// campaign_update não mexe em agenda nem em SQL bruto (use campaign_schedule).
const EDITAVEIS = new Set(['title', 'description', 'publisher', 'type', 'channelType', 'inboxId', 'isRateLimit', 'isRunSegment', 'spreadSending',
  'sendToAll', 'steps', 'tags', 'testabName', 'testabSubject', 'testabPercentage', 'testabWinnerCriteria', 'testabDurationHours',
  'recurrenceCount', 'recurrenceSettings', 'phoneNumberStrategy', 'templateAllocationConfig', 'deliveryDistribution', 'triggerConfig']);

export const GUIA_CAMPANHAS = `Guia rápido de Campanhas (Evo Flow)

Campanha = público + modelo(s) de mensagem + caixa de envio + quando enviar.
1. campaign_create: title, name (único, até 40 caracteres, ex.: "black-porto-a"), type, channel_type, inbox_id.
   - type: "simple" (um envio), "testAB" (variantes A/B), "split", "recurring", "trigger" (dispara por evento).
   - channel_type: "Channel::Whatsapp", "Channel::Email" ou "Channel::Sms". Uma caixa (inbox) por campanha.
   - Público: send_to_all=true, ou tags (etiquetas) / steps (filtros), ou trigger_config para type "trigger"
     (trigger_type: "label" com label_id/label_action, "segment" com segment_id/segment_action, "contactCreated", "event", "webhook").
   - spread_sending (horas) espalha o envio; is_rate_limit liga o limite de velocidade.
2. campaign_template_add: liga um modelo de mensagem do CRM (message_template_id; WhatsApp oficial: só modelo APPROVED)
   com variant "A", "B"... (A/B: testab_percentage, testab_winner_criteria e testab_duration_hours na campanha).
3. Confira: campaign_audience_count e campaign_audience_preview (quem vai receber).
4. Envie: campaign_schedule (data e hora ISO) ou campaign_execute (agora). Isso contata pessoas reais e custa dinheiro
   no WhatsApp oficial: só com confirmação explícita do usuário.
5. Acompanhe: campaign_execution_status e campaign_stats; campaign_pause, campaign_resume, campaign_stop.`;

const tipo = z.enum(['simple', 'testAB', 'split', 'recurring', 'trigger']);
const canal = z.enum(['Channel::Whatsapp', 'Channel::Email', 'Channel::Sms']);
const status = z.number().int().min(0).max(6).describe('Status: 0 rascunho, 1 agendada, 2 enviando, 3 pausada, 4 parada, 5 concluída, 6 enviando teste A/B.');

export function registerCampanhas(register: Register, crm: CrmClient) {
  register('campanhas_guia', 'Explica como montar, conferir e disparar Campanhas. Leia antes de criar.', {}, false,
    async () => ({ guia: GUIA_CAMPANHAS }));

  register('campaigns_list', 'Lista as Campanhas com status, tipo e canal.', {
    page: z.number().int().min(1).max(10000).default(1), per_page: z.number().int().min(1).max(100).default(25),
    status: status.optional(), type: tipo.optional(), search: z.string().max(100).optional(),
  }, false, async ({ page, per_page, status: st, type, search }) =>
    (await crm.request('GET', '/campaigns', { page, per_page, status: st, type, search })).data);
  register('campaign_get', 'Mostra uma Campanha completa (público, caixa, agenda, configuração).', { campaign_id: id }, false,
    async ({ campaign_id }) => (await crm.request('GET', `/campaigns/${campaign_id}`)).data);
  register('campaign_stats', 'Resultados de uma Campanha: enviadas, entregues, lidas, respondidas, falhas.', { campaign_id: id }, false,
    async ({ campaign_id }) => (await crm.request('GET', `/campaigns/${campaign_id}/stats`)).data);
  register('campaign_audience_count', 'Quantos contatos a Campanha vai atingir.', { campaign_id: id }, false,
    async ({ campaign_id }) => (await crm.request('GET', `/campaigns/${campaign_id}/audience/count`)).data);
  register('campaign_audience_preview', 'Amostra dos contatos que vão receber a Campanha.', { campaign_id: id }, false,
    async ({ campaign_id }) => (await crm.request('GET', `/campaigns/${campaign_id}/audience/preview`)).data);
  register('campaign_execution_status', 'Andamento do envio de uma Campanha em execução.', { campaign_id: id }, false,
    async ({ campaign_id }) => (await crm.request('GET', `/campaigns/${campaign_id}/execution/status`)).data);
  register('campaign_templates_list', 'Modelos de mensagem (variantes) ligados a uma Campanha.', { campaign_id: id }, false,
    async ({ campaign_id }) => (await crm.request('GET', `/campaigns/${campaign_id}/templates`)).data);

  register('campaign_create', 'Cria uma Campanha em rascunho (não envia nada). Siga campanhas_guia.', {
    title: z.string().trim().min(1).max(255).describe('Título exibido.'),
    name: z.string().trim().min(1).max(40).describe('Identificador único, até 40 caracteres.'),
    description: z.string().max(2000).optional(),
    type: tipo.default('simple'),
    channel_type: canal.default('Channel::Whatsapp'),
    inbox_id: id.describe('Caixa de entrada que envia (inboxes_list).'),
    send_to_all: z.boolean().default(false).describe('Enviar para todos os contatos.'),
    tags: z.array(z.string().trim().min(1).max(100)).max(50).optional().describe('Etiquetas do público.'),
    steps: z.array(json).max(50).optional().describe('Filtros do público (JSON).'),
    spread_sending: z.number().int().min(0).max(720).optional().describe('Espalhar o envio por N horas.'),
    is_rate_limit: z.boolean().optional(),
    is_run_segment: z.boolean().optional().describe('Recalcular o público na hora de enviar.'),
    testab_percentage: z.number().int().min(0).max(100).optional(),
    testab_winner_criteria: z.string().max(50).optional(),
    testab_duration_hours: z.number().int().min(1).max(720).optional(),
    trigger_config: json.optional().describe('Para type "trigger": { trigger_type, ... } (campanhas_guia).'),
    recurrence_settings: json.optional(),
  }, true, async (a) => (await crm.request('POST', '/campaigns', {}, {
    title: a.title, name: a.name, description: a.description, type: a.type, channelType: a.channel_type, inboxId: a.inbox_id,
    sendToAll: a.send_to_all, tags: a.tags, steps: a.steps, spreadSending: a.spread_sending, isRateLimit: a.is_rate_limit, isRunSegment: a.is_run_segment,
    testabPercentage: a.testab_percentage, testabWinnerCriteria: a.testab_winner_criteria, testabDurationHours: a.testab_duration_hours,
    triggerConfig: a.trigger_config, recurrenceSettings: a.recurrence_settings,
  })).data);
  register('campaign_update', 'Atualiza uma Campanha que ainda não foi enviada. Campos no formato da API (camelCase, ex.: { title, tags, sendToAll }).', {
    campaign_id: id, changes: json.describe('Campos a alterar.'),
  }, true, async ({ campaign_id, changes }) => {
    requireChanges(changes);
    const fora = Object.keys(changes).filter(k => !EDITAVEIS.has(k));
    if (fora.length) throw new CrmError('invalid_arguments', `Campos não editáveis aqui: ${fora.join(', ')}. Para agenda use campaign_schedule.`);
    return (await crm.request('PATCH', `/campaigns/${campaign_id}`, {}, changes)).data;
  });
  register('campaign_template_add', 'Liga um modelo de mensagem do CRM a uma Campanha (variante A, B...).', {
    campaign_id: id, message_template_id: id.describe('ID do modelo (message_templates_list).'),
    variant: z.string().trim().min(1).max(5).default('A'),
  }, true, async ({ campaign_id, message_template_id, variant }) =>
    (await crm.request('POST', `/campaigns/${campaign_id}/templates`, {}, { messageTemplateId: message_template_id, variant })).data);
  register('campaign_duplicate', 'Duplica uma Campanha (rascunho novo).', { campaign_id: id }, true,
    async ({ campaign_id }) => (await crm.request('POST', `/campaigns/${campaign_id}/duplicate`)).data);
  register('campaign_schedule', 'Agenda o envio. Contata pessoas reais na data marcada: só com confirmação explícita do usuário.', {
    campaign_id: id, schedule_to: z.string().datetime({ offset: true }).describe('Data e hora ISO 8601, com fuso (ex.: 2026-12-01T09:00:00-03:00).'),
    usuario_confirmou: confirmado,
  }, true, async ({ campaign_id, schedule_to, usuario_confirmou }) => {
    exigirConfirmacao(usuario_confirmou);
    return (await crm.request('POST', `/campaigns/${campaign_id}/schedule`, {}, { scheduleTo: schedule_to })).data;
  }, true);
  register('campaign_execute', 'Dispara a Campanha AGORA. Contata pessoas reais e pode custar dinheiro: só com confirmação explícita do usuário.', {
    campaign_id: id, usuario_confirmou: confirmado,
  }, true, async ({ campaign_id, usuario_confirmou }) => {
    exigirConfirmacao(usuario_confirmou);
    return (await crm.request('POST', `/campaigns/${campaign_id}/execute`, {}, {})).data;
  }, true);
  register('campaign_pause', 'Pausa uma Campanha em envio.', { campaign_id: id }, true,
    async ({ campaign_id }) => (await crm.request('POST', `/campaigns/${campaign_id}/pause`)).data);
  register('campaign_resume', 'Retoma uma Campanha pausada (volta a enviar para pessoas reais).', { campaign_id: id, usuario_confirmou: confirmado }, true,
    async ({ campaign_id, usuario_confirmou }) => {
      exigirConfirmacao(usuario_confirmou);
      return (await crm.request('POST', `/campaigns/${campaign_id}/resume`)).data;
    }, true);
  register('campaign_stop', 'Encerra de vez o envio de uma Campanha.', { campaign_id: id }, true,
    async ({ campaign_id }) => (await crm.request('POST', `/campaigns/${campaign_id}/stop`)).data, true);
  register('campaign_delete', 'Apaga uma Campanha. Irreversível.', { campaign_id: id }, true,
    async ({ campaign_id }) => (await crm.request('DELETE', `/campaigns/${campaign_id}`)).data ?? { deleted: true }, true);
}
