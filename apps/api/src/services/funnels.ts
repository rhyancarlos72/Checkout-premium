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
  const cur = await getFunnel(productId).catch(() => null);
  const { data, error } = await supabase
    .from('funnels')
    .upsert({ product_id: productId, steps: { ...(cur?.steps ?? {}), downsell: v.downsell }, updated_at: new Date().toISOString() }, { onConflict: 'product_id' })
    .select('*')
    .single();
  if (error) throw new HttpError(missing(error) ? 409 : 500, missing(error) ? SQL_FUNNELS : error.message);
  return data;
}

// ------------------------------------------------------------------ funil padrão (todos os produtos principais)
/**
 * Vale para todo produto principal que não tem upsell/downsell próprio: depois do Pix pago, a pessoa vai primeiro para
 * a página de vendas do upsell (ex.: Clube por R$ 9,90); no "Não, obrigado", aparece o downsell; depois, o acesso.
 */
const DEFAULT_KEY = 'funnel_default';
/** Modelo de upsell: escolhe o produto e o preço; o sistema monta a página de vendas (/oferta/upsell-padrao). */
export const upsellTemplateSchema = z.object({
  product_id: z.string().uuid(),
  price_cents: z.number().int().min(100).max(10_000_000),
  headline: z.string().trim().min(2).max(200).default('Espera! Antes de acessar, uma oferta só para você'),
  subheadline: z.string().trim().max(400).default(''),
  bullets: z.array(z.string().trim().min(1).max(120)).max(4).default([]),
  cta_text: z.string().trim().min(2).max(60).default('Sim, quero aproveitar'),
  video_url: z.string().trim().url().max(600).nullable().or(z.literal('').transform(() => null)).default(null),
});
export const TEMPLATE_SLUG = 'upsell-padrao';
export const defaultFunnelSchema = z.object({
  enabled: z.boolean().default(false),
  /** "modelo": página montada a partir do produto escolhido; "pagina": uma página que já existe em Páginas upsell */
  mode: z.enum(['modelo', 'pagina']).default('modelo'),
  upsell_template: upsellTemplateSchema.nullable().default(null),
  /** página de vendas (Páginas upsell) que abre depois do pagamento */
  upsell_page_slug: z.string().trim().max(60).nullable().default(null),
  downsell: downsellSchema.nullable().default(null),
});
export type DefaultFunnel = z.infer<typeof defaultFunnelSchema>;
let defCache: { at: number; v: DefaultFunnel } | null = null;
export const resetDefaultFunnelCache = () => (defCache = null);
export async function getDefaultFunnel(): Promise<DefaultFunnel> {
  if (defCache && Date.now() - defCache.at < 30_000) return defCache.v;
  const { data } = await supabase.from('settings').select('value').eq('key', DEFAULT_KEY).maybeSingle();
  const r = defaultFunnelSchema.safeParse((data as any)?.value ?? {});
  const v = r.success ? r.data : defaultFunnelSchema.parse({});
  defCache = { at: Date.now(), v };
  return v;
}
/** Cria/atualiza o checkout e a página de vendas do upsell (produto + preço escolhidos). Devolve o id da página. */
async function ensureUpsellPage(slug: string, t: z.infer<typeof upsellTemplateSchema>, label = 'Upsell'): Promise<string> {
  const TEMPLATE_SLUG = slug;
  const { data: prod } = await supabase.from('products').select('id, name, image_url, org_id').eq('id', t.product_id).maybeSingle();
  if (!prod) throw new HttpError(400, 'Produto do upsell não encontrado');
  // gateway e Pixel: os do checkout mais recente da loja (o Pixel registra a compra do upsell)
  const { data: ref } = await supabase.from('checkouts').select('provider, tracking').eq('active', true).neq('slug', TEMPLATE_SLUG).order('created_at', { ascending: false }).limit(1);
  const r0: any = ref?.[0] ?? {};
  const ck = {
    slug: TEMPLATE_SLUG,
    name: `${label}: ${(prod as any).name}`.slice(0, 120),
    product_id: t.product_id,
    price_cents: t.price_cents,
    provider: r0.provider ?? 'efi',
    active: true,
    ...((prod as any).org_id ? { org_id: (prod as any).org_id } : {}),
    tracking: { metaPixelId: r0.tracking?.metaPixelId ?? '' },
  };
  const { data: cur } = await supabase.from('checkouts').select('id').eq('slug', TEMPLATE_SLUG).maybeSingle();
  const saved = cur
    ? await supabase.from('checkouts').update(ck).eq('id', (cur as any).id).select('id').single()
    : await supabase.from('checkouts').insert({ ...ck, theme: {}, fields: { phone: true, document: false }, pix_expires_minutes: 120 }).select('id').single();
  if (saved.error || !saved.data) throw new HttpError(500, saved.error?.message ?? 'Checkout do upsell não salvo');
  const page = {
    slug: TEMPLATE_SLUG,
    checkout_id: (saved.data as any).id,
    title: `${label}: ${(prod as any).name}`.slice(0, 120),
    headline: t.headline,
    subheadline: t.subheadline || null,
    video_url: t.video_url,
    poster_url: (prod as any).image_url ? String((prod as any).image_url).split('#')[0] : null,
    cta_text: t.cta_text,
    bullets: t.bullets,
    active: true,
    updated_at: new Date().toISOString(),
  };
  const { data: pg } = await supabase.from('upsell_pages').select('id').eq('slug', TEMPLATE_SLUG).maybeSingle();
  const r = pg ? await supabase.from('upsell_pages').update(page).eq('id', (pg as any).id).select('id').single() : await supabase.from('upsell_pages').insert(page).select('id').single();
  if (r.error || !r.data) throw new HttpError(500, /upsell_pages|does not exist|schema cache/i.test(r.error?.message ?? '') ? 'Rode no Supabase o SQL das páginas upsell' : (r.error?.message ?? 'Página não salva'));
  const { clearCheckoutCache } = await import('./orders.js');
  clearCheckoutCache();
  return (r.data as any).id as string;
}

