/**
 * Moeda do comprador estrangeiro (produtos internacionais).
 * O pedido continua em reais (total_cents); aqui calculamos quanto o comprador vê e paga em US$/€.
 * A MESMA conta existe no navegador (apps/web/src/pages/checkout/i18n.ts): mudou aqui, mude lá.
 */
import { env } from '../config/env.js';
import { logger } from '../lib/core.js';
import { patchGateways, stripeConfig } from './gateways.js';

/**
 * Moedas locais: o comprador paga na moeda do país dele (peso mexicano, peso argentino…).
 * Todos os valores ficam em "centavos" (1/100 da moeda), inclusive nas moedas sem centavos (peso chileno, guarani):
 * só na hora de falar com a Stripe é que viram a unidade dela (stripeUnits).
 * step = arredondamento para cima, em centavos, para o preço ficar "redondo" (MX$ 165 em vez de MX$ 163,47).
 * A MESMA tabela existe no navegador (apps/web/src/pages/checkout/i18n.ts): mudou aqui, mude lá.
 */
export const LOCAL_CURRENCIES: Record<string, { step: number; countries: string[] }> = {
  mxn: { step: 100, countries: ['MX'] }, // México: peso inteiro
  ars: { step: 10_000, countries: ['AR'] }, // Argentina: de 100 em 100 pesos
  cop: { step: 10_000, countries: ['CO'] }, // Colômbia: de 100 em 100 pesos
  clp: { step: 1_000, countries: ['CL'] }, // Chile: de 10 em 10 pesos (sem centavos)
  pen: { step: 10, countries: ['PE'] }, // Peru: de 10 em 10 céntimos
  uyu: { step: 100, countries: ['UY'] },
  pyg: { step: 100_000, countries: ['PY'] }, // Paraguai: de 1.000 em 1.000 guaraníes (sem centavos)
  bob: { step: 100, countries: ['BO'] },
  crc: { step: 1_000, countries: ['CR'] }, // Costa Rica: de 10 em 10 colones
  gtq: { step: 100, countries: ['GT'] },
  dop: { step: 100, countries: ['DO'] },
  hnl: { step: 100, countries: ['HN'] },
  nio: { step: 100, countries: ['NI'] },
  gbp: { step: 1, countries: ['GB'] },
  cad: { step: 1, countries: ['CA'] },
  aud: { step: 1, countries: ['AU'] },
};
/** Moedas que a Stripe recebe SEM centavos (o valor vai em unidades inteiras). */
const ZERO_DECIMAL = new Set(['clp', 'pyg']);

export type Cur = string; // 'brl' | 'usd' | 'eur' | uma das LOCAL_CURRENCIES
export const CURRENCIES: Cur[] = ['brl', 'usd', 'eur', ...Object.keys(LOCAL_CURRENCIES)];
export const isCurrency = (c: unknown): c is Cur => typeof c === 'string' && CURRENCIES.includes(c);

/** Moeda do país (pelo código do país, ex.: "MX" → "mxn"); null quando o país usa dólar/euro ou não está na lista. */
export function currencyOfCountry(country: string | null | undefined): Cur | null {
  const c = String(country ?? '').toUpperCase();
  return Object.keys(LOCAL_CURRENCIES).find((k) => LOCAL_CURRENCIES[k].countries.includes(c)) ?? null;
}

/** Centavos → unidade que a Stripe espera (peso chileno/guarani vão sem centavos). */
export const stripeUnits = (cur: string, cents: number) => (ZERO_DECIMAL.has(cur) ? Math.round(cents / 100) : Math.round(cents));
/** Casas decimais para mostrar o preço (moedas arredondadas de peso em peso não mostram centavos). */
export const fractionDigits = (cur: string) => ((LOCAL_CURRENCIES[cur]?.step ?? 1) >= 100 ? 0 : 2);

/** Jeito de escrever o preço: em espanhol, peso mexicano aparece como no México ("$165"); em inglês fica "MX$165". */
export function localeFor(cur: string, lang: string | null | undefined): string | null {
  const c = LOCAL_CURRENCIES[cur]?.countries[0];
  return c && lang === 'es' && !['GB', 'CA', 'AU'].includes(c) ? `es-${c}` : null;
}

