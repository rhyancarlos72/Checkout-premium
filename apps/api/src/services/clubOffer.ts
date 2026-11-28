import crypto from 'node:crypto';
import { z } from 'zod';
import { env } from '../config/env.js';
import { logger, supabase } from '../lib/core.js';
import { ownerOrgId } from '../lib/tenant.js';

/**
 * Oferta do Clube de Atividades em 4 canais, com desconto só no 1º mês (os seguintes pelo preço do plano):
 *  - order bump no checkout (todos os checkouts da Prime, menos o do próprio Clube; só com o Pix Automático ligado,
 *    senão viraria compra única com acesso para sempre);
 *  - página de obrigado (depois do Pix pago, quando o produto não tem upsell próprio): leva à página de vendas do Clube;
 *  - área de membros (vitrine "Cursos adicionais", em primeiro, com selo);
 *  - e-mail X horas depois da compra (1 por cliente a cada 7 dias, respeitando o descadastro).
 * O desconto da página de vendas só vale pelo link do canal (pedido pago ?o= ou link assinado ?co=).
 */
const KEY = 'club_offer';
const pct = z.number().int().min(0).max(90);
export const clubOfferSchema = z.object({
  enabled: z.boolean().default(false),
  /** produto do Clube (vazio = o primeiro marcado como Clube) */
  product_id: z.string().uuid().nullable().default(null),
  /** página de vendas do Clube (/oferta/slug) usada pela página de obrigado, membros e e-mail */
  page_slug: z.string().trim().max(60).default('clube'),
  channels: z.object({ bump: z.boolean().default(true), thanks: z.boolean().default(true), members: z.boolean().default(true), email: z.boolean().default(true) }).prefault({}),
  discounts: z.object({ bump: pct.default(30), thanks: pct.default(20), members: pct.default(0), email: pct.default(20) }).prefault({}),
  emailDelayHours: z.number().int().min(1).max(168).default(2),
  badge: z.string().trim().max(40).default('🔥 Mais vendido'),
});
export type ClubOffer = z.infer<typeof clubOfferSchema> & { bump_id?: string | null; coupons?: Record<string, string> };
export type Channel = 'bump' | 'thanks' | 'members' | 'email';

let cache: { v: ClubOffer; at: number } | null = null;
export const clearClubOfferCache = () => (cache = null);
export async function getClubOffer(): Promise<ClubOffer> {
  if (cache && Date.now() - cache.at < 30_000) return cache.v;
  const { data } = await supabase.from('settings').select('value').eq('key', KEY).maybeSingle();
  const raw = ((data as any)?.value ?? {}) as any;
  const v: ClubOffer = { ...clubOfferSchema.parse(raw), bump_id: raw.bump_id ?? null, coupons: raw.coupons ?? {} };
  cache = { v, at: Date.now() };
  return v;
}
async function store(v: ClubOffer) {
  await supabase.from('settings').upsert({ key: KEY, value: v, updated_at: new Date().toISOString() });
  cache = { v, at: Date.now() };
}
export async function saveClubOffer(input: unknown) {
  const cur = await getClubOffer();
  const next: ClubOffer = { ...cur, ...clubOfferSchema.parse(input) };
  await store(next);
  await ensureClubBump(next).catch((e) => logger.warn({ err: e?.message }, 'Order bump do Clube não atualizado'));
  const { clearCheckoutCache } = await import('./orders.js');
  clearCheckoutCache();
  return getClubOffer(); // com o id do order bump recém-criado
}

/** Produto do Clube + preço do mês (o do plano à venda, senão o do produto). */
export async function clubProduct(cfg?: ClubOffer) {
  const c = cfg ?? (await getClubOffer());
  let q = supabase.from('products').select('*').eq('active', true);
  q = c.product_id ? q.eq('id', c.product_id) : q.eq('club', true);
  const { data } = await q.order('created_at', { ascending: true }).limit(1);
  const p = (data?.[0] as any) ?? null;
  if (!p) return null;
  const { data: plan } = await supabase.from('club_plans').select('price_cents').eq('product_id', p.id).eq('on_sale', true).maybeSingle();
  const monthly = ((plan as any)?.price_cents ?? p.price_cents) as number;
  return { ...p, monthly_cents: monthly };
}
export const withDiscount = (monthly: number, percent: number) => Math.max(100, Math.round((monthly * (100 - percent)) / 100));

