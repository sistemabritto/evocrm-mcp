// OAuth 2.1 (DCR + CIMD + PKCE S256) front for evocrm-mcp, for Claude custom connectors.
// Single-owner login: one connector password (scrypt hash in env). Tokens are opaque, stored hashed.
import { createServer } from 'node:http';
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeSync, openSync, fsyncSync, closeSync, statSync, renameSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { isIP } from 'node:net';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { SUPPORTED_PROTOCOL_VERSIONS, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ListPromptsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from './dist/config.js';
import { createMcpServer } from './dist/server.js';
import { CrmClient } from './dist/crm-client.js';
import { iniciarMonitor } from './dist/legal/monitor.js';
import { webhooksAtivos, tokenValido, webhookAsaas, webhookDocuseal } from './dist/tracking/webhooks.js';

const env = process.env;
if (env.EVOCRM_API_TOKEN_FILE) env.EVOCRM_API_TOKEN = readFileSync(env.EVOCRM_API_TOKEN_FILE, 'utf8').trim();
const PUBLIC = (env.PUBLIC_URL || '').replace(/\/$/, '');           // https://mcp.example.com
const RESOURCE = PUBLIC + '/mcp';
const ORG = env.MCP_ORG_NAME || 'Evo CRM';                            // nome exibido na tela de login
const STATE = env.STATE_FILE || '/data/state.json';
const PASS_HASH = (env.CONNECTOR_PASSWORD_SCRYPT_FILE ? readFileSync(env.CONNECTOR_PASSWORD_SCRYPT_FILE, 'utf8') : env.CONNECTOR_PASSWORD_SCRYPT || '').trim(); // salt_hex:hash_hex
const DISABLED = (env.MCP_DISABLED_TOOLS || '').split(',').map(s => s.trim()).filter(Boolean);
// Sessão: ACCESS_TTL_SECONDS (padrão e máximo 1 h); REFRESH_TTL_DAYS lido com padrão 90 (fim absoluto desde primeiro login)
const ttl = (v, def, min, max) => { if (v == null || v === '') return def; const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def; };
const ACCESS_TTL = ttl(env.ACCESS_TTL_SECONDS, 3600, 300, 3600);
// Teto absoluto de 90 dias (decisão do Felipe): valores acima de 90 em REFRESH_TTL_DAYS são reduzidos a 90.
const REFRESH_TTL_DAYS = ttl(env.REFRESH_TTL_DAYS, 90, 1, 90);
const REFRESH_TTL = REFRESH_TTL_DAYS * 86400;
const CODE_TTL = 300;
// Token fixo opcional (Claude Code, Codex, scripts): Authorization: Bearer *** de STATIC_TOKEN_FILE>.
const STATIC_SHA = env.STATIC_TOKEN_FILE && existsSync(env.STATIC_TOKEN_FILE) ? createHash('sha256').update(readFileSync(env.STATIC_TOKEN_FILE, 'utf8').trim()).digest() : null;
if (!PUBLIC.startsWith('https://') || !/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(PASS_HASH)) { console.error('Config inválida (PUBLIC_URL/senha).'); process.exit(1); }
const config = loadConfig({ ...env, MCP_SCOPE: 'write' }, 'stdio');
delete env.EVOCRM_API_TOKEN;

const sha = s => createHash('sha256').update(s).digest('hex');
const rnd = (n = 32) => randomBytes(n).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
function validateState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw Error('invalid state');
  for (const k of ['clients','access','refresh']) {
    if (!state[k] || typeof state[k] !== 'object' || Array.isArray(state[k])) throw Error('invalid state');
    for (const v of Object.values(state[k])) if (!v || typeof v !== 'object' || Array.isArray(v) || (k !== 'clients' && (!Number.isFinite(v.exp) || typeof v.client_id !== 'string'))) throw Error('invalid state');
  }
  if (state.tombstones !== undefined) {
    if (!state.tombstones || typeof state.tombstones !== 'object' || Array.isArray(state.tombstones)) throw Error('invalid state');
    for (const v of Object.values(state.tombstones)) if (!v || typeof v !== 'object' || !Number.isFinite(v.exp) || typeof v.client_id !== 'string' || typeof v.family !== 'string') throw Error('invalid state');
  }
}
// Lápides de refresh já usado: quando um refresh usado vence e sai do estado, o hash dele fica guardado enquanto algum access
// da mesma família ainda vale. Assim um replay depois do vencimento ainda revoga a família (sem lápide, o replay só via
// "token desconhecido" e o access derivado continuava válido).
function pruneInto(candidate, t) {
  candidate.tombstones ??= {};
  const ultimoAccess = family => Math.max(0, ...Object.values(candidate.access).filter(a => a.family === family && a.exp > t).map(a => a.exp));
  for (const [k, v] of Object.entries(candidate.refresh)) if (v.exp <= t) {
    const ate = v.used === true && typeof v.family === 'string' ? ultimoAccess(v.family) : 0;
    if (ate > t) candidate.tombstones[k] = { client_id: v.client_id, family: v.family, exp: ate };
    delete candidate.refresh[k];
  }
  for (const [k, v] of Object.entries(candidate.access)) if (v.exp <= t) delete candidate.access[k];
  for (const [k, v] of Object.entries(candidate.tombstones)) if (v.exp <= t) delete candidate.tombstones[k];
}
// Revoga a família de um refresh reutilizado: access e refresh da família, lápides dela e os access legados (sem family)
// do mesmo cliente, que não têm como ser ligados a uma família e podem ter saído dela.
function revokeFamily(candidate, family, client_id) {
  for (const kind of ['access', 'refresh']) for (const [key, value] of Object.entries(candidate[kind])) {
    if (typeof family === 'string' && value.family === family) delete candidate[kind][key];
    else if (kind === 'access' && value.family === undefined && value.client_id === client_id) delete candidate[kind][key];
  }
  for (const [key, value] of Object.entries(candidate.tombstones ?? {})) if (value.family === family) delete candidate.tombstones[key];
}
let db = { clients: {}, access: {}, refresh: {}, tombstones: {} };
let storageHealthy = true;
let writeHealthy = true;
let reloadRequired = false;
// Assinatura do último arquivo validado (inode, tamanho, mtime, ctime): sem mudança, a requisição não relê nem reprocessa o estado.
// null = nenhum arquivo visto ainda (instalação nova). Depois de visto, o sumiço do arquivo é falha de armazenamento.
let stateSig = null;
const sigOf = () => { const s = statSync(STATE); return [s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':'); };
// Famílias revogadas por replay neste processo: reaplicadas se o estado for recarregado do disco.
const revoked = new Map();
try {
  if (existsSync(STATE)) {
    stateSig = sigOf();
    const loaded = JSON.parse(readFileSync(STATE, 'utf8'));
    validateState(loaded);
    db = { ...db, ...loaded }; db.tombstones ??= {};
    // Converter codes de objeto para Map se existirem no state
    if (loaded.codes && typeof loaded.codes === 'object') db.codes = new Map(Object.entries(loaded.codes));
  }
}
catch { storageHealthy = false; reloadRequired = true; console.error('OAuth: estado ilegível; registros desabilitados'); }
// Commit candidate before replacing live state: write/rename failure keeps in-memory state unchanged.
// Se o arquivo foi trocado por fora depois que o candidato foi montado, aborta: o conteúdo novo não é sobrescrito por um estado velho.
const commit = candidate => { const sig = stateSig; if (!checkStorageHealth() || sig !== stateSig) throw Error('state_unavailable');
  let durable = true;
  pruneInto(candidate, now());
  try {
    // Serializar codes e txns para objetos plain
    const toSave = {
      ...candidate,
      codes: candidate.codes instanceof Map ? Object.fromEntries(candidate.codes) : candidate.codes
    };
    // fsync do arquivo e da pasta: o token só é devolvido depois que a rotação está no disco.
    const fd = openSync(STATE + '.tmp', 'w', 0o600);
    try { const buf = Buffer.from(JSON.stringify(toSave)); for (let o = 0; o < buf.length;) o += writeSync(fd, buf, o); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(STATE + '.tmp', STATE);
    db = candidate; stateSig = sigOf();
    // Depois do rename a troca já vale (recusar aqui faria a nova tentativa parecer replay). Se o fsync da pasta falhar, o /healthz dá 503 e a gravação é refeita a cada 5 s.
    try { const dir = openSync(dirname(STATE), 'r'); try { fsyncSync(dir); } finally { closeSync(dir); } } catch { durable = false; console.error('OAuth: fsync da pasta falhou'); }
    writeHealthy = durable;
  }
  catch (e) { writeHealthy = false; console.error('OAuth: falha persistência'); throw Error('state_unavailable'); } };
// Replay confirmado: a família sai da memória mesmo se a gravação falhar (a próxima gravação persiste a revogação).
const revokeNow = (family, client_id) => { const candidate = structuredClone(db); revokeFamily(candidate, family, client_id); revoked.set(family, client_id);
  try { commit(candidate); } catch (e) { revokeFamily(db, family, client_id); writeHealthy = false; throw e; } };

// Maps globais para codes e txns (carregados do state se existirem)
const codes = (db.codes instanceof Map) ? db.codes :
  (db.codes && typeof db.codes === 'object' && !Array.isArray(db.codes)) ? new Map(Object.entries(db.codes)) : new Map();
// /authorize sem estado antes da senha. O txn do formulário é um bilhete assinado (HMAC-SHA256 com chave aleatória deste
// processo) com client_id, redirect_uri, code_challenge, state, exp e um id único (jti). O GET não guarda nada: GETs anônimos,
// do mesmo client_id ou não, não lotam nem deslocam nada. Uso único: o jti só é gravado DEPOIS da senha correta (usedAuthz,
// até o fim da validade do bilhete); o mesmo bilhete não emite um segundo código. Reiniciar troca a chave e invalida os
// formulários abertos (a pessoa clica em conectar de novo). Pedidos pendentes antigos do estado (db.txns) são descartados.
const AUTHZ_KEY = randomBytes(32);
const AUTHZ_TTL_MS = ttl(env.AUTHZ_TXN_TTL_SECONDS, 600, 1, 600) * 1000;   // padrão e máximo: 10 min
const usedAuthz = new Map();                                              // jti -> exp; só após senha correta
const authzMac = payload => createHmac('sha256', AUTHZ_KEY).update(`evo-authz-v1.${payload}`).digest();
const signAuthz = value => { const p = Buffer.from(JSON.stringify(value)).toString('base64url'); return `${p}.${authzMac(p).toString('base64url')}`; };
const verifyAuthz = token => {
  if (typeof token !== 'string' || token.length > 32768) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return null;
  const given = Buffer.from(parts[1], 'base64url'); const want = authzMac(parts[0]);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  let v; try { v = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch { return null; }
  if (!v || typeof v.jti !== 'string' || !Number.isFinite(v.exp) || v.exp <= Date.now() || !v.client || typeof v.client.client_id !== 'string' ||
      !v.q || typeof v.q.redirect_uri !== 'string' || typeof v.q.code_challenge !== 'string') return null;
  return v;
};
const fails = new Map();

// Limpar db.codes e db.txns pois agora usamos os Maps globais
delete db.codes;
delete db.txns;

// Callbacks aceitos: APENAS ChatGPT, Claude (web/desktop), CIMD oficial do Claude Code (loopback só para este).
const EXACT_REDIRECTS = new Set([
  'https://claude.ai/api/mcp/auth_callback',      // Claude web/desktop/mobile
  'https://claude.com/api/mcp/auth_callback',     // Claude (domínio novo; aceito na 0.8.0 em produção)
  'https://chatgpt.com/connector_platform_oauth_redirect', // ChatGPT platform
  'https://chatgpt.com/connector/oauth',                    // ChatGPT (forma sem callback_id; aceita na 0.8.0)
]);
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const isLoopback = x => x.protocol === 'http:' && LOOPBACK.includes(x.hostname) && /^\/callback(\/[A-Za-z0-9_-]{1,64})?$/.test(x.pathname) && !x.search && !x.hash;
const okRedirect = (u) => { try { if (u.length > 512) return false; const x = new URL(u);
  if (EXACT_REDIRECTS.has(x.href)) return true;
  // ChatGPT: chatgpt.com/connector/oauth/{callback_id}
  if (x.protocol === 'https:' && x.host === 'chatgpt.com' && !x.username && !x.password && /^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(x.pathname) && !x.search && !x.hash) return true;
  // Loopback SÓ para CIMD do Claude Code (validado no getClient / register)
  return isLoopback(x);
} catch { return false; } };
// RFC 8252 §7.3: em loopback a porta pode variar; host e caminho precisam bater exatamente.
const redirectMatches = (registered, given) => registered.some(r => { if (r === given) return true;
  try { const a = new URL(r), b = new URL(given); return isLoopback(a) && isLoopback(b) && a.hostname === b.hostname && a.pathname === b.pathname; } catch { return false; } });
const appName = host => /claude|anthropic/.test(host) ? 'Claude' : /chatgpt|openai/.test(host) ? 'ChatGPT / Codex' : host;

// CIMD (client_id = URL do documento): APENAS URLs oficiais conhecidas. Sem redirect follow.
const allowedCimd = id => id === 'https://claude.ai/oauth/claude-code-client-metadata' ||
  id === 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const cimdCache = new Map();      // id -> { client, exp, stale }: depois de exp, vale até stale só se o documento estiver fora do ar
const cimdPending = new Map();    // uma consulta por id de cada vez
const cimdRetry = new Map();      // após falha, espera 30 s antes de consultar de novo
async function fetchCimd(id) {
  const r = await fetch(id, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } });
  if (!r.ok) throw Error('cimd_unavailable');
  const txt = await r.text(); if (txt.length > 20000) throw Error('cimd_unavailable'); const m = JSON.parse(txt);
  if (m.client_id !== id || !Array.isArray(m.redirect_uris)) throw Error('cimd_unavailable');
  const client = { client_id: id, redirect_uris: m.redirect_uris.filter(u => typeof u === 'string' && okRedirect(u) && (!isLoopback(new URL(u)) || id === 'https://claude.ai/oauth/claude-code-client-metadata')), client_name: String(m.client_name || 'Claude Code').slice(0, 80), cimd: true };
  if (!client.redirect_uris.length) throw Error('cimd_unavailable');
  cimdCache.set(id, { client, exp: Date.now() + 600e3, stale: Date.now() + 86400e3 }); return client;
}
// Cadastros DCR ainda sem login ficam só em memória (o mais antigo sai quando lota) e vão ao disco depois da senha correta.
// O bilhete do /authorize leva o cadastro assinado: depois que o formulário abre, um flood no /register não derruba o login.
const PENDING_MAX = ttl(env.PENDING_CLIENTS_MAX, 20000, 10, 20000);
const pendingClients = new Map();
async function getClient(id) {
  if (Object.hasOwn(db.clients, id)) return Array.isArray(db.clients[id].redirect_uris) ? db.clients[id] : null;
  if (pendingClients.has(id)) return pendingClients.get(id);
  if (!allowedCimd(id)) return null;
  const hit = cimdCache.get(id), agora = Date.now(); if (hit && hit.exp > agora) return hit.client;
  try {
    if ((cimdRetry.get(id) || 0) > agora) throw Error('cimd_unavailable');
    if (!cimdPending.has(id)) cimdPending.set(id, fetchCimd(id).catch(e => { cimdRetry.set(id, Date.now() + 30e3); throw e; }).finally(() => cimdPending.delete(id)));
    return await cimdPending.get(id);
  } catch { if (hit && hit.stale > agora) return hit.client; throw Error('cimd_unavailable'); }
}

