// Ponte servidor -> automação do mini app AuroWallet (Porta C), ISOLADA em processos-filhos.
// O server nunca abre Chrome/GramJS no próprio processo: chama aqui, que roda os scripts de aura-mini/
// (conta secundária, perfil fixo) e devolve o RESULT {status,...} do pay.mjs.
//
// Pré-requisitos (fora do git, em aura-mini/): aura.env (AURA_API_ID/HASH), .session (login secundário).
// Só é chamado quando a flag SNOWFALL_AUTO_PAY=1 (ver server.js). Frágil por natureza (UI do app) —
// é um auxílio ao operador, não um trilho garantido.
import { execFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AURA = path.join(ROOT, 'aura-mini');
const NODE = process.execPath;
const CF = process.env.CF_BASE || 'https://counterflame.com';

const run = (args, timeout) => new Promise((resolve) => {
  execFile(NODE, args, { cwd: ROOT, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ err, stdout: stdout || '', stderr: stderr || '' }));
});

// pronto p/ uso? (sessão secundária + credenciais presentes)
export function portaCDisponivel() {
  try { return fs.statSync(path.join(AURA, '.session')).size > 0 && /AURA_API_ID=\S/.test(fs.readFileSync(path.join(AURA, 'aura.env'), 'utf8')); }
  catch { return false; }
}

// paga (ou faz preview de) um QR NSPK pela conta secundária. Retorna o RESULT do pay.mjs:
//   {status:'success'|'preview'|'failed'|'pending_timeout'|'error', rub?, usdt?, brl?, rate?, msg?, ...}
export async function pagarPortaC(nspk, { pay = true } = {}) {
  if (!/^https?:\/\/\S+/.test(nspk || '')) return { status: 'error', msg: 'nspk inválido' };
  if (!portaCDisponivel()) return { status: 'error', msg: 'conta secundária não configurada (aura-mini/.session / aura.env)' };
  // 1) initData fresco (GramJS, conta secundária)
  const d = await run(['--env-file=aura-mini/aura.env', 'aura-mini/discover.mjs'], 60000);
  if (!/initData bytes/.test(d.stdout)) return { status: 'error', msg: 'discover falhou: ' + (d.stderr || (d.err && d.err.message) || '').slice(0, 160) };
  // 2) pagar (ou preview)
  const p = await run(['aura-mini/pay.mjs', nspk, ...(pay ? ['--pay'] : [])], 210000); // 40s espera do lock + até ~130s de pagamento
  const m = p.stdout.match(/RESULT (\{.*\})/);
  if (!m) return { status: 'error', msg: 'pay sem RESULT: ' + (p.stderr || p.stdout || (p.err && p.err.message) || '').slice(0, 160) };
  try { return JSON.parse(m[1]); } catch { return { status: 'error', msg: 'RESULT inválido' }; }
}

