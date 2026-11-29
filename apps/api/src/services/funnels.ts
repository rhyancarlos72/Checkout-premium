import { z } from 'zod';
import { HttpError, supabase } from '../lib/core.js';

/**
 * Funil de vendas por produto: checkout (+ order bumps e cupom de saída) → compra → upsell → (recusou) downsell.
 * O upsell continua no cadastro do produto (tabela upsells / página de vendas); aqui fica o DOWNSELL — a oferta menor
 * que aparece logo depois do "Não quero" do upsell — e os números de cada etapa.
 */
export const SQL_FUNNELS = 'Rode no Supabase o SQL do funil (supabase/migrations/20261129200000_funnels.sql).';
const missing = (e: { message?: string } | null) => !!e && /funnels|does not exist|schema cache/i.test(e.message ?? '');

export const downsellSchema = z.object({
  active: z.boolean().default(true),
  offer_product_id: z.string().uuid(),
  price_cents: z.number().int().min(1).max(10_000_000),
  compare_at_cents: z.number().int().min(1).max(10_000_000).nullable().default(null),
  headline: z.string().trim().max(120).default('Espera! Tenho uma condição ainda melhor'),
  title: z.string().trim().max(120).default(''),
  description: z.string().trim().max(600).default(''),
  image_url: z.string().trim().url().max(1000).nullable().or(z.literal('').transform(() => null)).default(null),
  cta_text: z.string().trim().max(60).default('Quero aproveitar'),
});
export type Downsell = z.infer<typeof downsellSchema>;
export const funnelSchema = z.object({ downsell: downsellSchema.nullable().default(null) });

export async function getFunnel(productId: string) {
  const { data, error } = await supabase.from('funnels').select('*').eq('product_id', productId).maybeSingle();
  if (error) return null; // sem o SQL do funil: sem downsell
  return (data as any) ?? null;
}
export async function saveFunnel(productId: string, input: unknown) {
  const v = funnelSchema.parse(input);
  const { data, error } = await supabase
    .from('funnels')
    .upsert({ product_id: productId, steps: { downsell: v.downsell }, updated_at: new Date().toISOString() }, { onConflict: 'product_id' })
    .select('*')
    .single();
  if (error) throw new HttpError(missing(error) ? 409 : 500, missing(error) ? SQL_FUNNELS : error.message);
  return data;
}

/** Downsell ativo do produto principal (com o produto oferecido), ou null. */
export async function downsellFor(mainProductId: string) {
  const f = await getFunnel(mainProductId).catch(() => null);
  const d = downsellSchema.safeParse(f?.steps?.downsell);
  if (!f?.active || !d.success || !d.data.active) return null;
  const { data: p } = await supabase.from('products').select('id, name, description, image_url, active').eq('id', d.data.offer_product_id).maybeSingle();
  if (!(p as any)?.active) return null;
  return { funnelId: f.id as string, ...d.data, product: p as any };
}

// ------------------------------------------------------------------ números do funil
type Step = { key: string; label: string; count: number; rate?: number | null; revenue_cents?: number };
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);

/** Números de cada etapa do funil de um produto (últimos `days` dias). */
export async function funnelStats(productId: string, days = 30) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data: cks } = await supabase.from('checkouts').select('id, slug, name, exit_offer').eq('product_id', productId);
  const ckIds = ((cks ?? []) as any[]).map((c) => c.id);
  const none = ['00000000-0000-0000-0000-000000000000'];
  const count = async (type: string) => {
    const { count: n } = await supabase.from('events').select('id', { count: 'exact', head: true }).eq('type', type).in('checkout_id', ckIds.length ? ckIds : none).gte('created_at', since);
    return n ?? 0;
  };
  const [visits, exitShown, exitAccepted, { data: ords }] = await Promise.all([
    count('page_view'),
    count('exit_offer_shown'),
    count('exit_offer_accepted'),
    supabase
      .from('orders')
      .select('id, status, total_cents, tracking, items:order_items(kind, product_id, price_cents)')
      .in('checkout_id', ckIds.length ? ckIds : none)
      .gte('created_at', since)
      .limit(20000),
  ]);
  const list = (ords ?? []) as any[];
  const main = list.filter((o) => !o.tracking?.upsell_of);
  const paidMain = main.filter((o) => o.status === 'paid');
  const bumpPaid = paidMain.filter((o) => (o.items ?? []).some((i: any) => i.kind === 'bump'));
  const exitPaid = paidMain.filter((o) => o.tracking?.exit_offer === '1');
  const ups = list.filter((o) => o.tracking?.upsell_of && !o.tracking?.downsell);
  const downs = list.filter((o) => o.tracking?.upsell_of && o.tracking?.downsell);
  const sum = (a: any[]) => a.reduce((s, o) => s + (o.total_cents ?? 0), 0);
  const upPaid = ups.filter((o) => o.status === 'paid');
  const downPaid = downs.filter((o) => o.status === 'paid');
  const recovered = paidMain.filter((o) => o.tracking?.recovered || o.tracking?.renewed_from).length;
  const steps: Step[] = [
    { key: 'visits', label: 'Visitas no checkout', count: visits },
    { key: 'pix', label: 'Pix gerados', count: main.length, rate: pct(main.length, visits) },
    { key: 'paid', label: 'Compras aprovadas', count: paidMain.length, rate: pct(paidMain.length, main.length), revenue_cents: sum(paidMain) },
    { key: 'bump', label: 'Levaram order bump', count: bumpPaid.length, rate: pct(bumpPaid.length, paidMain.length) },
    { key: 'exit_shown', label: 'Cupom de saída: apareceu', count: exitShown },
    { key: 'exit_accepted', label: 'Cupom de saída: aplicaram', count: exitAccepted, rate: pct(exitAccepted, exitShown) },
    { key: 'exit_paid', label: 'Cupom de saída: pagaram', count: exitPaid.length, rate: pct(exitPaid.length, exitShown), revenue_cents: sum(exitPaid) },
    { key: 'upsell', label: 'Upsell: aceitaram', count: ups.length, rate: pct(ups.length, paidMain.length) },
    { key: 'upsell_paid', label: 'Upsell: pagaram', count: upPaid.length, rate: pct(upPaid.length, paidMain.length), revenue_cents: sum(upPaid) },
    { key: 'downsell', label: 'Downsell: aceitaram', count: downs.length },
    { key: 'downsell_paid', label: 'Downsell: pagaram', count: downPaid.length, revenue_cents: sum(downPaid) },
    { key: 'recovered', label: 'Recuperados (Pix renovado)', count: recovered },
  ];
  return { days, checkouts: ((cks ?? []) as any[]).map((c) => ({ id: c.id, slug: c.slug, name: c.name, exit_offer: Boolean(c.exit_offer?.enabled) })), steps, total_cents: sum(paidMain) + sum(upPaid) + sum(downPaid) };
}
