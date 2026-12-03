'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Pool } = require('./pgmini');
const { seed, adminExtra, gestor, hashSenha, confereSenha } = require('./seed');

const PORT = +process.env.PORT || 8080;
const DBO = process.env.PGSOCKET
  ? { path: process.env.PGSOCKET, user: process.env.PGUSER || 'postgres', database: process.env.PGDATABASE || 'mednexo' }
  : { host: process.env.PGHOST || 'db', port: +process.env.PGPORT || 5432, user: process.env.PGUSER || 'postgres', database: process.env.PGDATABASE || 'mednexo' };
const pool = new Pool(DBO);
const sessions = new Map();       // token -> {uid, org, papel, nome, exp}
const HTML = () => fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

const send = (res, code, obj, headers = {}) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(b); };
const readBody = (req, max = 1e5) => new Promise((ok, no) => { let d = ''; req.on('data', c => { d += c; if (d.length > max) { no(new Error('corpo grande')); req.destroy(); } }); req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch { no(new Error('JSON inválido')); } }); });
const cookie = req => Object.fromEntries((req.headers.cookie || '').split(';').map(s => s.trim().split('=')).filter(a => a[0]));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const need = (v, m) => { if (v === undefined || v === null || String(v).trim() === '') throw Object.assign(new Error(m), { http: 422 }); return typeof v === 'string' ? v.trim() : v; };
const uuid = (v, m) => { if (!UUID.test(v || '')) throw Object.assign(new Error(m || 'identificador inválido'), { http: 422 }); return v; };

const ipReq = req => String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.socket.remoteAddress || '').split(',')[0].trim() || null;
const ctxReq = (req, org, uid) => ({ org, uid, ip: ipReq(req), ua: req.headers['user-agent'], rid: crypto.randomUUID() });
// ---- links temporários assinados para arquivos (10 min, uso único, presos ao usuário que gerou; auditados na emissão e no uso)
const LINK_K = crypto.createHash('sha256').update('links|' + (process.env.LINK_SEGREDO || process.env.ASAAS_CRIPTO || crypto.randomBytes(32).toString('hex'))).digest();
const linksUsados = new Map();
const CEPS = new Map();
const b64u = b => Buffer.from(b).toString('base64url');
function assinaLink(dados) { const p = b64u(JSON.stringify(dados)); return p + '.' + crypto.createHmac('sha256', LINK_K).update(p).digest('base64url'); }
function confereLink(t) { const [p, sig] = String(t || '').split('.'); if (!p || !sig) return null; const ok = crypto.createHmac('sha256', LINK_K).update(p).digest();
  const dado = Buffer.from(sig, 'base64url'); if (dado.length !== ok.length || !crypto.timingSafeEqual(dado, ok)) return null; const d = JSON.parse(Buffer.from(p, 'base64url').toString()); return d.e > Date.now() ? d : null; }
