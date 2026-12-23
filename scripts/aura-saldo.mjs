// Monitor de saldo do AuraWallet (Porta C) -> alerta no tópico Telegram `alertas` (thread 8).
// Saldo guardado em data/aura-saldo.json (manual por ora; automatizar quando a API do AuraWallet expuser saldo).
//
// uso:
//   node --env-file=.env scripts/aura-saldo.mjs set <saldo> [piloto|estabelecida]
//   node --env-file=.env scripts/aura-saldo.mjs recarga <valor>
//   node --env-file=.env scripts/aura-saldo.mjs gasto <valor>
//   node --env-file=.env scripts/aura-saldo.mjs check [<saldo>] [piloto|estabelecida]   <- o cron chama "check" puro
//   node --env-file=.env scripts/aura-saldo.mjs status
//   (qualquer comando aceita --test para mandar um alerta de teste)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE = process.env.AURA_STATE || path.join(ROOT, 'data', 'aura-saldo.json');
const chat = '-1004492691674', thread = 8; // alertas (tg-topicos.json)
const FASES = { piloto: { piso: 20, teto: 60 }, estabelecida: { piso: 60, teto: 180 } };

const load = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { saldo: 0, fase: 'piloto', alerted: false }; } };
const save = (s) => { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s, null, 2)); };

const send = async (text) => {
  const tk = process.env.TG_BOT_TOKEN;
  if (!tk) throw new Error('TG_BOT_TOKEN ausente (rode com --env-file=.env)');
  const r = await (await fetch(`https://api.telegram.org/bot${tk}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, message_thread_id: thread, text }),
  })).json();
  if (!r.ok) throw new Error('Telegram: ' + r.description);
};

const args = process.argv.slice(2);
const test = args.includes('--test');
const [cmd, a1, a2] = args.filter((a) => a !== '--test');
const s = load();
if (a2 && FASES[a2]) s.fase = a2;
if (!FASES[s.fase]) s.fase = 'piloto';
const { piso, teto } = FASES[s.fase];

const printStatus = () => console.log(`saldo=${s.saldo} USDT · fase=${s.fase} (piso ${piso}/teto ${teto}) · alertado=${s.alerted}`);

if (test) { await send(`🧪 [TESTE] Monitor de saldo AuraWallet ativo. Fase ${s.fase}: piso ${piso}/teto ${teto} USDT.`); console.log('teste enviado'); process.exit(0); }

switch (cmd) {
  case 'set': {
    s.saldo = Number(a1);
    if (!Number.isFinite(s.saldo)) { console.error('saldo inválido'); process.exit(1); }
    if (s.saldo > piso) s.alerted = false;
    save(s); printStatus(); break;
  }
  case 'recarga': {
    s.saldo += Number(a1);
    if (s.saldo > piso) s.alerted = false;
    save(s); printStatus(); break;
  }
  case 'gasto': { s.saldo -= Number(a1); save(s); printStatus(); break; }
  case 'status': { printStatus(); break; }
  case 'check': {
    if (a1 !== undefined && Number.isFinite(Number(a1))) { s.saldo = Number(a1); if (s.saldo > piso) s.alerted = false; }
    if (s.saldo <= piso && !s.alerted) {
      const dep = Math.max(teto - s.saldo, 0);
      await send(`⚠️ AuraWallet: SALDO BAIXO\nSaldo: ${s.saldo} USDT (piso ${piso}, fase ${s.fase})\nRecarregar até ${teto} USDT → depositar ~${(dep + 4).toFixed(0)} USDT (taxa ~4: 2 rede + 2 AuraWallet; chegam ~${dep.toFixed(0)}).\nResto do USDT fica na Binance.`);
      s.alerted = true;
      console.log(`[${new Date().toISOString()}] ALERTA enviado (saldo ${s.saldo} <= piso ${piso})`);
    } else {
      console.log(`[${new Date().toISOString()}] OK saldo=${s.saldo} piso=${piso} alertado=${s.alerted} (sem envio)`);
    }
    save(s); break;
  }
  default:
    console.error('uso: set <saldo> [fase] | recarga <v> | gasto <v> | check [<saldo>] [fase] | status   (+ --test)');
    process.exit(1);
}