/**
 * Upsell de UM produto principal (Funil de vendas → produto → Upsell): escolhe o produto oferecido e o preço;
 * o sistema monta a página /oferta/up-<código do produto principal> e liga ao produto (depois do Pix pago, vai pra ela).
 */
export async function saveProductUpsell(mainProductId: string, input: unknown) {
  const t = upsellTemplateSchema.parse(input);
  if (t.product_id === mainProductId) throw new HttpError(400, 'Ofereça um produto diferente do principal');
  const { data: main } = await supabase.from('products').select('id, number, org_id').eq('id', mainProductId).maybeSingle();
  if (!main) throw new HttpError(404, 'Produto não encontrado');
  const slug = `up-${(main as any).number ?? String(mainProductId).slice(0, 8)}`;
  const pageId = await ensureUpsellPage(slug, t);
  const row: Record<string, unknown> = { product_id: mainProductId, offer_product_id: t.product_id, price_cents: t.price_cents, headline: t.headline, active: true, page_id: pageId, updated_at: new Date().toISOString(), ...((main as any).org_id ? { org_id: (main as any).org_id } : {}) };
  const { error } = await supabase.from('upsells').upsert(row, { onConflict: 'product_id' });
  if (error) throw new HttpError(/page_id/i.test(error.message) ? 409 : 500, /page_id/i.test(error.message) ? 'Rode no Supabase o SQL do redirecionamento (supabase/migrations/20261121000000_upsell_redirect.sql).' : error.message);
  return { slug };
}
/** Tira o upsell do produto (a página fica pausada). */
export async function removeProductUpsell(mainProductId: string) {
  const { data: up } = await supabase.from('upsells').select('page_id').eq('product_id', mainProductId).maybeSingle();
  await supabase.from('upsells').delete().eq('product_id', mainProductId);
  if ((up as any)?.page_id) await supabase.from('upsell_pages').update({ active: false }).eq('id', (up as any).page_id);
}

