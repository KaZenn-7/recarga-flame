// Entrega SEMI-AUTOMÁTICA de Snowfall (card-only) via Porta C (AuraPay SBP + intermediário USDT).
//
// Isolado de propósito: NÃO altera o trilho de Stars. O server só chama estas funções para
// produtos tipo 'snowfall'. Importar este arquivo não tem efeito colateral.
//
// Fluxo: pedido pago -> criarCobranca() na CF -> extrairNspk() do QR -> fila + aviso ao operador
//        -> operador paga o QR no app AuraWallet -> pollEntregas() confirma pela API da CF -> markDelivered.
//
// Produtos Snowfall no catálogo: tipo='snowfall', code = offer_id da CF (ex.: 'sf27_gold').
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CF_BASE = process.env.CF_BASE || 'https://counterflame.com';
const CHROME = process.env.CHROME || `${process.env.HOME}/.cache/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell`;
const TG_TOKEN = process.env.TG_BOT_TOKEN;
const TG_CHAT = process.env.SNOWFALL_CHAT || '-1004492691674';
const TG_THREAD = Number(process.env.SNOWFALL_THREAD || 7); // 7=pedidos; crie um tópico dedicado e ponha o id aqui
const DIR = path.dirname(fileURLToPath(import.meta.url));
const FILA = process.env.SNOWFALL_FILA || path.join(DIR, '..', 'data', 'snowfall-fila.json');

// ---------- CF (endpoints públicos validados) ----------
async function cfGet(p) {
  const r = await fetch(`${CF_BASE}${p}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`CF ${p} -> ${r.status}`);
  return r.json();
}
export async function consentVersion() { return (await cfGet('/api/payments/prices')).data?.consent?.version || null; }

// a conta já tem este offer de Snowfall? (confirmação de entrega)
// ownable=true só para itens possuíveis (ex.: Gold, owned:true/false). Flakes são MOEDA: owned vem undefined
// (não boolean) e nunca confirma por aqui — a confirmação deles é o pagamento da fatura (ver faturaPaga).
export async function snowfallOwned(gameId, offerId) {
  const d = await cfGet(`/api/payments/snowfall/${gameId}?_=${Date.now()}`);
  const o = (d.data?.offers || []).find((x) => x.id === offerId);
  return { found: !!o, owned: !!(o && o.owned), ownable: typeof o?.owned === 'boolean' };
}

// a fatura AuraPay foi paga? (confirmação por pagamento — usada p/ moeda como flakes, que não tem owned)
// GET /pay-form/invoice/{id}.data.state: 'paid' (pago) vs 'select_method' (aguardando).
export async function faturaPaga(paymentUrl) {
  const inv = (String(paymentUrl || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) || [null])[0];
  if (!inv) return false;
  try {
    const r = await fetch(`https://api.aurapay.tech/api/v2/pay-form/invoice/${inv}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    return (await r.json())?.data?.state === 'paid';
  } catch { return false; }
}

// cria a cobrança na CF (checkout AuraPay) para um offer de Snowfall
export async function criarCobranca({ gameId, offerId }) {
  const v = await consentVersion();
  const r = await fetch(`${CF_BASE}/api/payments/create`, {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ uid: String(gameId), payment_type: 'snowfall', item: 1, offer_id: offerId, consent: { v } }),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json();
  if (!j.success) throw new Error(`CF create falhou: ${j.message || r.status}`);
  return { paymentUrl: j.data.paymentUrl, amount: j.data.amount, label: j.data.label };
}

// ---------- extrai o link NSPK (qr.nspk.ru/...) do checkout AuraPay via Chrome headless ----------
export async function extrairNspk(paymentUrl) {
  const url = paymentUrl.replace(/\/+$/, '') + '/sbp';
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'sbp-'));
  const chrome = spawn(CHROME, ['--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--remote-debugging-port=0', `--user-data-dir=${prof}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    const wsUrl = await new Promise((ok, bad) => { let b = ''; chrome.stderr.on('data', (d) => { b += d; const m = b.match(/DevTools listening on (ws:\S+)/); if (m) ok(m[1]); }); setTimeout(() => bad(new Error('chrome não subiu')), 15000); });
    const port = new URL(wsUrl).port;
    const pg = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
    const ws = new WebSocket(pg.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r, { once: true }));
    let seq = 0; const pend = new Map();
    ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
    const cdp = (m, p = {}) => new Promise((ok, bad) => { const id = ++seq; pend.set(id, (r) => (r.error ? bad(new Error(m + ': ' + r.error.message)) : ok(r.result))); ws.send(JSON.stringify({ id, method: m, params: p })); });
    const js = async (e) => (await cdp('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result.value;
    await cdp('Page.enable'); await cdp('Runtime.enable');
    await cdp('Page.navigate', { url });
    // espera o SPA montar o QR
    let ids = [];
    for (let i = 0; i < 6 && !ids.length; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      ids = await js(`[...new Set([...document.querySelectorAll('a[href]')].map(a=>(a.href||'').match(/qr\\.nspk\\.ru\\/([A-Z0-9]+)/i)).filter(Boolean).map(m=>m[1]))]`);
    }
    ws.close();
    if (!ids.length) throw new Error('NSPK não encontrado na página /sbp');
    return `https://qr.nspk.ru/${ids[0]}`;
  } finally { chrome.kill(); fs.rmSync(prof, { recursive: true, force: true }); }
}