// card_code 'coins/1000' -> {payment_type:'coins', item:1000}; 'snowfall/sf27_gold' -> {payment_type, offer_id, item:1}
function cardBody(code) { const [pt, v] = String(code || '').split('/'); if (!pt || !v) return null; const b = { payment_type: pt }; if (/^\d+$/.test(v)) b.item = Number(v); else { b.offer_id = v; b.item = 1; } return b; }
async function consentV() { try { return (await (await fetch(CF + '/api/payments/prices')).json()).data?.consent?.version || null; } catch { return null; } }
async function criarCobranca(gameId, cardCode) {
  const body = cardBody(cardCode); if (!body) return { ok: false, msg: 'card_code inválido' };
  const v = await consentV(); if (!v) return { ok: false, msg: 'sem consent version' };
  try {
    const r = await fetch(CF + '/api/payments/create', { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ uid: String(gameId), consent: { v }, ...body }) });
    const j = await r.json();
    return j.success ? { ok: true, amount: j.data.amount, paymentUrl: j.data.paymentUrl } : { ok: false, msg: j.message || r.status };
  } catch (e) { return { ok: false, msg: e.message }; }
}
// --- QR SBP direto da API da AuraPay (rápido e confiável; sem Chrome headless) ---
// Fluxo da página: POST /invoice/{id}/fingerprint  ->  POST /invoice/{id}/process {service_id:'sbp'}
//   -> data.payment.payment_data.payment_link = qr.nspk.ru, + expires_in (validade do QR ~= vida da fatura).
// O /process cunha o QR UMA vez por fatura (depois responde "já existe"); por isso só chamamos na hora de pagar.
const AURA_API = 'https://api.aurapay.tech/api/v2/pay-form/invoice';
const AURA_H = { accept: 'application/json', 'content-type': 'application/json', origin: 'https://payform.aurapay.tech', referer: 'https://payform.aurapay.tech/' };
const AURA_FP = { browser_data: { java_enabled: false, platform: 'iPhone', language: 'ru-RU', languages: ['ru-RU'], timezone: 'Europe/Moscow', timezone_offset: -180, screen_width: 390, screen_height: 844, screen_resolution: '390x844', available_screen_resolution: '390x844', window_width: 390, window_height: 844, color_depth: 24, touch_support: true, plugins_support: false, hardware_concurrency: 4, product_sub: '20030107', cookie_enabled: true, do_not_track: false, product: 'Gecko', vendor: 'Apple Computer, Inc.', device_memory: 8, battery: true, canvas_hash: 'x' } };
const invId = (u) => (String(u || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) || [null])[0];
async function apiQr(paymentUrl) {
  const inv = invId(paymentUrl); if (!inv) return null;
  try {
    await fetch(`${AURA_API}/${inv}/fingerprint`, { method: 'POST', headers: AURA_H, body: JSON.stringify(AURA_FP) }).catch(() => {});
    const r = await fetch(`${AURA_API}/${inv}/process`, { method: 'POST', headers: AURA_H, body: JSON.stringify({ service_id: 'sbp' }) });
    const link = (await r.json())?.data?.payment?.payment_data?.payment_link;
    return (link && /qr\.nspk\.ru/.test(link)) ? link : null;
  } catch { return null; }
}
async function extrairNspk(paymentUrl, tentativas = 3) {
  for (let i = 0; i < tentativas; i++) {
    const link = await apiQr(paymentUrl); // 1º: API direta (rápida, sem flakiness)
    if (link) return link;
    const r = await run(['aura-mini/extract-nspk.mjs', paymentUrl], 45000); // fallback: scraping headless
    const m = r.stdout.match(/https:\/\/qr\.nspk\.ru\/[A-Z0-9]+/);
    if (m) return m[0];
    if (i < tentativas - 1) await sleep(1500);
  }
  return null;
}

// Disjuntor: pausa o cartão se houver muitas recusas num intervalo curto (anti-fraude do rail)
const FALHAS = []; const BRK_N = 3, BRK_WIN = 10 * 60_000;
export function cartaoPausado() { const corte = Date.now() - BRK_WIN; while (FALHAS.length && FALHAS[0] < corte) FALHAS.shift(); return FALHAS.length >= BRK_N; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Entrega por cartão (Porta C) para QUALQUER produto: usa o nspk pré-criado (Snowfall) ou cria sob demanda via card_code.
export async function entregarCartao({ gameId, cardCode, nspk, paymentUrl = null }) {
  if (!portaCDisponivel()) return { status: 'error', msg: 'conta secundária não configurada' };
  let rub = null;
  // O NSPK (QR SBP) expira em ~2 min: SEMPRE pagamos um QR fresco, extraído na hora.
  if (paymentUrl) {
    // fatura já aberta (ex.: Snowfall) — re-extrai um QR NOVO dela (a fatura vive 60 min)
    nspk = await extrairNspk(paymentUrl);
    if (!nspk) return { status: 'error', msg: 'extração NSPK falhou (fatura aberta)', paymentUrl };
  } else if (!nspk) {
    if (!cardCode) return { status: 'error', msg: 'produto sem card_code' };
    const c = await criarCobranca(gameId, cardCode);
    if (!c.ok) return { status: 'error', msg: 'create: ' + c.msg };
    rub = c.amount;
    paymentUrl = c.paymentUrl; // id de pagamento da CF/AuraPay — prova p/ disputa
    nspk = await extrairNspk(c.paymentUrl);
    // devolve o paymentUrl mesmo se a extração do QR falhar: o chamador salva a fatura aberta e a
    // próxima tentativa REUSA (re-extrai um QR dela) em vez de criar outra cobrança e bater na trava de 60 min.
    if (!nspk) return { status: 'error', msg: 'extração NSPK falhou', paymentUrl, rub };
  }
  await sleep(1000 + Math.floor(Math.random() * 3000)); // jitter: evita rajada (gatilho anti-fraude)
  const r = await pagarPortaC(nspk, { pay: true });
  if (r.status !== 'success') FALHAS.push(Date.now()); // alimenta o disjuntor
  // guarda as referências (paymentUrl da CF + QR SBP) p/ comprovar pagamento em caso de item não creditado
  return { ...r, rub: r.rub || rub, paymentUrl, nspk };
}
