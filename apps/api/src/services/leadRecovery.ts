/**
 * Recuperação de quem preencheu o checkout INTERNACIONAL (Stripe) e saiu sem clicar em pagar.
 * No cartão internacional o pedido só nasce no clique em "Pagar": sem isto, quem desiste antes não recebe nada.
 *
 * 1) O checkout manda nome + e-mail assim que o e-mail fica válido (evento "intl_lead", um por visita).
 * 2) A rotina, 1 hora depois, manda UM e-mail no idioma do comprador, com o preço na moeda dele e o link do checkout.
 *    Não manda se a pessoa já fez um pedido depois (pago ou pendente: o pendente tem a recuperação dele),
 *    se pediu para não receber e-mails ou se já recebeu este lembrete nos últimos 7 dias.
 */
import { z } from 'zod';
import { logger, supabase } from '../lib/core.js';
import { runAsOrg } from '../lib/tenant.js';
import { env } from '../config/env.js';
import { isCurrency, toForeign } from './currency.js';
import { loadCheckout, stripeOptionFor } from './orders.js';
import { getSettings } from './settings.js';

/** Espera antes do e-mail (a pessoa pode estar só pegando o cartão). */
export const LEAD_DELAY_MIN = 60;

export const leadSchema = z.object({
  session_id: z.string().min(8).max(64),
  name: z.string().trim().max(80).optional().default(''),
  email: z.string().trim().toLowerCase().max(160).email(),
  lang: z.enum(['pt', 'en', 'es']),
  currency: z.string().trim().toLowerCase().refine(isCurrency),
});

/** Guarda (ou atualiza) o contato desta visita. Só checkouts que vendem para fora; o resto é ignorado em silêncio. */
export async function saveIntlLead(slug: string, body: unknown) {
  const input = leadSchema.parse(body);
  if (input.currency === 'brl') return false;
  const checkout: any = await loadCheckout(slug).catch(() => null);
  if (!checkout || !(await stripeOptionFor(checkout.org_id, checkout.product))) return false;
  const data = { email: input.email, name: input.name, lang: input.lang, currency: input.currency };
  const { data: prev } = await supabase.from('events').select('id').eq('type', 'intl_lead').eq('checkout_id', checkout.id).eq('session_id', input.session_id).limit(1);
  // mesma visita corrigindo o e-mail/nome: atualiza (o relógio de 1 hora conta da primeira vez)
  if (prev?.length) await supabase.from('events').update({ data }).eq('id', (prev[0] as any).id);
  else await supabase.from('events').insert({ checkout_id: checkout.id, type: 'intl_lead', session_id: input.session_id, data });
  return true;
}

/** Rotina (a cada minuto): envia o lembrete de quem saiu há mais de 1 hora (até 24 h atrás). */
export async function sendLeadRecoveries(now = Date.now()) {
  const { data: leads } = await supabase
    .from('events')
    .select('id, checkout_id, session_id, data, created_at, checkout:checkouts(slug, theme)')
    .eq('type', 'intl_lead')
    .lte('created_at', new Date(now - LEAD_DELAY_MIN * 60_000).toISOString())
    .gte('created_at', new Date(now - 24 * 3600_000).toISOString())
    .order('created_at', { ascending: true })
    .limit(50);
  if (!leads?.length) return 0;
  const { data: done } = await supabase.from('events').select('session_id, data').eq('type', 'intl_lead_email').gte('created_at', new Date(now - 7 * 86_400_000).toISOString());
  const doneSessions = new Set(((done ?? []) as any[]).map((e) => e.session_id));
  const doneEmails = new Set(((done ?? []) as any[]).map((e) => e.data?.email));
  const { sendRecoveryEmail, isUnsubscribed } = await import('./email.js');
  const { foreignMoney, checkoutReturnUrl } = await import('./emailText.js');
  let sent = 0;
  for (const l of leads as any[]) {
    const email = String(l.data?.email ?? '');
    if (!email || doneSessions.has(l.session_id) || doneEmails.has(email)) continue;
    doneEmails.add(email); // várias visitas da mesma pessoa: um e-mail só
    // já fez pedido depois (pagou, ou clicou em pagar: o pedido pendente tem a recuperação dele)
    const { data: cust } = await supabase.from('customers').select('id').eq('email', email).limit(5); // e-mails ficam salvos em minúsculas
    const ids = ((cust ?? []) as any[]).map((c) => c.id);
    if (ids.length) {
      const { count } = await supabase.from('orders').select('id', { count: 'exact', head: true }).in('customer_id', ids).gte('created_at', new Date(new Date(l.created_at).getTime() - 30 * 60_000).toISOString());
      if ((count ?? 0) > 0) {
        await supabase.from('events').insert({ checkout_id: l.checkout_id, type: 'intl_lead_email', session_id: l.session_id, data: { email, skipped: 'comprou' } });
        continue;
      }
    }
    if (await isUnsubscribed(email)) continue;
    const slug = l.checkout?.slug;
    const checkout: any = slug ? await loadCheckout(slug).catch(() => null) : null;
    const opt = checkout ? await stripeOptionFor(checkout.org_id, checkout.product) : null;
    if (!checkout || !opt) continue;
    // recuperação desligada no painel (Configurações → Recuperação): não envia
    if (!(await runAsOrg(checkout.org_id ?? null, () => getSettings())).recovery.enabled) continue;
    const lang = l.data.lang === 'es' || l.data.lang === 'pt' ? l.data.lang : 'en';
    let cur = String(l.data.currency ?? 'usd');
    const key = cur === 'usd' ? 'price_usd_cents' : cur === 'eur' ? 'price_eur_cents' : null;
    let cents = toForeign(checkout.price_cents, cur, { rates: opt.rates, margin: opt.margin }, key ? checkout.product?.[key] : null);
    if (cents == null) {
      // moeda saiu do ar (sem cotação): lembra em dólar
      cur = 'usd';
      cents = toForeign(checkout.price_cents, 'usd', { rates: opt.rates, margin: opt.margin }, checkout.product?.price_usd_cents);
    }
    if (cents == null) continue;
    // marca antes de enviar: nunca duas vezes, mesmo com dois servidores
    await supabase.from('events').insert({ checkout_id: l.checkout_id, type: 'intl_lead_email', session_id: l.session_id, data: { email, lang, currency: cur } });
    const ok = await runAsOrg(checkout.org_id ?? null, () => sendRecoveryEmail({
      orderId: null,
      event: 'lead_recovery',
      to: email,
      name: String(l.data.name ?? ''),
      productName: checkout.product.name,
      totalCents: checkout.price_cents,
      card: { lang, price: foreignMoney(cents, cur, lang) },
      url: checkoutReturnUrl(env.PUBLIC_URL, slug, lang, cur).replace('utm_source=recovery', 'utm_source=recovery_lead'),
      accent: l.checkout?.theme?.primaryColor,
      guaranteeDays: l.checkout?.theme?.guaranteeDays ?? 7,
    })).catch((e) => (logger.warn({ err: e?.message }, 'Recuperação do checkout internacional falhou'), false));
    if (ok) sent++;
  }
  return sent;
}