setInterval(() => { const a = Date.now(); for (const [k, e] of linksUsados) if (e < a) linksUsados.delete(k); }, 60e3).unref();
async function login(req, res, b) {
  const email = need(b.email, 'e-mail obrigatório').toLowerCase(), senha = need(b.senha, 'senha obrigatória');
  const r = await pool.query(`SELECT u.id, u.nome_completo, u.senha_hash, u.ativo, u.tentativas_falhas, u.bloqueado_ate, m.organizacao_id, m.papel
     FROM mednexo.usuario u JOIN mednexo.organizacao_membro m ON m.usuario_id = u.id AND m.ativo WHERE u.email = $1 LIMIT 1`, [email]);
  const u = r.rows[0];
  if (u && u.bloqueado_ate && new Date(u.bloqueado_ate) > new Date()) return send(res, 429, { erro: 'Conta temporariamente bloqueada por tentativas falhas. Tente em 15 minutos.' });
  if (!u || !u.ativo || !confereSenha(senha, u.senha_hash)) {
    if (u) await pool.query(`UPDATE mednexo.usuario SET tentativas_falhas = tentativas_falhas + 1, bloqueado_ate = CASE WHEN tentativas_falhas + 1 >= 5 THEN now() + interval '15 minutes' END WHERE id = $1`, [u.id]);
    if (u) await seg.auditar(ctxReq(req, u.organizacao_id, u.id), 'login_falha', 'usuario', u.id);
    return send(res, 401, { erro: 'E-mail ou senha inválidos.' });
  }
  await pool.query('UPDATE mednexo.usuario SET tentativas_falhas = 0, bloqueado_ate = NULL WHERE id = $1', [u.id]);
  const ctx = ctxReq(req, u.organizacao_id, u.id);
  const et = await seg.aposSenha(u, ctx);
  if (et.desafio) return send(res, 200, { mfa: true, desafio: et.desafio });
  await seg.auditar(ctx, 'login', 'usuario', u.id, { fator: 'senha' });
  abreSessao(req, res, u, et.sessao);
}
function abreSessao(req, res, u, extra = {}) {
  pool.query('UPDATE mednexo.usuario SET ultimo_login_em = now() WHERE id = $1', [u.id]).catch(() => {});
  const tok = crypto.randomBytes(32).toString('hex');
  sessions.set(tok, { uid: u.id, org: u.organizacao_id, papel: u.papel, nome: u.nome_completo, exp: Date.now() + 8 * 3600e3, ...extra });
  send(res, 200, { ok: true, nome: u.nome_completo, papel: u.papel, mfa_pendente: !!extra.mfa_pendente }, { 'Set-Cookie': `sid=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}` });
}

async function cadastro(req, res, b) {
  const convite = process.env.CODIGO_CONVITE;
  if (!convite || convite.length < 8) return send(res, 404, { erro: 'cadastro desativado' });
  const a = Buffer.from(String(b.convite || '')), z = Buffer.from(convite);
  if (a.length !== z.length || !crypto.timingSafeEqual(a, z)) return send(res, 403, { erro: 'Código de convite inválido.' });
  const email = need(b.email, 'e-mail obrigatório').toLowerCase().trim(), nome = need(b.nome, 'nome obrigatório').trim(), senha = need(b.senha, 'senha obrigatória');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return send(res, 400, { erro: 'E-mail inválido.' });
  if (senha.length < 10) return send(res, 400, { erro: 'A senha precisa ter 10 ou mais caracteres.' });
  if ((await pool.query('SELECT 1 FROM mednexo.usuario WHERE email = $1', [email])).rows.length) return send(res, 409, { erro: 'E-mail já cadastrado.' });
  await pool.tx(async c => {
    const org = (await c.query('SELECT id FROM mednexo.organizacao ORDER BY criado_em LIMIT 1')).rows[0].id;
    const id = (await c.query('INSERT INTO mednexo.usuario (email, nome_completo, senha_hash) VALUES ($1,$2,$3) RETURNING id', [email, nome, hashSenha(senha)])).rows[0].id;
    await c.query(`SELECT set_config('app.usuario_id',$1,true), set_config('app.organizacao_id',$2,true)`, [id, org]);
    await c.query(`INSERT INTO mednexo.profissional (usuario_id, numero_registro, uf, especialidade) VALUES ($1,$2,'RJ','Psiquiatria')`, [id, String(100000 + Math.floor(Math.random() * 800000))]);
    const m = (await c.query(`INSERT INTO mednexo.organizacao_membro (organizacao_id, usuario_id, papel) VALUES ($1,$2,'medico_administrador'::mednexo.papel_usuario) RETURNING id`, [org, id])).rows[0].id;
    await c.query('INSERT INTO mednexo.membro_hospital (organizacao_id, membro_id, hospital_id) SELECT $1, $2, id FROM mednexo.hospital', [org, m]);
  });
  send(res, 200, { ok: true });
}