/** Cotações (quantos reais vale 1 unidade de cada moeda) + margem % que deixa o preço em moeda estrangeira um pouco maior (taxa de conversão). */
export interface Fx {
  rates: Record<string, number | null | undefined>;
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
  const step = LOCAL_CURRENCIES[cur]?.step ?? 1;
  // arredonda para cima no "degrau" da moeda (dólar/euro: centavo; peso mexicano: peso inteiro…)
  return Math.ceil((brlCents / rate) * (1 + (fx.margin || 0) / 100) / step - 1e-9) * step;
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
  // desconto também no "degrau" da moeda (peso chileno/guarani não têm centavos)
  const step = LOCAL_CURRENCIES[cur]?.step ?? 1;
  const discount = discountBrl > 0 && subtotalBrl > 0 ? Math.max(0, Math.min(subtotal - step, Math.round((subtotal * discountBrl) / subtotalBrl / step) * step)) : 0;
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

/** Busca dólar e euro de hoje no Banco Central e salva em Gateways → Stripe (as moedas locais ficam como estão). */
export async function updateRatesFromBcb() {
  const [usd, eur] = await Promise.all([bcbRate('USD'), bcbRate('EUR')]);
  const at = new Date().toISOString();
  await patchGateways((g) => ({ ...g, stripe: { ...g.stripe, rates: { ...(g.stripe?.rates ?? {}), usd, eur }, ratesAt: at, ratesSource: 'bcb' } }));
  const { clearCheckoutCache } = await import('./orders.js');
  clearCheckoutCache();
  return { usd, eur, at };
}

/**
 * Moedas locais (peso mexicano, argentino…): o Banco Central não publica, então vêm do open.er-api.com
 * (gratuito, sem cadastro, atualizado 1x por dia). Salva quantos reais vale 1 unidade de cada moeda.
 */
export async function updateLocalRates() {
  const r = await fetch(env.FX_API_URL, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`serviço de cotação respondeu ${r.status}`);
  const j = (await r.json()) as any;
  const perBrl = j?.rates ?? {}; // quanto 1 real vale em cada moeda
  const local: Record<string, number> = {};
  for (const c of Object.keys(LOCAL_CURRENCIES)) {
    const v = Number(perBrl[c.toUpperCase()]);
    if (v > 0) local[c] = Number((1 / v).toPrecision(8)); // reais por 1 unidade (precisão boa até para o peso colombiano)
  }
  if (!Object.keys(local).length) throw new Error('serviço de cotação sem as moedas locais');
  const at = new Date().toISOString();
  await patchGateways((g) => ({ ...g, stripe: { ...g.stripe, rates: { ...(g.stripe?.rates ?? {}), ...local }, localRatesAt: at } }));
  const { clearCheckoutCache } = await import('./orders.js');
  clearCheckoutCache();
  return { rates: local, at };
}

/** Rotina diária: com a atualização automática ligada, renova a cotação se a última tiver mais de 12 h. */
let lastTry = 0;
let lastLocalTry = 0;
async function refreshLocalIfStale() {
  const st = stripeConfig();
  if (st.localRatesAt && Date.now() - new Date(st.localRatesAt).getTime() < 12 * 3600_000) return;
  if (Date.now() - lastLocalTry < 3600_000) return;
  lastLocalTry = Date.now();
  try {
    await updateLocalRates();
  } catch (e) {
    // sem cotação nova, as moedas locais seguem com a anterior (sem nenhuma, o checkout mostra US$/€)
    logger.warn({ err: (e as Error)?.message }, 'Cotação das moedas locais indisponível; mantida a anterior');
  }
}
export async function refreshRatesIfStale() {
  const st = stripeConfig();
  if (!st.switchedOn) return;
  await refreshLocalIfStale(); // moedas locais: sempre automáticas
  if (!st.autoRates) return;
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
