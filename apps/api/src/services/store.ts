import { z } from 'zod';
import { HttpError, productCode, supabase } from '../lib/core.js';
import { ownerOrgId } from '../lib/tenant.js';
import { createOrder } from './orders.js';

/**
 * Loja (/loja): vitrine dos produtos da Prime por nicho, página de cada produto e compra pelo popup
 * (o Pix é gerado na própria loja, pelo checkout do produto). Só aparece o que estiver marcado "mostrar na loja".
 */
export const slugify = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
/** O produto entrega algo? Área de membros, link ou arquivo cadastrado. */
export const hasDelivery = (p: { members_enabled?: boolean; delivery_type?: string; delivery_url?: string | null }) =>
  Boolean(p.members_enabled || ((p.delivery_type === 'link' || p.delivery_type === 'file') && p.delivery_url && String(p.delivery_url).trim()));
export const STORE_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
/** Erro de banco sem o SQL da loja (colunas/tabela novas). */
export const storeMissing = (e: { message?: string } | null) => !!e && /store_|category_id|short_description|long_description|gallery|schema cache|does not exist/i.test(e.message ?? '');
export const SQL_STORE = 'Rode o SQL da loja (20261127000000_store.sql) no Supabase';

const httpsImg = z.string().trim().max(1000).regex(/^https:\/\/\S+$/, 'Use imagens com endereço https://');
export const storeProductSchema = z.object({
  store_visible: z.boolean().optional(),
  store_slug: z.string().trim().toLowerCase().regex(STORE_SLUG, 'Endereço: letras minúsculas, números e hífen').nullable().optional().or(z.literal('').transform(() => null)),
  category_id: z.string().uuid().nullable().optional().or(z.literal('').transform(() => null)),
  short_description: z.string().trim().max(220).nullable().optional().transform((v) => v || null),
  long_description: z.string().trim().max(8000).nullable().optional().transform((v) => v || null),
  gallery: z.array(httpsImg).max(8).optional(),
  /** foto principal do produto (a mesma do checkout) */
  image_url: httpsImg.optional(),
  store_featured: z.boolean().optional(),
  store_sort: z.number().int().min(0).max(100000).optional(),
});
export const categorySchema = z.object({
  name: z.string().trim().min(2, 'Dê um nome ao nicho').max(40),
  emoji: z.string().trim().max(8).nullable().optional().transform((v) => v || null),
  active: z.boolean().default(true),
});

// ------------------------------------------------------------------ catálogo público (cache curto)
type Card = { slug: string; name: string; short: string | null; image: string | null; price_cents: number; category: string | null; featured: boolean; code: string; sort: number };
type Catalog = { categories: { slug: string; name: string; emoji: string | null; count: number }[]; products: Card[]; byId: Map<string, any>; checkoutOf: Map<string, any> };
let cache: { at: number; value: Catalog } | null = null;
export const clearStoreCache = () => (cache = null);

async function catalog(): Promise<Catalog> {
  if (cache && Date.now() - cache.at < 60_000) return cache.value;
  const owner = await ownerOrgId();
  let pq = supabase.from('products').select('*').eq('active', true).eq('store_visible', true);
  if (owner) pq = pq.eq('org_id', owner); // só os produtos da Prime (produtores ficam de fora por enquanto)
  const [{ data: prods, error }, { data: cats }] = await Promise.all([pq, supabase.from('store_categories').select('*').eq('active', true).order('sort', { ascending: true })]);
  if (error) {
    if (storeMissing(error)) return { categories: [], products: [], byId: new Map(), checkoutOf: new Map() };
    throw new HttpError(500, 'Loja indisponível');
  }
  // fora da loja: Clube (mensalidade) e produto sem entrega cadastrada (o cliente pagaria e não receberia nada)
  const list = ((prods ?? []) as any[]).filter((p) => !p.club && p.store_slug && hasDelivery(p));
  const ids = list.length ? list.map((p) => p.id) : ['00000000-0000-0000-0000-000000000000'];
  const { data: cks } = await supabase.from('checkouts').select('id, slug, product_id, price_cents, active, created_at, tracking').in('product_id', ids).eq('active', true).order('created_at', { ascending: true });
  const checkoutOf = new Map<string, any>();
  for (const c of (cks ?? []) as any[]) if (!checkoutOf.has(c.product_id)) checkoutOf.set(c.product_id, c);
  const catById = new Map(((cats ?? []) as any[]).map((c) => [c.id, c]));
  const products: Card[] = list
    .filter((p) => checkoutOf.has(p.id)) // sem checkout ativo não dá para vender
    .map((p) => ({
      slug: p.store_slug,
      name: p.name,
      short: p.short_description ?? (p.description ? String(p.description).slice(0, 180) : null),
      image: p.image_url ?? null,
      // mesmo preço do checkout: o do checkout, ou (em branco) o do produto
      price_cents: checkoutOf.get(p.id).price_cents ?? p.price_cents,
      category: (catById.get(p.category_id) as any)?.slug ?? null,
      featured: Boolean(p.store_featured),
      code: productCode(p.number),
      sort: p.store_sort ?? 0,
    }))
    .sort((a, b) => Number(b.featured) - Number(a.featured) || a.sort - b.sort || a.name.localeCompare(b.name, 'pt-BR'));
  const categories = ((cats ?? []) as any[])
    .map((c) => ({ slug: c.slug, name: c.name, emoji: c.emoji ?? null, count: products.filter((p) => p.category === c.slug).length }))
    .filter((c) => c.count > 0);
  const value = { categories, products, byId: new Map(list.map((p) => [p.store_slug, p])), checkoutOf };
  cache = { at: Date.now(), value };
  return value;
}