// ------------------------------------------------------------------ order bump (linha real em order_bumps, ligada a todos os checkouts na hora de montar)
async function ensureClubBump(cfg: ClubOffer) {
  const p = await clubProduct(cfg);
  if (!p) return null;
  const owner = await ownerOrgId();
  const first = withDiscount(p.monthly_cents, cfg.discounts.bump);
  const row = {
    product_id: p.id,
    title: cfg.discounts.bump ? `${p.name}: 1º mês com ${cfg.discounts.bump}% OFF` : p.name,
    description: `Acesso a todas as atividades e kits do Clube. 1º mês ${brl(first)}, depois ${brl(p.monthly_cents)}/mês. Cancele quando quiser.`,
    price_cents: first,
    compare_at_cents: cfg.discounts.bump ? p.monthly_cents : null,
    image_url: p.image_url ?? null,
    active: cfg.enabled && cfg.channels.bump,
    recurring: true,
    recurring_price_cents: p.monthly_cents,
    ...(owner ? { org_id: owner } : {}),
  };
  if (cfg.bump_id) {
    const { data } = await supabase.from('order_bumps').update(row).eq('id', cfg.bump_id).select('id').maybeSingle();
    if (data) return cfg.bump_id;
  }
  const { data, error } = await supabase.from('order_bumps').insert(row).select('id').single();
  if (error || !data) throw new Error(error?.message ?? 'order bump não criado');
  await store({ ...cfg, bump_id: (data as any).id });
  return (data as any).id as string;
}
const brl = (c: number) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/**
 * Order bump do Clube para este checkout (ou null): só nos checkouts da Prime, nunca no do próprio Clube e só com o
 * Pix Automático ligado (assinatura de verdade).
 */
export async function clubBumpFor(checkout: { product?: any; org_id?: string | null }, subsOn: boolean) {
  const cfg = await getClubOffer();
  if (!cfg.enabled || !cfg.channels.bump || !subsOn || !cfg.bump_id) return null;
  if (checkout.product?.club) return null;
  const owner = await ownerOrgId();
  if (owner && checkout.org_id && checkout.org_id !== owner) return null;
  const { data } = await supabase.from('order_bumps').select('*, product:products(*)').eq('id', cfg.bump_id).eq('active', true).maybeSingle();
  const b = data as any;
  if (!b?.product?.active) return null;
  return { ...b, badge: cfg.badge, title: b.title || b.product.name, description: b.description ?? b.product.description ?? null, image_url: b.image_url || b.product.image_url || null };
}

// ------------------------------------------------------------------ links com desconto (página de vendas do Clube)
const sig = (s: string) => crypto.createHmac('sha256', env.SUPABASE_SERVICE_ROLE_KEY).update(`club-offer:${s}`).digest('hex').slice(0, 20);
/** Link assinado do canal (e-mail/membros) para um cliente: ninguém consegue inventar o desconto. Vale 7 dias. */
export function channelToken(customerId: string, channel: Channel, days = 7) {
  const exp = Math.floor(Date.now() / 1000) + days * 86_400;
  const base = `${customerId}.${channel[0]}.${exp}`;
  return `${base}.${sig(base)}`;
}
export function readChannelToken(t: unknown): { customerId: string; channel: Channel; exp: number } | null {
  if (typeof t !== 'string' || t.length > 120) return null;
  const m = /^([0-9a-f-]{36})\.([btme])\.(\d{9,11})\.([0-9a-f]{20})$/.exec(t);
  if (!m) return null;
  const base = `${m[1]}.${m[2]}.${m[3]}`;
  const good = sig(base);
  if (!crypto.timingSafeEqual(Buffer.from(m[4]), Buffer.from(good))) return null;
  if (Number(m[3]) * 1000 < Date.now()) return null;
  const channel = ({ b: 'bump', t: 'thanks', m: 'members', e: 'email' } as const)[m[2] as 'b' | 't' | 'm' | 'e'];
  return { customerId: m[1], channel, exp: Number(m[3]) };
}
export async function clubOfferUrl(customerId: string, channel: Channel) {
  const cfg = await getClubOffer();
  return `${env.PUBLIC_URL}/oferta/${cfg.page_slug}?co=${channelToken(customerId, channel)}&utm_source=${channel === 'email' ? 'email' : 'membros'}&utm_campaign=clube`;
}

/**
 * Desconto do 1º mês na página de vendas do Clube, pelo canal de onde a pessoa veio:
 * ?o=TOKEN (pedido pago → página de obrigado) ou ?co=LINK_ASSINADO (e-mail / área de membros).
 */
export async function clubOfferDiscount(pageSlug: string, q: { o?: unknown; co?: unknown }) {
  const cfg = await getClubOffer();
  if (!cfg.enabled || pageSlug !== cfg.page_slug) return null;
  let channel: Channel | null = null;
  let until = new Date(Date.now() + 24 * 3600_000).toISOString();
  const tok = readChannelToken(q.co);
  if (tok) {
    channel = tok.channel;
    until = new Date(tok.exp * 1000).toISOString();
  } else if (typeof q.o === 'string' && /^[a-f0-9]{48}$/.test(q.o) && cfg.channels.thanks) {
    const { data } = await supabase.from('orders').select('status, paid_at').eq('public_token', q.o).maybeSingle();
    if ((data as any)?.status === 'paid') {
      channel = 'thanks';
      until = new Date(new Date((data as any).paid_at ?? Date.now()).getTime() + 48 * 3600_000).toISOString();
    }
  }
  if (!channel || !cfg.channels[channel]) return null;
  const percent = cfg.discounts[channel];
  if (!percent) return null;
  const p = await clubProduct(cfg);
  if (!p) return null;
  return { first_cents: withDiscount(p.monthly_cents, percent), until, percent, channel, monthly_cents: p.monthly_cents as number };
}