const ipOf = req => { const ip = (req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean).pop() || req.socket.remoteAddress || ''; return isIP(ip) ? ip : '?'; };
const pruneFails = () => { const t = Date.now(); for (const [k, v] of fails) { const f = v.filter(x => t - x < 3600e3); if (f.length) fails.set(k, f); else fails.delete(k); } };
// Navegador que já acertou a senha recebe um cookie assinado e tem contador próprio: erros de terceiros (por IP ou no total) não
// bloqueiam o dono. O cookie não autentica: a senha continua obrigatória. A chave deriva do hash da senha (trocar a senha anula).
const DEVICE_KEY = createHmac('sha256', PASS_HASH).update('evo-device-v1').digest();
const deviceMac = id => createHmac('sha256', DEVICE_KEY).update(id).digest('base64url');
const deviceOf = req => { const m = (req.headers.cookie || '').match(/(?:^|;\s*)__Host-evo_dev=([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})(?:;|$)/);
  return m && timingSafeEqual(Buffer.from(m[2]), Buffer.from(deviceMac(m[1]))) ? m[1] : null; };
const deviceCookie = id => `__Host-evo_dev=${id}.${deviceMac(id)}; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax`;
const limited = key => { const t = Date.now(); if ((fails.get(key) || []).filter(x => t - x < 15 * 60e3).length >= 5) return true;
  return !key.startsWith('dev:') && [...fails].filter(([k]) => !k.startsWith('dev:')).flatMap(([, v]) => v).filter(x => t - x < 3600e3).length >= 30; };