/** Página inicial da loja: nichos com produto + todos os produtos (filtro e busca no navegador). */
export async function storeHome() {
  const c = await catalog();
  return { categories: c.categories, products: c.products.map(({ sort: _s, ...p }) => p) };
}

/** Página do produto: fotos, descrição, preço, pixel do checkout e produtos parecidos (mesmo nicho). */
export async function storeProduct(slug: string) {
  if (!STORE_SLUG.test(slug)) throw new HttpError(404, 'Produto não encontrado');
  const c = await catalog();
  const p = c.byId.get(slug);
  const card = c.products.find((x) => x.slug === slug);
  if (!p || !card) throw new HttpError(404, 'Produto não encontrado');
  const ck = c.checkoutOf.get(p.id);
  const gallery = [p.image_url, ...(Array.isArray(p.gallery) ? p.gallery : [])].filter((u: unknown): u is string => typeof u === 'string' && /^https:\/\//.test(u));
  const related = c.products.filter((x) => x.slug !== slug && (!card.category || x.category === card.category)).slice(0, 8);
  const more = related.length < 4 ? c.products.filter((x) => x.slug !== slug && !related.includes(x)).slice(0, 8 - related.length) : [];
  return {
    slug,
    name: p.name,
    code: card.code,
    short: card.short,
    description: p.long_description ?? p.description ?? null,
    images: [...new Set(gallery)],
    price_cents: card.price_cents,
    category: c.categories.find((x) => x.slug === card.category) ?? null,
    checkout_slug: ck.slug,
    pixel_id: ck.tracking?.metaPixelId ?? null,
    related: [...related, ...more].map(({ sort: _s, ...x }) => x),
  };
}

/** Compra pelo popup da loja: gera o pedido + Pix pelo checkout do produto (mesma recuperação, pixel e entrega). */
export async function storeBuy(
  slug: string,
  body: { customer: { name: string; email: string; phone: string }; tracking?: Record<string, unknown> },
  meta: { ip: string | null; userAgent: string | null; geo?: Record<string, string> },
) {
  const p = await storeProduct(slug);
  const tracking = body.tracking && typeof body.tracking === 'object' ? body.tracking : {};
  return createOrder(
    { checkout_slug: p.checkout_slug, customer: { ...body.customer, document: null }, bump_ids: [], coupon_code: null, tracking: { ...tracking, store: slug } as any, payment_method: 'pix', card: null } as any,
    meta,
  );
}

/** Endereço único para o produto (nome → "kit-2500-atividades", "-2" se já existir). */
export async function uniqueStoreSlug(name: string, exceptId?: string) {
  const base = slugify(name) || 'produto';
  for (let i = 1; i < 50; i++) {
    const s = i === 1 ? base : `${base.slice(0, 56)}-${i}`;
    const { data } = await supabase.from('products').select('id').eq('store_slug', s).maybeSingle();
    if (!data || (data as any).id === exceptId) return s;
  }
  return `${base.slice(0, 50)}-${Date.now().toString(36)}`;
}

// ------------------------------------------------------------------ recomendados (e-mail "Separei esses pra você")
const normName = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
/** Nome sem a variação ("Guia PRF- (PRO)" → "guia prf"), para não recomendar duas versões do mesmo produto. */
export const baseName = (s: string) =>
  normName(s)
    .replace(/\s*[-–]?\s*\((completo|pro|premium|plus|vip)\)\s*$/i, '')
    .replace(/[\s\-–]+$/, '');

let salesCache: { at: number; value: Map<string, number> } | null = null;
/** Vendas pagas por produto (últimos pedidos), guardado por 10 min. */
async function salesByProduct() {
  if (salesCache && Date.now() - salesCache.at < 600_000) return salesCache.value;
  const value = new Map<string, number>();
  const { data: ords } = await supabase.from('orders').select('checkout_id').eq('status', 'paid').order('paid_at', { ascending: false }).limit(3000);
  const ckIds = [...new Set(((ords ?? []) as any[]).map((o) => o.checkout_id).filter(Boolean))];
  if (ckIds.length) {
    const { data: cks } = await supabase.from('checkouts').select('id, product_id').in('id', ckIds);
    const prodOf = new Map(((cks ?? []) as any[]).map((c) => [c.id, c.product_id]));
    for (const o of (ords ?? []) as any[]) {
      const pid = prodOf.get(o.checkout_id);
      if (pid) value.set(pid, (value.get(pid) ?? 0) + 1);
    }
  }
  salesCache = { at: Date.now(), value };
  return value;
}

/**
 * Até `n` produtos da loja para recomendar a quem comprou `boughtName`: primeiro os do mesmo nicho, depois os
 * mais vendidos. Fica de fora: o próprio produto (e suas versões Completo/PRO), serviços (sem nicho) e o Clube.
 */
export async function storeRecommendations(boughtName: string | null, n = 3) {
  const c = await catalog();
  const sales = await salesByProduct();
  const bought = boughtName ? baseName(boughtName) : '';
  const boughtCard = c.products.find((x) => baseName(x.name) === bought);
  const rows = c.products
    .filter((x) => x.category && baseName(x.name) !== bought)
    .map((x) => ({ card: x, raw: c.byId.get(x.slug), sameNiche: !!boughtCard?.category && x.category === boughtCard.category, variant: baseName(x.name) !== normName(x.name) }))
    // mesmo nicho primeiro; a versão simples antes da Completo/PRO; depois as mais vendidas
    .sort((a, b) => Number(b.sameNiche) - Number(a.sameNiche) || Number(a.variant) - Number(b.variant) || (sales.get(b.raw?.id) ?? 0) - (sales.get(a.raw?.id) ?? 0) || a.card.price_cents - b.card.price_cents);
  const seen = new Set<string>();
  const out: { name: string; image: string | null; slug: string; checkoutSlug: string; priceCents: number }[] = [];
  for (const r of rows) {
    const base = baseName(r.card.name);
    if (seen.has(base) || !r.card.image) continue; // uma versão por produto (a simples, se houver) e só com foto
    seen.add(base);
    const ck = c.checkoutOf.get(r.raw?.id);
    if (!ck?.slug) continue;
    out.push({ name: r.card.name, image: r.card.image.split('#')[0], slug: r.card.slug, checkoutSlug: ck.slug, priceCents: r.card.price_cents });
    if (out.length >= n) break;
  }
  return out;
}

/** Produtos escolhidos à mão (pelo endereço na loja), na ordem dada; os que saíram da loja ficam de fora. */
export async function storePicks(refs: string[]) {
  const c = await catalog();
  const out: { name: string; image: string | null; slug: string; checkoutSlug: string; priceCents: number }[] = [];
  for (const ref of refs.slice(0, 3)) {
    const card = c.products.find((x) => x.slug === ref);
    const ck = card ? c.checkoutOf.get(c.byId.get(ref)?.id) : null;
    if (card && ck?.slug) {
      out.push({ name: card.name, image: card.image ? card.image.split('#')[0] : null, slug: ref, checkoutSlug: ck.slug as string, priceCents: card.price_cents });
      continue;
    }
    // produto fora da loja (escolhido pelo id): nome, foto e preço do próprio produto + checkout ativo
    if (!/^[0-9a-f-]{36}$/.test(ref)) continue;
    const { data: p } = await supabase.from('products').select('id, name, image_url, price_cents, active').eq('id', ref).maybeSingle();
    const { data: cks } = await supabase.from('checkouts').select('slug, price_cents').eq('product_id', ref).eq('active', true).order('created_at', { ascending: true }).limit(1);
    const k = (cks?.[0] as any) ?? null;
    if (p && (p as any).active && k?.slug) out.push({ name: (p as any).name, image: (p as any).image_url ? String((p as any).image_url).split('#')[0] : null, slug: ref, checkoutSlug: k.slug, priceCents: k.price_cents ?? (p as any).price_cents });
  }
  return out;
}

/** Última alteração de cada produto da loja (slug → data ISO): usado no <lastmod> do sitemap. */
export async function storeLastmods(): Promise<Map<string, string>> {
  const c = await catalog();
  const out = new Map<string, string>();
  for (const p of c.products) {
    const raw = c.byId.get(p.slug);
    const at = raw?.updated_at ?? raw?.created_at;
    if (at) out.set(p.slug, new Date(at).toISOString());
  }
  return out;
}