// ---------- fila persistida ----------
const carregar = () => { try { return JSON.parse(fs.readFileSync(FILA, 'utf8')); } catch { return []; } };
const salvar = (f) => { fs.mkdirSync(path.dirname(FILA), { recursive: true }); fs.writeFileSync(FILA, JSON.stringify(f, null, 2)); };

// ---------- aviso ao operador ----------
async function avisar(text, extra = {}) {
  if (!TG_TOKEN) return;
  await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TG_CHAT, message_thread_id: TG_THREAD, disable_web_page_preview: true, text, ...extra }),
  }).catch(() => {});
}

// ---------- entrada: pedido pago de Snowfall -> cria cobrança e coloca na fila ----------
// order precisa ter: id, game_id, nickname?, prod_code (=offer_id), prod_nome?
export async function iniciarEntrega(order) {
  const offerId = order.prod_code;
  const { owned } = await snowfallOwned(order.game_id, offerId).catch(() => ({ owned: false }));
  if (owned) throw new Error(`conta ${order.game_id} já possui ${offerId} (não cobrar)`);
  const cob = await criarCobranca({ game_id: order.game_id, gameId: order.game_id, offerId });
  let nspk = null;
  for (let i = 0; i < 3 && !nspk; i++) { try { nspk = await extrairNspk(cob.paymentUrl); } catch { nspk = null; } } // extração headless é flaky: tenta 3×
  const fila = carregar();
  const rec = { order_id: order.id, game_id: order.game_id, offerId, nome: order.prod_nome || offerId,
    paymentUrl: cob.paymentUrl, nspk, rub: cob.amount, criado: Date.now(), status: 'aguardando_pagamento' };
  fila.push(rec); salvar(fila);
  if (nspk) {
    await avisar(
      `🧊 SNOWFALL p/ pagar (Porta C)\nPedido #${order.id} · conta ${order.game_id}\n${rec.nome} · ${cob.amount} ₽\n`
      + `Copie o QR SBP abaixo, pague no app AuraWallet. A entrega confirma sozinha e eu te aviso.`);
    // bloco de código = botão "copiar" no Telegram
    await avisar('```\n' + nspk.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '\n```', { parse_mode: 'MarkdownV2' });
  } else {
    // NÃO manda o payform como se fosse link SBP: o AuraWallet (Link SBP) só paga qr.nspk.ru
    await avisar(
      `⚠️ SNOWFALL #${order.id} · conta ${order.game_id} · ${rec.nome} · ${cob.amount} ₽\n`
      + `Não consegui gerar o QR SBP (qr.nspk.ru) após 3 tentativas. Reprocesse no painel (botão Porta C) pra gerar o QR de novo, ou pague pelo checkout no navegador: ${cob.paymentUrl}`);
  }
  return rec;
}

// ---------- poller: confirma entrega pela API da CF e marca entregue ----------
// markDelivered: (order_id, via, notas?) => ... (a mesma função do server)
export async function pollEntregas(markDelivered) {
  const fila = carregar();
  if (!fila.length) return { checadas: 0, entregues: 0 };
  let entregues = 0; const restante = [];
  for (const rec of fila) {
    if (rec.status === 'entregue') continue;
    let owned = false;
    try {
      const st = await snowfallOwned(rec.game_id, rec.offerId);
      if (st.owned) owned = true;                                  // item possuível creditado (ex.: Gold)
      else if (!st.ownable) owned = await faturaPaga(rec.paymentUrl); // moeda (flakes): confirma pelo pagamento da fatura
    } catch { /* mantém na fila */ }
    if (owned) {
      try { markDelivered?.(rec.order_id, 'porta_c', [`Snowfall entregue (Porta C/AuraPay): ${rec.nome} em ${rec.game_id}`]); } catch { /* ignore */ }
      entregues++;
      await avisar(`✅ SNOWFALL entregue\nPedido #${rec.order_id} · conta ${rec.game_id} · ${rec.nome}`);
    } else {
      const idadeMin = (Date.now() - rec.criado) / 60000;
      if (idadeMin > 70 && rec.status !== 'expirado') { rec.status = 'expirado'; await avisar(`⌛ SNOWFALL sem pagamento >70min\nPedido #${rec.order_id} · conta ${rec.game_id} · ${rec.nome}\nO QR da CF expira em ~60min; gere novo se ainda for pagar.`); }
      restante.push(rec);
    }
  }
  salvar(restante);
  return { checadas: fila.length, entregues };
}

// CLI p/ teste:  node --env-file=.env src/snowfall.js owned <gameId> <offerId> | consent | poll
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'consent') console.log('consent:', await consentVersion());
  else if (cmd === 'owned') console.log(JSON.stringify(await snowfallOwned(a, b)));
  else if (cmd === 'poll') console.log(JSON.stringify(await pollEntregas(null)));
  else console.log('uso: owned <gameId> <offerId> | consent | poll');
}