const checkPass = p => { const [s, h] = PASS_HASH.split(':'); const d = scryptSync(String(p || ''), Buffer.from(s, 'hex'), 64);
  return timingSafeEqual(d, Buffer.from(h, 'hex')); };

const json = (res, status, obj, extra = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra }); res.end(JSON.stringify(obj)); };
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
const page = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai https://claude.com https://chatgpt.com http://localhost:* http://127.0.0.1:* http://[::1]:*; frame-ancestors 'none'", 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  res.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(ORG)} — CRM</title>
<style>body{font-family:system-ui,sans-serif;background:#f4f1ea;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}main{background:#fff;padding:28px;border-radius:12px;max-width:380px;width:90%;box-shadow:0 4px 20px #0002}h1{font-size:20px;margin:0 0 8px;color:#1f2a44}p{color:#444;font-size:14px}input{width:100%;box-sizing:border-box;padding:12px;font-size:16px;border:1px solid #bbb;border-radius:8px;margin:8px 0 14px}button{width:100%;padding:12px;font-size:16px;background:#1f2a44;color:#fff;border:0;border-radius:8px;cursor:pointer}.e{color:#b00020}</style></head><body><main>${body}</main></body></html>`); };

async function readBody(req, max = 65536) { const ch = []; let n = 0; for await (const c of req) { n += c.length; if (n > max) throw new Error('big'); ch.push(c); } return Buffer.concat(ch); }
const form = buf => Object.fromEntries(new URLSearchParams(buf.toString('utf8')));

function loginPage(res, txn, client, redirectHost, err) {
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(redirectHost);
  const app = local ? (client.client_name || 'app no computador') : appName(redirectHost);
  page(res, err ? 401 : 200, `<h1>Conectar ${esc(app)} ao CRM</h1><p><b>${esc(client.client_name || app)}</b> quer acessar o CRM de ${esc(ORG)} (contatos, conversas, funil, tarefas e modelos de WhatsApp).</p><p>Retorno para: <b>${esc(redirectHost)}</b></p>
${err ? `<p class="e">${esc(err)}</p>` : ''}<form method="post" action="/authorize"><input type="hidden" name="txn" value="${esc(txn)}"><label>Senha do conector<input type="password" name="password" autocomplete="current-password" required autofocus></label><button type="submit">Autorizar</button></form>`);
}

function issueTokens(client_id, previous = null, oldHash = null) {
  const at = rnd(), rt = rnd(), t = now(), candidate = structuredClone(db);
  const family = previous?.family || rnd(16);
  const first = previous ? previous.first_token_at : t;   // renovação só chega aqui com marco confiável (ver /token)
  const expiry = Math.min(previous?.exp ?? Infinity, first + REFRESH_TTL);
  if (oldHash) candidate.refresh[oldHash].used = true;
  if (Object.hasOwn(candidate.clients, client_id) && !candidate.clients[client_id].first_token_at) candidate.clients[client_id].first_token_at = t;
  candidate.access[sha(at)] = { client_id, exp: t + ACCESS_TTL, family };
  candidate.refresh[sha(rt)] = { client_id, exp: expiry, family, first_token_at: first };
  commit(candidate);
  return { access_token: at, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: rt, scope: 'crm' };
}

const prm = { resource: RESOURCE, authorization_servers: [PUBLIC], scopes_supported: ['crm'], bearer_methods_supported: ['header'], resource_name: `CRM ${ORG}` };
const asm = { issuer: PUBLIC, authorization_endpoint: PUBLIC + '/authorize', token_endpoint: PUBLIC + '/token', registration_endpoint: PUBLIC + '/register',
  response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'], scopes_supported: ['crm'], client_id_metadata_document_supported: true,
  authorization_response_iss_parameter_supported: true };

function toHeaders(req) { const headers = new Headers(); for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  const pv = headers.get('mcp-protocol-version'); if (pv !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(pv)) headers.delete('mcp-protocol-version');
  return headers; }

function withEmptyLists(server) {
  const s = server.server; s.registerCapabilities({ resources: {}, prompts: {} });
  s.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [] }));
  s.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({ resourceTemplates: [] }));
  s.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: [] }));
  return server; }