const contr = require('./contratacao')(pool, { need }, { hashSenha });
const tele = require('./tele')(pool, { uuid });
const LIVRES_BLOQUEIO = new Set(['POST /api/logout', 'POST /api/perfil/senha', 'POST /api/assinatura', 'POST /api/tele/encerrar', 'POST /api/tele/nota', 'POST /api/tele/reembolsar']);
const asaas = require('./asaas')(pool, { need, uuid });
tele.usarAsaas(asaas);
const equipe = require('./equipe')(pool, { need, uuid }, { hashSenha, confereSenha, encerrarSessoes: uid => { for (const [k, v] of sessions) if (v.uid === uid) sessions.delete(k); } });
const clin = require('./clinico')(pool, { need, uuid });
const rep = require('./repasse')(pool, { need, uuid });
const docs = require('./documentos')(pool, { need, uuid }, clin);
const ia = require('./ia')(pool, { need, uuid }, clin);
const hosp = require('./hospitais')(pool, { need, uuid });
const routes = {
  // consulta de CEP (ViaCEP, com BrasilAPI de reserva) para preencher endereço; cache em memória
  'GET /api/cep': async (s, c, q) => {
    const cep = String(q.c || '').replace(/\D/g, ''); if (cep.length !== 8) throw Object.assign(new Error('CEP deve ter 8 dígitos.'), { http: 422 });
    if (CEPS.has(cep)) return CEPS.get(cep);
    const busca = async (u, conv) => { const r = await fetch(u, { signal: AbortSignal.timeout(5000), headers: { 'User-Agent': 'MedNexo' } }); if (!r.ok) return r.status === 404 || r.status === 400 ? null : undefined; const j = await r.json(); return conv(j); };
    let v;
    try { v = await busca(`https://viacep.com.br/ws/${cep}/json/`, j => j.erro ? null : { cep, logradouro: j.logradouro || '', bairro: j.bairro || '', cidade: j.localidade || '', uf: j.uf || '' }); } catch { v = undefined; }
    if (v === undefined) try { v = await busca(`https://brasilapi.com.br/api/cep/v1/${cep}`, j => ({ cep, logradouro: j.street || '', bairro: j.neighborhood || '', cidade: j.city || '', uf: j.state || '' })); } catch { v = undefined; }
    if (v === undefined) throw Object.assign(new Error('Não foi possível consultar o CEP agora. Preencha o endereço manualmente.'), { http: 503 });
    if (v === null) throw Object.assign(new Error('CEP não encontrado. Confira os números ou preencha o endereço manualmente.'), { http: 404 });
    if (CEPS.size > 5000) CEPS.clear(); CEPS.set(cep, v); return v;
  },
  'POST /api/arquivo/link': async (s, c, q, b, ctx) => {
    const a = (await c.query('SELECT id, paciente_id, internacao_id, nome_original FROM mednexo.arquivo WHERE id = $1', [uuid(b.id)])).rows[0];
    if (!a) throw Object.assign(new Error('Arquivo não encontrado ou sem permissão.'), { http: 404 });
    const exp = Date.now() + 10 * 60e3, t = assinaLink({ a: a.id, u: s.uid, o: s.org, e: exp, n: crypto.randomBytes(8).toString('hex') });
    await c.query(`SELECT mednexo.auditar_acesso('link_temporario_emitido','arquivo',$1,$2::uuid,$3::uuid,$4::jsonb)`, [a.id, a.paciente_id, a.internacao_id, JSON.stringify({ expira_em: new Date(exp).toISOString() })]);
    return { url: '/api/arquivo/temp?t=' + t, expira_em: new Date(exp).toISOString() };
  },
  'GET /api/me': async (s, c) => ({ nome: s.nome, papel: s.papel, mfa_pendente: !!s.mfa_pendente, mfa_ativo: !!((await seg.mfa(s.uid)) || {}).ativado_em, emergencias_a_revisar: await seg.pendentesRevisao(s), lgpd_pendentes: await lgpd.pendentes(s), ...(await contr.plano(c)), situacao: await asaas.situacao(s.org),
    hospitais: (await c.query('SELECT id, nome_fantasia FROM mednexo.hospital WHERE ativo ORDER BY nome_fantasia')).rows }),
  'GET /api/hospitais': async (s, c) => (await c.query(`SELECT h.id, h.nome_fantasia,
      (SELECT count(*)::int FROM mednexo.leito l WHERE l.hospital_id = h.id AND l.ativo) AS leitos,
      (SELECT count(*)::int FROM mednexo.internacao_movimentacao m WHERE m.hospital_id = h.id AND m.fim IS NULL) AS ocupados
     FROM mednexo.hospital h WHERE h.ativo ORDER BY h.nome_fantasia`)).rows,
  'GET /api/leitos': async (s, c, q) => (await c.query(`SELECT l.id, l.identificacao, u.nome AS unidade FROM mednexo.leito l JOIN mednexo.unidade_internacao u ON u.id = l.unidade_id
     WHERE l.hospital_id = $1 AND l.ativo AND NOT EXISTS (SELECT 1 FROM mednexo.internacao_movimentacao m WHERE m.leito_id = l.id AND m.fim IS NULL) ORDER BY u.nome, l.identificacao`, [uuid(q.hospital_id)])).rows,
  'GET /api/pacientes': async (s, c, q) => (await c.query(`SELECT id, codigo, nome_completo, data_nascimento, alergias_status,
      (SELECT count(*)::int FROM mednexo.vw_paciente_episodios e WHERE e.paciente_id = p.id) AS episodios
     FROM mednexo.paciente p WHERE ($1 = '' OR nome_normalizado LIKE '%' || mednexo.f_norm($1) || '%' OR codigo ILIKE $1 || '%') ORDER BY nome_completo LIMIT 50`, [(q.q || '').slice(0, 80)])).rows,
  'POST /api/pacientes': async (s, c, q, b, ctx) => {
    const t = (v, n = 200) => { const x = String(v ?? '').trim(); return x ? x.slice(0, n) : null; }, d = v => { const x = String(v ?? '').replace(/\D/g, ''); return x || null; };
    const cns = d(b.cns); if (cns && cns.length !== 15) throw Object.assign(new Error('O CNS (cartão SUS) deve ter 15 dígitos.'), { http: 422 });
    const cep = d(b.cep); if (cep && cep.length !== 8) throw Object.assign(new Error('CEP deve ter 8 dígitos.'), { http: 422 });
    const uf = t(b.uf, 2); return (await c.query(`INSERT INTO mednexo.paciente (organizacao_id, nome_completo, nome_mae, cpf, data_nascimento, sexo_registrado, nome_social, rg, rg_orgao_emissor, cns, telefone_principal, email, cep, logradouro, numero_endereco, complemento, bairro, municipio, uf)
     VALUES ($1, $2, $3, NULLIF($4,''), $5::date, COALESCE(NULLIF($6,''),'nao_informado')::mednexo.sexo_registrado, $7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id, codigo`,
     [ctx.org, need(b.nome_completo, 'nome obrigatório'), b.nome_mae || null, (b.cpf || '').replace(/\D/g, ''), need(b.data_nascimento, 'nascimento obrigatório'), b.sexo || '',
      t(b.nome_social), t(b.rg, 30), t(b.rg_orgao_emissor, 20), cns, t(b.telefone, 30), t(b.email, 160), cep, t(b.logradouro), t(b.numero_endereco, 20), t(b.complemento, 100), t(b.bairro, 100), t(b.municipio, 100), uf ? uf.toUpperCase() : null])).rows[0];
  },
  // convênio / particular / SUS do paciente; a operadora é criada no catálogo da organização se ainda não existir
  'POST /api/pacientes/convenio': async (s, c, q, b, ctx) => {
    const cob = ['convenio', 'particular', 'sus'].includes(b.cobertura) ? b.cobertura : null; if (!cob) throw Object.assign(new Error('Informe convênio, particular ou SUS.'), { http: 422 });
    let op = null;
    if (cob === 'convenio') {
      const nome = need(b.operadora, 'Informe o nome do convênio.').slice(0, 120); need(b.numero_carteirinha, 'Informe o número da carteirinha do convênio.');
      // catálogo de operadoras: gravado com o contexto do usuário (auditoria), sem exigir permissão de gestão de hospitais
      op = await pool.tx(async c2 => {
        await c2.query(`SELECT set_config('app.organizacao_id',$1,true), set_config('app.usuario_id',$2,true), set_config('app.ip',$3,true), set_config('app.user_agent',$4,true), set_config('app.request_id',$5,true)`, [ctx.org, ctx.uid, ctx.ip || '', (ctx.ua || '').slice(0, 200), ctx.rid || '']);
        return (await c2.query(`SELECT id FROM mednexo.operadora WHERE organizacao_id = $1 AND lower(nome) = lower($2)`, [ctx.org, nome])).rows[0]
          || (await c2.query(`INSERT INTO mednexo.operadora (organizacao_id, nome) VALUES ($1,$2) ON CONFLICT (organizacao_id, nome) DO UPDATE SET nome = EXCLUDED.nome RETURNING id`, [ctx.org, nome])).rows[0];
      });
    }
    const val = /^\d{4}-\d{2}-\d{2}$/.test(b.validade || '') ? b.validade : null;
    return (await c.query(`INSERT INTO mednexo.paciente_convenio (organizacao_id, paciente_id, cobertura, operadora_id, plano, numero_carteirinha, validade, titular_nome) VALUES ($1,$2,$3::mednexo.tipo_cobertura,$4,$5,$6,$7,$8) RETURNING id`,
      [ctx.org, uuid(b.paciente_id), cob, op && op.id, b.plano ? String(b.plano).slice(0, 120) : null, b.numero_carteirinha ? String(b.numero_carteirinha).slice(0, 40) : null, val, b.titular_nome ? String(b.titular_nome).slice(0, 160) : null])).rows[0];
  },
  'POST /api/pacientes/alergias': async (s, c, q, b) => { await c.query(`UPDATE mednexo.paciente SET alergias_status = $2::mednexo.alergias_status WHERE id = $1`, [uuid(b.paciente_id), need(b.status, 'status obrigatório')]); return { ok: true }; },
  'GET /api/paciente': async (s, c, q) => ({ episodios: (await c.query('SELECT * FROM mednexo.vw_paciente_episodios WHERE paciente_id = $1', [uuid(q.id)])).rows,
     linha: (await c.query('SELECT * FROM mednexo.vw_linha_do_tempo WHERE paciente_id = $1 ORDER BY ocorrido_em DESC LIMIT 100', [q.id])).rows }),
  'GET /api/painel': async (s, c) => (await c.query('SELECT * FROM mednexo.vw_painel_internados ORDER BY hospital, nome_completo')).rows,
  'POST /api/internacoes': async (s, c, q, b, ctx) => {
    const prof = (await c.query('SELECT id FROM mednexo.profissional WHERE usuario_id = $1', [ctx.uid])).rows[0];
    if (!prof) throw Object.assign(new Error('Somente médicos com cadastro profissional (CRM) admitem pacientes.'), { http: 403 });
    const i = (await c.query(`INSERT INTO mednexo.internacao (organizacao_id, paciente_id, hospital_id, modalidade, profissional_responsavel_id, data_admissao, paciente_convenio_id, numero_atendimento_hospital)
      VALUES ($1,$2,$3,$4::mednexo.modalidade_internacao,$5, now(), $6, $7) RETURNING id, codigo`, [ctx.org, uuid(b.paciente_id), uuid(b.hospital_id), need(b.modalidade, 'modalidade obrigatória'), prof.id, b.paciente_convenio_id ? uuid(b.paciente_convenio_id) : null, b.numero_atendimento ? String(b.numero_atendimento).trim().slice(0, 60) || null : null])).rows[0];
    await c.query('INSERT INTO mednexo.internacao_clinico (internacao_id, organizacao_id, motivo_internacao) VALUES ($1,$2,$3)', [i.id, ctx.org, need(b.motivo, 'motivo da internação obrigatório')]);
    if (b.leito_id) await c.query(`INSERT INTO mednexo.internacao_movimentacao (organizacao_id, internacao_id, hospital_id, leito_id, tipo, inicio) VALUES ($1,$2,$3,$4,'admissao', now())`, [ctx.org, i.id, b.hospital_id, uuid(b.leito_id)]);
    return i;
  },
  'GET /api/internacao': async (s, c, q) => {
    const id = uuid(q.id);
    const cab = (await c.query('SELECT * FROM mednexo.vw_paciente_cabecalho WHERE internacao_id = $1', [id])).rows[0];
    if (!cab) throw Object.assign(new Error('Internação não encontrada ou sem permissão.'), { http: 404 });
    await c.query(`SELECT mednexo.auditar_acesso('leitura','internacao',$1,$2::uuid,$1::uuid,'{"origem":"tela"}'::jsonb)`, [id, cab.paciente_id]);
    const registros = (await c.query(`SELECT rc.id, rc.tipo, rc.status, rc.ocorrido_em, u.nome_completo AS autor,
        CASE WHEN rc.status = 'assinado' THEN mednexo.verificar_integridade_registro(rc.id) END AS integro
      FROM mednexo.registro_clinico rc JOIN mednexo.usuario u ON u.id = rc.autor_usuario_id WHERE rc.internacao_id = $1 ORDER BY rc.ocorrido_em DESC`, [id])).rows;
    const pendencias = (await c.query('SELECT tipo, detalhe FROM mednexo.vw_pendencias WHERE internacao_id = $1', [id])).rows;
    return { cab, registros, pendencias };
  },
  'POST /api/registros/assinar': async (s, c, q, b) => { await c.query('SELECT mednexo.assinar_registro($1)', [uuid(b.id)]); return { ok: true }; },
  'POST /api/registros/adendo': async (s, c, q, b, ctx) => { await c.query(`INSERT INTO mednexo.registro_adendo (organizacao_id, registro_id, tipo, justificativa, conteudo) VALUES ($1,$2,'complemento',$3,$4)`,
      [ctx.org, uuid(b.id), need(b.justificativa, 'justificativa obrigatória'), need(b.conteudo, 'conteúdo obrigatório')]); return { ok: true }; },
  'GET /api/auditoria': async (s, c, q, b, ctx) => ({
    quebras: (await c.query('SELECT * FROM mednexo.verificar_cadeia_auditoria($1)', [ctx.org])).rows,
    eventos: (await c.query(`SELECT a.seq, a.ocorrido_em, a.acao, a.entidade, u.nome_completo AS usuario FROM mednexo.auditoria_evento a LEFT JOIN mednexo.usuario u ON u.id = a.usuario_id ORDER BY a.seq DESC LIMIT 60`)).rows }),
};

