/**
 * Preços para a página de vendas (fora do checkout): a mesma conta do checkout, na moeda do país do visitante.
 * Ex.: México → { currency: 'mxn', prices: { '9366987': 174 } } — a página troca o "US$ 8,69" por "$174 MXN".
 */
import { LOCAL_CURRENCIES, currencyOfCountry, fractionDigits, localeFor, toForeign, type Cur } from './currency.js';
import { loadCheckout, stripeOptionFor } from './orders.js';

// países do euro (igual ao checkout: Espanha, Portugal, França… veem em euro)
const EUROZONE = new Set(['AT', 'BE', 'HR', 'CY', 'EE', 'FI', 'FR', 'DE', 'GR', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PT', 'SK', 'SI', 'ES', 'AD', 'MC', 'SM', 'VA', 'ME', 'XK']);

/** Moeda que o checkout escolhe para o país (mesma regra do checkout; sem moeda própria = dólar). */
export function landingCurrency(country: string | null, def: string, available: string[]): Cur {
  if ((def === 'usd' || def === 'eur') && available.includes(def)) return def; // produto com moeda fixa no painel
  const c = String(country ?? '').toUpperCase();
  const cur = EUROZONE.has(c) ? 'eur' : currencyOfCountry(c);
  return cur && available.includes(cur) ? cur : 'usd';
}

/**
 * Preço de lista (sem a "tarifa de conversión", como a linha do produto no checkout) de cada checkout, em
 * unidades da moeda (ex.: 8.69). Checkout que não vende para fora fica de fora.
 */
export async function landingPrices(slugs: string[], country: string | null) {
  const list: { slug: string; checkout: any; opt: NonNullable<Awaited<ReturnType<typeof stripeOptionFor>>> }[] = [];
  for (const slug of slugs) {
    const checkout: any = await loadCheckout(slug).catch(() => null);
    const opt = checkout ? await stripeOptionFor(checkout.org_id, checkout.product) : null;
    if (opt) list.push({ slug, checkout, opt });
  }
  if (!list.length) return null;
  const { opt } = list[0];
  const available = ['usd', 'eur', ...opt.local].filter((c) => c !== 'eur' || Number(opt.rates.eur) > 0);
  const cur = landingCurrency(country, String(opt.default), available);
  const fx = { rates: opt.rates, margin: 0 };
  const key = cur === 'usd' ? 'price_usd_cents' : cur === 'eur' ? 'price_eur_cents' : null;
  const prices: Record<string, number> = {};
  for (const { slug, checkout } of list) {
    const cents = toForeign(checkout.price_cents, cur, fx, key ? checkout.product?.[key] : null);
    if (cents != null) prices[slug] = cents / 100;
  }
  // quantas unidades da moeda valem 1 dólar: a página converte os valores "de referência" (Antes, bônus)
  const usd = Number(opt.rates.usd);
  const rate = Number(opt.rates[cur]);
  const perUsd = cur === 'usd' ? 1 : usd > 0 && rate > 0 ? Number((usd / rate).toPrecision(6)) : null;
  return {
    country: country ?? null,
    currency: cur,
    decimals: fractionDigits(cur),
    step: (LOCAL_CURRENCIES[cur]?.step ?? 1) / 100, // "degrau" do arredondamento (peso chileno: 10 pesos)
    locale: localeFor(cur, 'es') ?? 'es',
    perUsd,
    prices,
  };
}