// Função para verificar saúde do armazenamento tentando ler o state file
function checkStorageHealth() {
  try {
    if ((reloadRequired || stateSig) && !existsSync(STATE)) throw Error('state missing');
    if (existsSync(STATE)) {
      const sig = sigOf();
      if (!reloadRequired && sig === stateSig) { storageHealthy = true; return true; }
      const content = readFileSync(STATE, 'utf8');
      const state = JSON.parse(content);
      validateState(state);
      // Arquivo trocado por fora (restauração, revogação manual) ou recuperado: passa a valer, com as revogações deste processo reaplicadas.
      { db = state; db.tombstones ??= {}; delete db.codes; delete db.txns; for (const [f, c] of revoked) revokeFamily(db, f, c); reloadRequired = false; }
      stateSig = sig;
    }
    storageHealthy = true; return true;
  } catch {
    storageHealthy = false; reloadRequired = true;
    console.error('OAuth: state file corrompido ou inacessível; armazenamento desabilitado');
    return false;
  }
}

const ALLOWED_ORIGINS = new Set(['https://claude.ai', 'https://claude.com', 'https://chatgpt.com']);
async function handleMcp(req, res) {
  if (!checkStorageHealth()) return json(res, 503, { error: 'temporarily_unavailable', error_description: 'armazenamento indisponível' });
  if (req.headers.origin && !ALLOWED_ORIGINS.has(req.headers.origin)) return json(res, 403, { error: 'Origem não autorizada.' });
  const m = (req.headers.authorization || '').match(/^Bearer ([A-Za-z0-9_-]{20,200})$/);
  const rec = m && db.access[sha(m[1])];
  const fixo = m && STATIC_SHA && timingSafeEqual(createHash('sha256').update(m[1]).digest(), STATIC_SHA);
  if (!fixo && (!rec || rec.exp <= now())) return json(res, 401, { error: 'invalid_token' }, { 'WWW-Authenticate': `Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource", scope="crm"` });
  if (req.method !== 'POST') return json(res, 405, { error: 'Use POST.' }, { Allow: 'POST' });
  let body; try { body = await readBody(req, 1024 * 1024); } catch { return json(res, 413, { error: 'Corpo grande demais.' }); }
  const headers = toHeaders(req);
  const request = new Request(new URL(req.url, 'http://localhost'), { method: 'POST', headers, body });
  const server = withEmptyLists(createMcpServer(config, 'write'));
  for (const name of DISABLED) server._registeredTools?.[name]?.disable?.();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try { await server.connect(transport); const r = await transport.handleRequest(request);
    res.writeHead(r.status, { ...Object.fromEntries(r.headers), 'Cache-Control': 'no-store' }); res.end(Buffer.from(await r.arrayBuffer()));
  } catch { if (!res.headersSent) json(res, 500, { error: 'Falha MCP.' }); } finally { await server.close(); }
}