Object.assign(routes, clin.routes, rep.routes, hosp.routes, docs.routes, ia.routes, tele.routes, equipe.routes, asaas.routes);
const plat = require('./plataforma')(pool); asaas.usarPlanos(plat);
for (const [k, r] of [['POST /api/equipe/membro', 'medicos'], ['POST /api/hospitais', 'hospitais']]) { const h = routes[k]; routes[k] = async (s, ...a) => { await plat.confereLimite(s.org, r); return h(s, ...a); }; }
const seg = require('./seguranca')(pool, { need, uuid, cifra: asaas.cifra, decifra: asaas.decifra, confereSenha, sessions });
Object.assign(routes, seg.routes);
const lgpd = require('./lgpd')(pool, { uuid }); Object.assign(routes, lgpd.routes);
const portal = require('./portal')(pool, { need, uuid, routes, asaas, hashSenha, confereSenha, lgpd });
Object.assign(routes, portal.routes);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); const key = `${req.method} ${url.pathname}`;
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(HTML()); }
    if (req.method === 'GET' && /^\/assets\/(symbol|lockup|icon-192)\.png$/.test(url.pathname)) { const f = path.join(__dirname, 'assets', path.basename(url.pathname)); res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }); return res.end(fs.readFileSync(f)); }
    if (req.method === 'GET' && url.pathname === '/tele') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); return res.end(fs.readFileSync(path.join(__dirname, 'public', 'tele.html'))); }
    if (key === 'GET /health') { await pool.query('SELECT 1'); return send(res, 200, { ok: true, asaas: asaas.configurado() ? (asaas.estado.conectado === null ? 'verificando' : asaas.estado.conectado ? 'conectado' : 'falha') : 'desativado', webhook_asaas: asaas.estado.webhook, antivirus: await require('./antivirus').saude(), ...(asaas.estado.erro_webhook ? { webhook_erro: String(asaas.estado.erro_webhook).slice(0, 200) } : {}), backup: await pool.query(`SELECT status, criado_em, restauracao_ok FROM mednexo.backup_registro ORDER BY id DESC LIMIT 1`).then(r => r.rows[0] ? { ultimo: r.rows[0].criado_em, status: r.rows[0].status, restauracao_testada: r.rows[0].restauracao_ok, atrasado: Date.now() - new Date(r.rows[0].criado_em) > 26 * 3600e3 } : 'nenhum', () => 'nenhum') }); }
    if (req.method === 'GET' && url.pathname === '/portal') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); return res.end(fs.readFileSync(path.join(__dirname, 'public', 'portal.html'))); }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { erro: 'não encontrado' });
    if (req.method === 'POST' && req.headers['content-type'] && !/json/.test(req.headers['content-type'])) return send(res, 415, { erro: 'use JSON' });
    if (key === 'POST /api/asaas/webhook') return asaas.webhook(req, res, readBody, send);
    if (await tele.publico(req, res, key, url, readBody, send)) return;
    if (await portal.publico(req, res, key, url, readBody, send)) return;
    if (key === 'POST /api/contratar') { const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim(); return send(res, 200, await contr.contratar(ip, await readBody(req))); }
    if (key === 'POST /api/cadastro') return await cadastro(req, res, await readBody(req));
    if (key === 'GET /api/arquivo/temp') {
      const t = url.searchParams.get('t'), d = confereLink(t);
      if (!d) return send(res, 410, { erro: 'Link inválido ou expirado. Gere um novo link no MedNexo.' });
      if (linksUsados.has(t)) return send(res, 410, { erro: 'Este link já foi usado. Gere um novo link no MedNexo.' });
      const m = (await pool.query('SELECT m.papel FROM mednexo.organizacao_membro m JOIN mednexo.usuario u ON u.id = m.usuario_id WHERE m.usuario_id = $1 AND m.organizacao_id = $2 AND m.ativo AND u.ativo', [d.u, d.o])).rows[0];
      if (!m) return send(res, 403, { erro: 'Acesso revogado.' });
      linksUsados.set(t, d.e);
      const ctx = ctxReq(req, d.o, d.u);
      const a = await pool.tx(async c => { const r = (await c.query(`SELECT a.id, a.nome_original, a.mime_type, a.paciente_id, a.internacao_id, encode(k.conteudo,'base64') AS b64 FROM mednexo.arquivo a JOIN mednexo.arquivo_conteudo k ON k.arquivo_id = a.id WHERE a.id = $1`, [d.a])).rows[0];
        if (r) await c.query(`SELECT mednexo.auditar_acesso('download_link_temporario','arquivo',$1,$2::uuid,$3::uuid,'{}'::jsonb)`, [r.id, r.paciente_id, r.internacao_id]); return r; }, ctx);
      if (!a) return send(res, 404, { erro: 'Arquivo não encontrado ou sem permissão.' });
      const buf = Buffer.from(a.b64, 'base64'); res.writeHead(200, { 'Content-Type': a.mime_type, 'Content-Length': buf.length, 'Content-Disposition': `inline; filename="${encodeURIComponent(a.nome_original)}"`, 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'" }); return res.end(buf);
    }
    if (key === 'POST /api/login') return await login(req, res, await readBody(req));
    if (key === 'POST /api/login/2fa') { const u = await seg.segundaEtapa(await readBody(req), ctxReq(req)); return abreSessao(req, res, u, {}); }
    const tok = cookie(req).sid; const s = tok && sessions.get(tok);
    if (!s || s.exp < Date.now()) { if (tok) sessions.delete(tok); return send(res, 401, { erro: 'sessão expirada' }); }
    if (key === 'POST /api/logout') { sessions.delete(tok); await seg.auditar(ctxReq(req, s.org, s.uid), 'logout', 'usuario', s.uid); return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; Max-Age=0; Path=/' }); }
    if (key === 'GET /api/tele/eventos') return send(res, 200, await tele.eventosMedico({ org: s.org, uid: s.uid, ip: req.socket.remoteAddress, ua: req.headers['user-agent'], rid: crypto.randomUUID() }, Object.fromEntries(url.searchParams)));
    if (s.mfa_pendente && !seg.LIVRES_MFA.has(key)) return send(res, 403, { erro: 'Configure a verificação em duas etapas para continuar (obrigatória para o seu perfil).', mfa_obrigatorio: true });
    if (req.method === 'POST' && !LIVRES_BLOQUEIO.has(key) && (await asaas.situacao(s.org)).bloqueada)
      return send(res, 402, { erro: 'Conta em modo somente leitura: a assinatura do MedNexo está pendente. Você pode consultar e exportar os prontuários; para voltar a registrar, regularize a assinatura (Equipe → Assinatura).' });
    const h = routes[key]; if (!h) return send(res, 404, { erro: 'rota inexistente' });
    const body = req.method === 'POST' ? await readBody(req, 14e6) : {};
    const ctx = ctxReq(req, s.org, s.uid);
    const out = await pool.tx(c => h(s, c, Object.fromEntries(url.searchParams), body, ctx), ctx);
    if (out && out.__raw) { const f = out.__raw; res.writeHead(200, { 'Content-Type': f.mime, 'Content-Length': f.buf.length, 'Content-Disposition': `inline; filename="${encodeURIComponent(f.nome)}"`, 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'" }); return res.end(f.buf); }
    send(res, 200, out);
  } catch (e) {
    const code = e.http || (e.code === '42501' ? 403 : e.code ? 400 : 500);
    if (code === 500) console.error(e);
    send(res, code, { erro: code === 500 ? 'Erro interno.' : e.message });
  }
});

(async () => {
  for (let i = 0; ; i++) { try { await pool.query('SELECT 1'); break; } catch (e) { if (i > 60) throw e; await new Promise(r => setTimeout(r, 2000)); } }
  const tem = (await pool.query(`SELECT to_regnamespace('mednexo') IS NOT NULL AS ok`)).rows[0].ok;
  if (!tem) { console.log('Aplicando schema MEDNEXO...'); await pool.raw(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')); console.log('Schema aplicado.'); }
  await clin.migrar();
  await rep.migrar();
  await hosp.migrar(); await ia.migrar(); await contr.migrar(); await tele.migrar(); await equipe.migrar(); await asaas.migrar(); await portal.migrar(); await seg.migrar(); await plat.migrar(); await lgpd.migrar();
  await seed(pool, process.env);
  await adminExtra(pool, process.env).catch(e => console.error('admin extra:', e.message));
  await gestor(pool, process.env).catch(e => console.error('gestor:', e.message));
  await require('./demo')(pool, routes, process.env).catch(e => console.error('demo:', e.message));
  server.listen(PORT, '0.0.0.0', () => console.log('MEDNEXO ouvindo em', PORT));
  asaas.iniciar().catch(e => console.error('asaas:', e.message));
})().catch(e => { console.error(e); process.exit(1); });
