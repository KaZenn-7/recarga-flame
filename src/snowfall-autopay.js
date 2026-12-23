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
  const p = await run(['aura-mini/pay.mjs', nspk, ...(pay ? ['--pay'] : [])], 160000);
  const m = p.stdout.match(/RESULT (\{.*\})/);
  if (!m) return { status: 'error', msg: 'pay sem RESULT: ' + (p.stderr || p.stdout || (p.err && p.err.message) || '').slice(0, 160) };
  try { return JSON.parse(m[1]); } catch { return { status: 'error', msg: 'RESULT inválido' }; }
}