const tokenSha = f => (f && existsSync(f) ? createHash('sha256').update(readFileSync(f, 'utf8').trim()).digest() : null);
const INTERNOS = { '/agente/mcp': { sha: tokenSha(env.AGENT_TOKEN_FILE), toolset: 'emails' }, '/atendimento/mcp': { sha: tokenSha(env.ATTENDANCE_TOKEN_FILE), toolset: 'atendimento' } };
async function handleAgentMcp(req, res, alvo) {
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.origin) return json(res, 403, { error: 'Só pela rede interna.' });
  const m = (req.headers.authorization || '').match(/^Bearer ([A-Za-z0-9_-]{20,200})$/);
  if (!alvo.sha || !m || !timingSafeEqual(createHash('sha256').update(m[1]).digest(), alvo.sha)) return json(res, 401, { error: 'invalid_token' });
  if (req.method !== 'POST') return json(res, 405, { error: 'Use POST.' }, { Allow: 'POST' });
  let body; try { body = await readBody(req, 1024 * 1024); } catch { return json(res, 413, { error: 'Corpo grande demais.' }); }
  const headers = toHeaders(req);
  const request = new Request(new URL(req.url, 'http://localhost'), { method: 'POST', headers, body });
  const server = withEmptyLists(createMcpServer(config, 'write', new CrmClient(config), alvo.toolset));
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try { await server.connect(transport); const r = await transport.handleRequest(request);
    res.writeHead(r.status, { ...Object.fromEntries(r.headers), 'Cache-Control': 'no-store' }); res.end(Buffer.from(await r.arrayBuffer()));
  } catch { if (!res.headersSent) json(res, 500, { error: 'Falha MCP.' }); } finally { await server.close(); }
}

