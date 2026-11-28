import { Router } from 'express';
import { z } from 'zod';
import { HttpError, must, productCode } from '../lib/core.js';
// filtro por organização: o Super Admin vê os produtos da Prime
import { tenantDb as supabase } from '../lib/tenant.js';
import { categorySchema, clearStoreCache, hasDelivery, slugify, SQL_STORE, storeMissing, storeProductSchema, uniqueStoreSlug } from '../services/store.js';

/** Painel → Loja: nichos e os campos de cada produto na vitrine (/loja). Montado em /api/admin/store (só o Super Admin). */
export const adminStoreRouter = Router();
const uuid = z.string().uuid();
const fail = (e: { message?: string } | null) => {
  if (storeMissing(e)) throw new HttpError(400, SQL_STORE);
  if (e) throw new HttpError(500, e.message ?? 'Erro');
};

// ---------------------------------------------------------------- nichos
adminStoreRouter.get('/categories', async (_req, res) => {
  const { data, error } = await supabase.from('store_categories').select('*').order('sort', { ascending: true });
  if (storeMissing(error)) return res.json({ ready: false, categories: [] });
  fail(error);
  res.json({ ready: true, categories: data ?? [] });
});
adminStoreRouter.post('/categories', async (req, res) => {
  const b = categorySchema.parse(req.body);
  const { data: last } = await supabase.from('store_categories').select('sort').order('sort', { ascending: false }).limit(1);
  let slug = slugify(b.name) || 'nicho';
  const { data: same } = await supabase.from('store_categories').select('id').eq('slug', slug).maybeSingle();
  if (same) slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
  const r = await supabase.from('store_categories').insert({ ...b, slug, sort: (((last?.[0] as any)?.sort ?? -1) as number) + 1 }).select('*').single();
  fail(r.error);
  clearStoreCache();
  res.status(201).json(r.data);
});
adminStoreRouter.put('/categories/:id', async (req, res) => {
  const b = categorySchema.parse(req.body);
  const r = await supabase.from('store_categories').update(b).eq('id', uuid.parse(req.params.id)).select('*').single();
  fail(r.error);
  clearStoreCache();
  res.json(r.data);
});
adminStoreRouter.delete('/categories/:id', async (req, res) => {
  // os produtos do nicho continuam na loja, só ficam sem nicho
  await supabase.from('store_categories').delete().eq('id', uuid.parse(req.params.id));
  clearStoreCache();
  res.status(204).end();
});
adminStoreRouter.post('/categories/reorder', async (req, res) => {
  const ids = z.array(uuid).min(1).max(100).parse(req.body?.ids);
  await Promise.all(ids.map((id, i) => supabase.from('store_categories').update({ sort: i }).eq('id', id)));
  clearStoreCache();
  res.json({ ok: true });
});

// ---------------------------------------------------------------- produtos na loja
adminStoreRouter.get('/products', async (_req, res) => {
  const { data, error } = await supabase.from('products').select('*').order('created_at', { ascending: false });
  fail(error);
  const ids = ((data ?? []) as any[]).map((p) => p.id);
  const { data: cks } = ids.length ? await supabase.from('checkouts').select('product_id, slug, price_cents, active').in('product_id', ids).eq('active', true) : { data: [] };
  const ready = ((data ?? []) as any[]).some((p) => 'store_visible' in p) || !(data ?? []).length;
  res.json({
    ready,
    products: ((data ?? []) as any[]).map((p) => {
      const ck = ((cks ?? []) as any[]).find((c) => c.product_id === p.id);
      return {
        id: p.id,
        name: p.name,
        code: productCode(p.number),
        image_url: p.image_url ?? null,
        description: p.description ?? null,
        active: p.active,
        club: Boolean(p.club),
        price_cents: ck?.price_cents ?? p.price_cents,
        has_checkout: Boolean(ck),
        has_delivery: hasDelivery(p),
        store_visible: Boolean(p.store_visible),
        store_slug: p.store_slug ?? null,
        category_id: p.category_id ?? null,
        short_description: p.short_description ?? null,
        long_description: p.long_description ?? null,
        gallery: Array.isArray(p.gallery) ? p.gallery : [],
        store_featured: Boolean(p.store_featured),
        store_sort: p.store_sort ?? 0,
      };
    }),
  });
});
adminStoreRouter.put('/products/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const b = storeProductSchema.parse(req.body);
  const { data: p } = await supabase.from('products').select('id, name, store_slug').eq('id', id).maybeSingle();
  if (!p) throw new HttpError(404, 'Produto não encontrado');
  const patch: Record<string, unknown> = { ...b };
  // endereço: o escolhido (se livre); apagado ou ainda sem endereço → gerado pelo nome
  if (typeof b.store_slug === 'string') {
    const { data: taken } = await supabase.from('products').select('id').eq('store_slug', b.store_slug).neq('id', id).maybeSingle();
    if (taken) throw new HttpError(400, 'Este endereço já é de outro produto');
  } else if (b.store_slug === null || !(p as any).store_slug) patch.store_slug = await uniqueStoreSlug((p as any).name, id);
  const r = await supabase.from('products').update(patch).eq('id', id).select('id').single();
  fail(r.error);
  clearStoreCache();
  if ('category_id' in b) void import('../services/clubAuto.js').then((m) => m.syncClubAuto()).catch(() => {}); // nicho mudou: atualiza o Clube
  res.json({ ok: true });
});
// todos de uma vez: mostrar/esconder vários produtos (ex.: "mostrar todos")
adminStoreRouter.post('/products/bulk', async (req, res) => {
  const b = z.object({ ids: z.array(uuid).min(1).max(500), store_visible: z.boolean().optional(), category_id: z.string().uuid().nullable().optional() }).parse(req.body);
  for (const id of b.ids) {
    const { data: p } = await supabase.from('products').select('id, name, store_slug').eq('id', id).maybeSingle();
    if (!p) continue;
    const patch: Record<string, unknown> = {};
    if (b.store_visible !== undefined) patch.store_visible = b.store_visible;
    if (b.category_id !== undefined) patch.category_id = b.category_id;
    if (!(p as any).store_slug) patch.store_slug = await uniqueStoreSlug((p as any).name, id);
    const r = await supabase.from('products').update(patch).eq('id', id);
    fail(r.error);
  }
  clearStoreCache();
  res.json({ ok: true });
});
