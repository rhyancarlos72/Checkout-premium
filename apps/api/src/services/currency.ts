/**
 * Moeda do comprador estrangeiro (produtos internacionais).
 * O pedido continua em reais (total_cents); aqui calculamos quanto o comprador vê e paga em US$/€.
 * A MESMA conta existe no navegador (apps/web/src/pages/checkout/i18n.ts): mudou aqui, mude lá.
 */
import { env } from '../config/env.js';
import { logger } from '../lib/core.js';
import { patchGateways, stripeConfig } from './gateways.js';

export type Cur = 'brl' | 'usd' | 'eur';
export const CURRENCIES: Cur[] = ['brl', 'usd', 'eur'];

/** Cotações (quantos reais vale 1 US$/€) + margem % que deixa o preço em moeda estrangeira um pouco maior (taxa de conversão). */
export interface Fx {
  rates: { usd?: number | null; eur?: number | null };
  margin: number;
}

/**
 * Preço de um item na moeda escolhida (em centavos daquela moeda).
 * Preço fixo informado no produto/bump vale; senão converte: reais ÷ cotação × (1 + margem).
 * null = moeda indisponível (sem cotação e sem preço fixo).
 */
export function toForeign(brlCents: number, cur: Cur, fx: Fx, fixed?: number | null): number | null {
  if (cur === 'brl') return brlCents;
  if (fixed && fixed > 0) return fixed;
  const rate = Number(fx.rates[cur]);
  if (!(rate > 0)) return null;
  return Math.ceil((brlCents / rate) * (1 + (fx.margin || 0) / 100));
}

/**
 * Totais do pedido na moeda escolhida. O desconto (cupom) é a mesma porcentagem do desconto em reais.
 * Itens: [{ brl, fixed }] na ordem do pedido. null = alguma linha sem preço nessa moeda.
 */
export function foreignTotals(items: Array<{ brl: number; fixed?: number | null }>, discountBrl: number, cur: Cur, fx: Fx) {
  const list = items.map((i) => toForeign(i.brl, cur, fx, i.fixed));
  if (list.some((v) => v === null)) return null;
  const prices = list as number[];
  const subtotal = prices.reduce((s, v) => s + v, 0);
  const subtotalBrl = items.reduce((s, i) => s + i.brl, 0);
  const discount = discountBrl > 0 && subtotalBrl > 0 ? Math.min(subtotal - 1, Math.round((subtotal * discountBrl) / subtotalBrl)) : 0;
  return { items: prices, subtotal, discount, total: subtotal - discount };
}

/** Data no formato que a API do Banco Central pede (MM-DD-AAAA). */
const bcbDate = (d: Date) => `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}-${d.getUTCFullYear()}`;

/** Última cotação PTAX de venda de uma moeda (procura nos últimos 10 dias: fim de semana e feriado não têm cotação). */
async function bcbRate(code: 'USD' | 'EUR'): Promise<number> {
  const end = new Date();
  const start = new Date(end.getTime() - 10 * 86400_000);
  const url =
    `${env.BCB_API_URL}/CotacaoMoedaPeriodo(moeda=@moeda,dataInicial=@dataInicial,dataFinalCotacao=@dataFinalCotacao)` +
    `?@moeda='${code}'&@dataInicial='${bcbDate(start)}'&@dataFinalCotacao='${bcbDate(end)}'&$format=json`;
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`Banco Central respondeu ${r.status}`);
  const list = ((await r.json()) as any)?.value ?? [];
  // o boletim de fechamento é o oficial do dia; se ainda não saiu, vale o último intermediário
  const closing = list.filter((v: any) => /fechamento/i.test(String(v.tipoBoletim ?? '')));
  const last = (closing.length ? closing : list).at(-1);
  const rate = Number(last?.cotacaoVenda);
  if (!(rate > 0)) throw new Error(`Banco Central sem cotação do ${code} nos últimos dias`);
  return Math.round(rate * 10_000) / 10_000;
}

/** Busca dólar e euro de hoje no Banco Central e salva em Gateways → Stripe. */
export async function updateRatesFromBcb() {
  const [usd, eur] = await Promise.all([bcbRate('USD'), bcbRate('EUR')]);
  const at = new Date().toISOString();
  await patchGateways((g) => ({ ...g, stripe: { ...g.stripe, rates: { usd, eur }, ratesAt: at, ratesSource: 'bcb' } }));
  const { clearCheckoutCache } = await import('./orders.js');
  clearCheckoutCache();
  return { usd, eur, at };
}

/** Rotina diária: com a atualização automática ligada, renova a cotação se a última tiver mais de 12 h. */
let lastTry = 0;
export async function refreshRatesIfStale() {
  const st = stripeConfig();
  if (!st.switchedOn || !st.autoRates) return;
  if (st.ratesAt && Date.now() - new Date(st.ratesAt).getTime() < 12 * 3600_000) return;
  if (Date.now() - lastTry < 3600_000) return; // Banco Central fora: tenta de novo só depois de 1 h
  lastTry = Date.now();
  try {
    await updateRatesFromBcb();
  } catch (e) {
    // sem a cotação nova, segue a anterior (o checkout não para)
    logger.warn({ err: (e as Error)?.message }, 'Cotação do Banco Central indisponível; mantida a anterior');
  }
}