// Poda de vencidos: access, refresh e lápides
function pruneExpired() {
  if (!checkStorageHealth()) throw Error('state_unavailable');
  const t = now(), ms = Date.now();
  const candidate = structuredClone(db);
  let changed = false;
  const antes = JSON.stringify([candidate.access, candidate.refresh, candidate.tombstones ?? {}]);
  pruneInto(candidate, t);
  changed = antes !== JSON.stringify([candidate.access, candidate.refresh, candidate.tombstones]);
  if (changed) commit(candidate);
}

// Gravação falhou: tenta de novo a cada 5 s, para persistir revogação pendente e o /healthz voltar sozinho.
setInterval(() => { if (!writeHealthy && checkStorageHealth()) try { commit(structuredClone(db)); } catch { } }, 5e3).unref();
// Limpeza periódica + limpeza inicial
setInterval(() => { try { pruneExpired(); } catch { } }, 60e3).unref();
// Limpeza inicial: não lançar erro se storage indisponível, apenas pular
try { pruneExpired(); } catch { console.error('OAuth: limpeza inicial indisponível'); }

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, PUBLIC); const p = url.pathname;
    if (p === '/healthz') {
      if (!checkStorageHealth() || !writeHealthy) return json(res, 503, { ok: false, error: 'storage_unavailable' });
      return json(res, 200, { ok: true });
    }
    if (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp') return json(res, 200, prm);
    if (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/oauth-authorization-server/mcp' || p === '/.well-known/openid-configuration') return json(res, 200, asm);
    if (p === '/mcp') return await handleMcp(req, res);
    if (Object.hasOwn(INTERNOS, p)) return await handleAgentMcp(req, res, INTERNOS[p]);
    if ((p === '/webhooks/asaas' || p === '/webhooks/docuseal') && req.method === 'POST') {
      if (!webhooksAtivos()) return json(res, 404, { error: 'not_found' });
      const tk = p === '/webhooks/asaas' ? req.headers['asaas-access-token'] : req.headers['x-tracking-token'];
      if (!tokenValido(Array.isArray(tk) ? tk[0] : tk)) return json(res, 401, { error: 'invalid_token' });
      let body; try { body = JSON.parse((await readBody(req, 512 * 1024)).toString('utf8')); } catch { return json(res, 400, { error: 'json inválido' }); }
      const crm = new CrmClient(config);
      const r = p === '/webhooks/asaas' ? await webhookAsaas(crm, body) : await webhookDocuseal(crm, body);
      return json(res, 200, { ok: true, ...r });
    }
    if (p === '/register' && req.method === 'POST') {
      if (!checkStorageHealth()) return json(res, 503, { error: 'temporarily_unavailable', error_description: 'armazenamento indisponível' });
      let m; try { m = JSON.parse((await readBody(req)).toString('utf8')); } catch { return json(res, 400, { error: 'invalid_client_metadata' }); }
      // Loopback só é válido para CIMD (Claude Code) que não usa /register; rejeitar loopback aqui
      const uris = (Array.isArray(m.redirect_uris) ? m.redirect_uris : []).filter(u => typeof u === 'string' && okRedirect(u) && !isLoopback(new URL(u))).slice(0, 10);
      if (!uris.length || uris.join('').length > 1024) return json(res, 400, { error: 'invalid_redirect_uri', error_description: 'Somente callbacks do Claude (web/desktop) e ChatGPT/Codex são aceitos.' });
      const id = 'c_' + rnd(16); const method = ['client_secret_post', 'client_secret_basic'].includes(m.token_endpoint_auth_method) ? m.token_endpoint_auth_method : 'none';
      const c = { client_id: id, redirect_uris: uris, client_name: String(m.client_name || 'Claude').slice(0, 80), token_endpoint_auth_method: method, created: now() };
      let secret; if (method !== 'none') { secret = rnd(); c.secret_hash = sha(secret); }
      if (pendingClients.size >= PENDING_MAX) pendingClients.delete(pendingClients.keys().next().value);
      pendingClients.set(id, c);
      return json(res, 201, { client_id: id, ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}), client_id_issued_at: c.created,
        redirect_uris: uris, client_name: c.client_name, token_endpoint_auth_method: method, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
    }
    if (p === '/authorize' && req.method === 'GET') {
      if (!checkStorageHealth()) return page(res, 503, '<h1>Serviço indisponível</h1><p>Tente novamente em alguns instantes.</p>');
      const q = Object.fromEntries(url.searchParams); const client = await getClient(q.client_id || '');
      if (!client) return page(res, 400, '<h1>Cliente desconhecido</h1><p>Remova e adicione o conector de novo no app (Claude, ChatGPT/Codex).</p>');
      if (!q.redirect_uri || !okRedirect(q.redirect_uri) || (isLoopback(new URL(q.redirect_uri)) && (!client.cimd || q.client_id !== 'https://claude.ai/oauth/claude-code-client-metadata')) || !redirectMatches(client.redirect_uris, q.redirect_uri)) return page(res, 400, '<h1>Endereço de retorno inválido</h1>');
      // PKCE S256 obrigatório, code_challenge 43-128 chars base64url
      if (q.response_type !== 'code' || q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge || '')) return page(res, 400, '<h1>Pedido inválido (PKCE S256 obrigatório)</h1>');
      if ((q.state || '').length > 1024 || q.redirect_uri.length > 2048) return page(res, 400, '<h1>Pedido inválido</h1>');
      const txn = signAuthz({ jti: rnd(16), client: { client_id: client.client_id, client_name: client.client_name, cimd: Boolean(client.cimd) }, reg: pendingClients.get(client.client_id), q: {redirect_uri: q.redirect_uri, code_challenge: q.code_challenge, state: q.state}, exp: Date.now() + AUTHZ_TTL_MS });
      return loginPage(res, txn, client, new URL(q.redirect_uri).host);
    }
    if (p === '/authorize' && req.method === 'POST') {
      if (!checkStorageHealth()) return page(res, 503, '<h1>Serviço indisponível</h1><p>Tente novamente em alguns instantes.</p>');
      const f = form(await readBody(req)); const t = verifyAuthz(f.txn || '');
      if (!t) return page(res, 400, '<h1>Sessão expirada</h1><p>Volte ao app e clique em conectar de novo.</p>');
      // Cliente CIMD não persiste em db.clients; cliente registrado deve existir no estado ou vir assinado no bilhete (cadastro novo)
      const novo = !t.client.cimd && !Object.hasOwn(db.clients, t.client.client_id);
      if (novo && !t.reg) return page(res, 400, '<h1>Cliente expirado</h1>');
      const ip = ipOf(req), dev = deviceOf(req), key = dev ? `dev:${dev}` : ip;
      if (limited(key)) return page(res, 429, '<h1>Muitas tentativas</h1><p>Aguarde de 15 minutos a 1 hora e tente de novo.</p>');
      if (!checkPass(f.password)) { fails.set(key, [...(fails.get(key) || []), Date.now()]); console.error(`login falhou ip=${ip}`); return loginPage(res, f.txn, t.client, new URL(t.q.redirect_uri).host, 'Senha incorreta.'); }
      // Uso único: conferido e gravado sem await entre os dois passos (o Node não intercala outra requisição aqui).
      const agora = Date.now(); for (const [k, e] of usedAuthz) if (e <= agora) usedAuthz.delete(k);
      if (usedAuthz.has(t.jti)) return page(res, 400, '<h1>Pedido já usado</h1><p>Volte ao app e clique em conectar de novo.</p>');
      if (novo) { const candidate = structuredClone(db); candidate.clients[t.client.client_id] = t.reg; commit(candidate); pendingClients.delete(t.client.client_id); }
      usedAuthz.set(t.jti, t.exp); const code = rnd();
      codes.set(code, { client_id: t.client.client_id, redirect_uri: t.q.redirect_uri, challenge: t.q.code_challenge, exp: Date.now() + CODE_TTL * 1000 });
      console.error(`autorizado client=${t.client.client_id} ip=${ip}`);
      const back = new URL(t.q.redirect_uri); back.searchParams.set('code', code); if (t.q.state) back.searchParams.set('state', t.q.state); back.searchParams.set('iss', PUBLIC);
      res.writeHead(302, { Location: back.href, 'Cache-Control': 'no-store', 'Set-Cookie': deviceCookie(dev || rnd(16)) }); return res.end();
    }
    if (p === '/token' && req.method === 'POST') {
      if (!checkStorageHealth()) return json(res, 503, { error: 'temporarily_unavailable', error_description: 'armazenamento indisponível' });
      const f = form(await readBody(req)); let cid = f.client_id, csec = f.client_secret;
      const basic = (req.headers.authorization || '').match(/^Basic (.+)$/i);
      if (basic) { const [a, b] = Buffer.from(basic[1], 'base64').toString().split(':'); cid = decodeURIComponent(a || ''); csec = decodeURIComponent(b || ''); }
      const client = await getClient(cid || ''); if (!client) return json(res, 401, { error: 'invalid_client' });
      if (client.secret_hash && !(csec && sha(csec) === client.secret_hash)) return json(res, 401, { error: 'invalid_client' });
      if (f.grant_type === 'authorization_code') {
        const c = codes.get(f.code || '');
        if (!c || c.exp < Date.now() || c.client_id !== client.client_id || c.redirect_uri !== f.redirect_uri) return json(res, 400, { error: 'invalid_grant' });
        // PKCE S256 rigoroso: verifier 43-128 chars RFC 7636
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(f.code_verifier || '') || createHash('sha256').update(f.code_verifier).digest('base64url') !== c.challenge) return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE' });
        const result = issueTokens(client.client_id); codes.delete(f.code || ''); return json(res, 200, result);
      }
      if (f.grant_type === 'refresh_token') {
        const h = sha(f.refresh_token || ''); const r = db.refresh[h]; const t = now();
        // Replay depois do vencimento: o refresh usado virou lápide; revoga a família enquanto algum access dela vale.
        if (!r) {
          const tb = db.tombstones?.[h];
          if (tb && tb.exp > t && tb.client_id === client.client_id) { revokeNow(tb.family, tb.client_id); console.error(`replay após vencimento: família revogada client=${tb.client_id}`); }
          return json(res, 400, { error: 'invalid_grant' });
        }
        // Replay de refresh já usado: revoga a família (mesmo vencido) e os access legados. Só o cliente dono do token dispara.
        if (r.client_id !== client.client_id) return json(res, 400, { error: 'invalid_grant' });
        if (r.used) { revokeNow(r.family, r.client_id); console.error(`replay: família revogada client=${r.client_id}`); return json(res, 400, { error: 'invalid_grant' }); }
        if (r.exp <= t) return json(res, 400, { error: 'invalid_grant' });
        // Refresh legado (sem first_token_at próprio) não tem marco confiável do primeiro login: exige reconexão.
        // O first_token_at do cliente não serve, porque pode ter sido gravado na primeira renovação depois do deploy.
        const first = r.first_token_at;
        if (!Number.isFinite(first) || first > t + 300 || typeof r.family !== 'string') {
          const candidate = structuredClone(db); delete candidate.refresh[h]; commit(candidate);
          return json(res, 400, { error: 'invalid_grant', error_description: 'reauth_required' });
        }
        // Fim absoluto: 90 dias desde o primeiro login, mesmo que o registro diga mais (config antiga até 365 dias).
        if (first + REFRESH_TTL <= t) return json(res, 400, { error: 'invalid_grant' });
        return json(res, 200, issueTokens(client.client_id, r, h));
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (p === '/' ) return page(res, 200, '<h1>CRM ' + esc(ORG) + ' — MCP</h1><p>Endereço do conector (Claude, ChatGPT/Codex): <b>' + esc(RESOURCE) + '</b></p>');
    return json(res, 404, { error: 'not_found' });
  } catch (e) {
    console.error('erro', e?.message);
    if (!res.headersSent) {
      if (e?.message === 'state_unavailable' || e?.message === 'cimd_unavailable') json(res, 503, { error: 'temporarily_unavailable' });
      else json(res, 500, { error: 'server_error' });
    }
  }
}).listen(Number(env.PORT || 3000), '0.0.0.0', () => { console.error('MCP OAuth no ar; ferramentas desativadas: ' + (DISABLED.join(',') || 'nenhuma')); iniciarMonitor(config); });

// Limpeza de codes e bilhetes usados expirados
setInterval(() => { pruneFails(); const t = Date.now(); for (const [k, v] of codes) if (v.exp <= t) codes.delete(k); for (const [k, e] of usedAuthz) if (e <= t) usedAuthz.delete(k); }, 60e3).unref();