/** Cupom do canal (criado sozinho, código aleatório que nunca aparece): desconto fixo no checkout do Clube. */
export async function clubOfferCoupon(checkoutId: string, orgId: string | null, offCents: number, channel: Channel) {
  if (offCents <= 0) return null;
  const cfg = await getClubOffer();
  const tag = `${channel}-${checkoutId.slice(0, 8)}`;
  let code = cfg.coupons?.[tag];
  if (!code) {
    code = `CLUBE-${Array.from(crypto.randomBytes(10), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('')}`;
    await store({ ...cfg, coupons: { ...(cfg.coupons ?? {}), [tag]: code } });
  }
  const { data: cur } = await supabase.from('coupons').select('id, value, checkout_id, active').eq('code', code).maybeSingle();
  if (!cur) {
    const { error } = await supabase.from('coupons').insert({ code, type: 'fixed', value: offCents, min_cents: 0, checkout_id: checkoutId, ...(orgId ? { org_id: orgId } : {}), active: true });
    if (error) {
      logger.warn({ err: error.message }, 'Cupom da oferta do Clube não criado');
      return null;
    }
  } else if ((cur as any).value !== offCents || (cur as any).checkout_id !== checkoutId || !(cur as any).active) {
    await supabase.from('coupons').update({ value: offCents, checkout_id: checkoutId, active: true }).eq('id', (cur as any).id);
  }
  return code;
}

/** Quem já tem o Clube (assinatura ativa ou compra) não recebe a oferta. */
export async function ownsClub(customerId: string) {
  const p = await clubProduct();
  if (!p) return true;
  const { ownedProductIds } = await import('./members.js');
  return (await ownedProductIds(customerId)).has(p.id);
}

/**
 * E-mail da oferta (rodado pelos jobs): compras pagas há `emailDelayHours` (até 2 dias atrás), da Prime, de quem ainda
 * não tem o Clube. 1 e-mail por cliente a cada 7 dias; no máximo 30 por rodada.
 */
export async function sendClubOfferEmails(now = Date.now()) {
  const cfg = await getClubOffer();
  if (!cfg.enabled || !cfg.channels.email) return 0;
  const p = await clubProduct(cfg);
  if (!p) return 0;
  const { data: page } = await supabase.from('upsell_pages').select('slug, active').eq('slug', cfg.page_slug).maybeSingle();
  if (!(page as any)?.active) return 0;
  const owner = await ownerOrgId();
  const to = new Date(now - cfg.emailDelayHours * 3600_000).toISOString();
  const from = new Date(now - (cfg.emailDelayHours + 48) * 3600_000).toISOString();
  let q = supabase
    .from('orders')
    .select('id, customer_id, paid_at, org_id, tracking, customer:customers(name, email), items:order_items(kind, name, product_id)')
    .eq('status', 'paid')
    .gte('paid_at', from)
    .lte('paid_at', to)
    .order('paid_at', { ascending: true })
    .limit(300);
  if (owner) q = q.eq('org_id', owner);
  const { data: orders } = await q;
  const { sendClubOfferEmail } = await import('./email.js');
  const { count: mods } = await supabase.from('member_modules').select('id', { count: 'exact', head: true }).eq('product_id', p.id);
  const done = new Set<string>();
  let sent = 0;
  for (const o of (orders ?? []) as any[]) {
    if (sent >= 30) break;
    const cid = o.customer_id as string | null;
    if (!cid || done.has(cid) || !o.customer?.email) continue;
    done.add(cid);
    const main = (o.items ?? []).find((i: any) => i.kind === 'main');
    if (!main || main.product_id === p.id || o.tracking?.upsell_of) continue;
    // já recebeu nos últimos 7 dias, ou já tem o Clube: pula
    const { count } = await supabase.from('events').select('id', { count: 'exact', head: true }).eq('type', 'club_offer_email').eq('session_id', cid).gte('created_at', new Date(now - 7 * 86_400_000).toISOString());
    if ((count ?? 0) > 0) continue;
    if (await ownsClub(cid)) continue;
    // registra antes de enviar: nunca manda duas vezes, mesmo com dois servidores
    await supabase.from('events').insert({ type: 'club_offer_email', session_id: cid, order_id: o.id, data: { channel: 'email' } });
    const ok = await sendClubOfferEmail({
      to: o.customer.email,
      name: o.customer.name ?? '',
      orderId: o.id,
      boughtName: main.name,
      clubName: p.name,
      clubImage: p.image_url ?? null,
      firstCents: withDiscount(p.monthly_cents, cfg.discounts.email),
      monthlyCents: p.monthly_cents,
      percent: cfg.discounts.email,
      url: await clubOfferUrl(cid, 'email'),
      modules: mods ?? 0,
    }).catch(() => false);
    if (ok) sent++;
  }
  return sent;
}