export async function saveDefaultFunnel(input: unknown) {
  const v = defaultFunnelSchema.parse(input);
  // modelo: monta a página com o produto/preço escolhidos e usa ela como 1º passo
  if (v.mode === 'modelo' && v.upsell_template) {
    await ensureUpsellPage(TEMPLATE_SLUG, v.upsell_template, 'Upsell padrão');
    v.upsell_page_slug = TEMPLATE_SLUG;
  }
  const { error } = await supabase.from('settings').upsert({ key: DEFAULT_KEY, value: v, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(500, error.message);
  defCache = null;
  return v;
}

/** Downsell ativo do produto principal (o do funil do produto; sem ele, o do funil padrão), ou null. */
export async function downsellFor(mainProductId: string) {
  const f = await getFunnel(mainProductId).catch(() => null);
  let d = downsellSchema.safeParse(f?.steps?.downsell);
  let funnelId = f?.id as string | undefined;
  if (!f?.active || !d.success || !d.data.active) {
    const def = await getDefaultFunnel().catch(() => null);
    d = downsellSchema.safeParse(def?.enabled ? def.downsell : null);
    funnelId = 'padrao';
    if (!d.success || !d.data.active || d.data.offer_product_id === mainProductId) return null;
  }
  const { data: p } = await supabase.from('products').select('id, name, description, image_url, active').eq('id', d.data.offer_product_id).maybeSingle();
  if (!(p as any)?.active) return null;
  return { funnelId: funnelId!, ...d.data, product: p as any };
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

// ------------------------------------------------------------------ sequência de upsells (todos os produtos)
/**
 * Sequência de até 3 ofertas depois da compra, igual para todos os produtos principais:
 * pagou → oferta 1 → (comprou ou recusou) → oferta 2 → (comprou ou recusou) → oferta 3 → acesso.
 * Ligada, substitui o upsell/downsell de cada produto. Desligada, tudo continua como antes.
 * Fica em settings (chave funnel_sequence): não precisa de SQL novo.
 */
const SEQ_KEY = 'funnel_sequence';
export const sequenceSchema = z.object({
  enabled: z.boolean().default(false),
  offers: z.array(downsellSchema).max(3).default([]),
});
export type FunnelSequence = z.infer<typeof sequenceSchema>;
let seqCache: { at: number; v: FunnelSequence } | null = null;
export async function getFunnelSequence(): Promise<FunnelSequence> {
  if (seqCache && Date.now() - seqCache.at < 30_000) return seqCache.v;
  const { data } = await supabase.from('settings').select('value').eq('key', SEQ_KEY).maybeSingle();
  const r = sequenceSchema.safeParse((data as any)?.value ?? {});
  const v = r.success ? r.data : sequenceSchema.parse({});
  seqCache = { at: Date.now(), v };
  return v;
}
export async function saveFunnelSequence(input: unknown) {
  const v = sequenceSchema.parse(input);
  if (v.enabled && !v.offers.some((o) => o.active)) throw new HttpError(400, 'Ative pelo menos 1 oferta antes de ligar a sequência');
  const { error } = await supabase.from('settings').upsert({ key: SEQ_KEY, value: v, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(500, error.message);
  seqCache = null;
  return v;
}

/** Números de cada oferta da sequência (últimos `days` dias): aceitaram, pagaram, recusaram e faturamento. */
export async function sequenceStats(days = 30) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const [{ data: ords }, { data: evs }] = await Promise.all([
    supabase.from('orders').select('status, total_cents, tracking').not('tracking->>seq_step', 'is', null).gte('created_at', since).limit(20000),
    supabase.from('events').select('data').eq('type', 'seq_declined').gte('created_at', since).limit(20000),
  ]);
  return [0, 1, 2].map((i) => {
    const mine = ((ords ?? []) as any[]).filter((o) => String(o.tracking?.seq_step) === String(i));
    const paid = mine.filter((o) => o.status === 'paid');
    return {
      step: i,
      accepted: mine.length,
      paid: paid.length,
      declined: ((evs ?? []) as any[]).filter((e) => Number(e.data?.step) === i).length,
      revenue_cents: paid.reduce((s, o) => s + (o.total_cents ?? 0), 0),
    };
  });
}
export const resetSequenceCache = () => (seqCache = null);

// ------------------------------------------------------------------ Upsell 2 e 3 do produto (card do produto)
/**
 * Upsell 1 = o upsell que o produto já tem (tabela upsells). Upsell 2 e 3 ficam no funil do produto (steps.seq).
 * Com Upsell 2 ou 3 ligado, o produto segue a sequência 1 → 2 → 3 (comprando ou recusando, vem a próxima).
 */
export async function productSeqOffers(productId: string): Promise<(Downsell | null)[]> {
  const f = await getFunnel(productId).catch(() => null);
  const raw = Array.isArray(f?.steps?.seq) ? f.steps.seq : [];
  return [0, 1].map((i) => {
    const r = downsellSchema.safeParse(raw[i]);
    return r.success ? r.data : null;
  });
}
export async function saveProductSeqOffer(productId: string, n: 2 | 3, input: unknown | null) {
  const offer = input === null ? null : downsellSchema.parse(input);
  if (offer && offer.offer_product_id === productId) throw new HttpError(400, 'Ofereça um produto diferente do principal');
  const cur = await getFunnel(productId).catch(() => null);
  const seq = await productSeqOffers(productId);
  seq[n - 2] = offer;
  const { error } = await supabase
    .from('funnels')
    .upsert({ product_id: productId, active: cur?.active ?? true, steps: { ...(cur?.steps ?? {}), seq }, updated_at: new Date().toISOString() }, { onConflict: 'product_id' });
  if (error) throw new HttpError(missing(error) ? 409 : 500, missing(error) ? SQL_FUNNELS : error.message);
  return seq;
}
/** Upsell 2 e 3 de todos os produtos (para os cards da lista de produtos). */
export async function listProductSeqs() {
  const { data } = await supabase.from('funnels').select('product_id, steps');
  return ((data ?? []) as any[]).filter((f) => Array.isArray(f.steps?.seq) && f.steps.seq.some(Boolean)).map((f) => ({ product_id: f.product_id as string, seq: f.steps.seq as (Downsell | null)[] }));
}
