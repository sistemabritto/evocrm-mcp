# Matriz local de compatibilidade MCP v1.0

Verificação local em 2026-12-03. Esta matriz separa o contrato implementado pelo MCP de compatibilidade comprovada no backend: nenhum CRM foi chamado.

## Checkouts e evidências

| Alvo | Evidência local | Core | Jornadas | Segmentos | Campanhas | Resultado |
|---|---|---|---|---|---|---|
| Sistema Britto / Acesse o Capital | O checkout `evo-britto-crm` não foi encontrado em `/home/sistemabritto` (busca até profundidade 7). | Não verificável no checkout. | Não verificável no checkout. | Não verificável no checkout. | Não verificável no checkout. | Bloqueado: falta o checkout/código de rotas da base para provar o contrato. |
| Evo-Jud | `/home/sistemabritto/Documentos/britto/britto-wizard/crm/evo-jud-crm` existe como subdiretório do repositório `britto-wizard` (HEAD `d8c7b959f6f8f356051d149c96a3b8201dcd14f2`). Contém manifesto de stack, sem código da aplicação Rails/API. | Não verificável: manifesto não define rotas nem payloads do Core. | A stack habilita `EVO_FLOW_ENABLED=true`, define `EVO_FLOW_API_URL=http://evocrm_evoflow:3334/api/v1`; o gateway interno é o alvo configurado no MCP. | Não verificável: não há controller/proxy de segmentos no checkout. | A stack encaminha publicamente `/api/v1/campaigns` e `/api/v1/journeys` ao Evo Flow. | Parcial: topologia confirma Evo Flow e dashboard próprio, mas não prova contratos das APIs. |

## Contratos que o MCP espera

O `CrmClient` recebe uma origem configurável por `EVOCRM_BASE_URL`, prefixa chamadas com `/api/v1` e não referencia URLs nem assets do dashboard. Para Evo-Jud, o manifesto configura o MCP com o gateway interno (`http://evocrm_evocrm_gateway:3030`); a imagem do frontend é um serviço separado. Isso torna o mesmo binário configurável por instância, mas a compatibilidade backend continua sem prova até existir o checkout da base e o código/contrato das rotas do Evo-Jud.

| Área | Contrato exercitado nos testes locais | Evidência/limite |
|---|---|---|
| Core | `tests/mcp.test.mjs`: composição `/api/v1`, métodos, paths, query/body, headers e envelopes para ferramentas Core. | Testes contra cliente HTTP simulado; não são integração com os dois CRMs. |
| Jornadas | `tests/jornadas.test.mjs`: criação, atualização, ativação, gatilho, sessões e preview de segmentos. | Rotas derivadas do contrato esperado pelo MCP; controllers reais ausentes nos checkouts examinados. |
| Segmentos | `tests/jornadas.test.mjs`: `GET /segments`, detalhe/contact-ids, preview e operações de escrita na implementação. | Não há fonte local que confirme que o gateway CRM encaminha todos esses caminhos no Evo-Jud. |
| Campanhas | `tests/jornadas.test.mjs`: criação, atualização, templates, schedule/execute/resume e endpoints de leitura. | O manifesto Evo-Jud roteia `campaigns` para Evo Flow; bodies/response shapes não estão no checkout. |

## Bloqueios e configuração necessária

- Obter o checkout real de `evo-britto-crm` e fonte/contrato da API usada pela imagem do Evo-Jud; então comparar rotas, permissões, payloads, envelopes e paginação e executar testes de contrato contra servidores locais simulados pelas implementações reais.
- No manifesto MCP do Evo-Jud verificado, `JORNADAS_ENABLED` não está definido. As tools de Jornadas, Segmentos e Campanhas permanecem desativadas até que a configuração da instância habilite explicitamente `JORNADAS_ENABLED=true`.
- O roteador público do Evo-Jud encaminha Journeys e Campaigns ao Evo Flow, mas não declara `/api/v1/segments`. Como o MCP usa o gateway interno, isso não prova falha de acesso interno; é necessário confirmar o proxy CRM→Evo Flow para `segments` antes de declarar compatibilidade.
- O checkout `evo-jud-crm` é configuração de implantação sob o repositório `britto-wizard`, não um checkout independente do código da aplicação. O dashboard próprio não exige acoplamento no MCP e não foi modificado.

## Gate de campanha

`tests/jornadas.test.mjs` cobre agora confirmação ausente e `false` para execute, schedule e resume. Em todos os casos o handler recusa antes de chamar a API simulada. Nenhuma campanha real foi enviada.

## Reversão

Remover `docs/compatibilidade-v1.md` e reverter apenas o acréscimo do teste em `tests/jornadas.test.mjs`. Nenhum arquivo OAuth foi editado nesta etapa.
