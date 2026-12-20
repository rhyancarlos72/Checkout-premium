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
  discounts: z.object({ bump: pct.default(30), thanks: pct.default(20), members: pct.default(0), email: pct.default(35) }).prefault({}),
  /** promoção do e-mail: 1º mês por este preço exato (ex.: R$ 4,97). null = usa o % de desconto do e-mail */
  emailFirstCents: z.number().int().min(100).max(1_000_000).nullable().default(null),
  /** e-mail para os contatos importados (checkout antigo): produto que a pessoa comprou + Clube. Envio gradual. */
  imported: z
    .object({
      enabled: z.boolean().default(false),
      /** 1º dia; depois sobe `rampPerDay` por dia até `maxPerDay` */
      startPerDay: z.number().int().min(1).max(5000).default(300),
      rampPerDay: z.number().int().min(0).max(5000).default(300),
      maxPerDay: z.number().int().min(1).max(20000).default(1500),
      /** selo do produto no e-mail */
      productLabel: z.string().trim().max(40).default('✨ VERSÃO ATUALIZADA'),
      /** "pincel" (conversa + pinceladas + recomendados), "pessoal" (texto simples) ou "visual" (cards grandes) */
      style: z.enum(['pincel', 'pessoal', 'visual']).default('pincel'),
      /** mostra "Separei esses pra você" (3 produtos da loja) no estilo pincel */
      recommend: z.boolean().default(true),
      /** quem assina (ex.: "Rhyan, da Prime Pay"); vazio = "Equipe {loja}" */
      signature: z.string().trim().max(60).default(''),
      /** o que tem dentro do Clube, como exemplos (sem números exatos de materiais) */
      /**
       * Produto que não está na loja → produto parecido para mostrar no e-mail (ex.: quem levou o "Guia PND"
       * recebe o "Guia Pensadores-Pedagogia"). "from" = parte do nome comprado; "to" = endereço do produto na loja.
       */
      productMap: z
        .array(
          z.object({
            from: z.string().trim().min(2).max(120),
            to: z.string().trim().min(2).max(80),
            /** "Separei esses pra você" deste grupo (endereços na loja); vazio = automático (mesmo nicho / mais vendidos) */
            recs: z.array(z.string().trim().min(2).max(80)).max(3).default([]),
          }),
        )
        .max(30)
        .default([{ from: 'Guia PND', to: 'guia-pensadores-pedagogia', recs: ['mapas-mentais-pedagogia', 'kit-2-500-atividades'] }]),
      clubItems: z
        .array(z.string().trim().min(2).max(120))
        .max(8)
        .default([
          '📚 Mais de 5.500 atividades prontas para imprimir',
          '🔤 Alfabetização e matemática: do A a Z aos sólidos geométricos',
          '📝 Concursos de educação: Guia Pensadores, mapas mentais e teorias pedagógicas',
          '🏷️ Kits escolares, etiquetas e convites editáveis no Canva',
          '🎨 Mais de 12 mil artes para Canva, mockups e sublimação',
          '🇺🇸 Inglês com música e com filmes',
          '🎄 Datas comemorativas e Natal',
        ]),
      startedAt: z.string().nullable().default(null),
      paused_reason: z.string().nullable().default(null),
      /**
       * Sequência para quem recebeu o 1º e-mail e não comprou: 2º (condição melhor) e 3º (última chance),
       * com o Clube num desconto maior (só pelo link do e-mail).
       */
      followup: z
        .object({
          enabled: z.boolean().default(false),
          days2: z.number().int().min(1).max(60).default(3),
          days3: z.number().int().min(2).max(90).default(7),
          clubPercent: z.number().int().min(1).max(90).default(50),
          subject2: z.string().trim().min(2).max(140).default('{nome}, consegui uma condição ainda melhor'),
          text2: z.string().trim().min(2).max(2000).default('Oi, {nome}! Tudo bem?\n\nTe mandei uma mensagem uns dias atrás sobre o {oferta}. Como você já é cliente, consegui uma condição ainda melhor no 1º mês, por pouco tempo:'),
          style2: z.enum(['pessoal', 'misto', 'pincel']).default('misto'),
          subject3: z.string().trim().min(2).max(140).default('{nome}, último dia dessa condição'),
          text3: z.string().trim().min(2).max(2000).default('Oi, {nome}!\n\nPassando só pra avisar: essa condição especial do {oferta} termina hoje. Depois volta ao preço normal.'),
          style3: z.enum(['pessoal', 'misto', 'pincel']).default('pincel'),
        })
        .prefault({}),
    })
    .prefault({}),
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
  // o envio para a lista de e-mail é salvo na Páginas upsell → Lista de e-mail (saveImportedConfig): sem ele aqui, fica o que já está
  const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const parsed = clubOfferSchema.parse({ ...raw, imported: raw.imported ?? cur.imported });
  // começo do envio e motivo da pausa ficam com o servidor (religar limpa a pausa)
  parsed.imported.startedAt = cur.imported.startedAt;
  parsed.imported.paused_reason = parsed.imported.enabled ? null : cur.imported.paused_reason;
  const next: ClubOffer = { ...cur, ...parsed };
  await store(next);
  await ensureClubBump(next).catch((e) => logger.warn({ err: e?.message }, 'Order bump do Clube não atualizado'));
  const { clearCheckoutCache } = await import('./orders.js');
  clearCheckoutCache();
  return getClubOffer(); // com o id do order bump recém-criado
}

/** Páginas upsell → Lista de e-mail: salva só a configuração do envio para a lista de e-mail. */
export async function saveImportedConfig(input: unknown) {
  const cur = await getClubOffer();
  const imported = clubOfferSchema.shape.imported.parse(input);
  imported.startedAt = cur.imported.startedAt;
  imported.paused_reason = imported.enabled ? null : cur.imported.paused_reason; // religar limpa a pausa
  await store({ ...cur, imported });
  return (await getClubOffer()).imported;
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
    description: `Receba todos os materiais da nossa biblioteca: atividades, kits escolares, concursos, mapas mentais e muito mais. 1º mês ${brl(first)}, depois ${brl(p.monthly_cents)}/mês. Cancele quando quiser.`,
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
export function channelToken(customerId: string, channel: Channel, days = 7, contact = false, followup = false) {
  const exp = Math.floor(Date.now() / 1000) + days * 86_400;
  // "i": contato importado (checkout antigo), o id é da lista de e-mail (email_contacts); o desconto é o do e-mail
  // "j": o mesmo contato no 2º/3º e-mail da sequência (desconto maior, o da sequência)
  const base = `${customerId}.${followup ? 'j' : contact ? 'i' : channel[0]}.${exp}`;
  return `${base}.${sig(base)}`;
}
export function readChannelToken(t: unknown): { customerId: string; channel: Channel; exp: number; contact?: boolean; followup?: boolean } | null {
  if (typeof t !== 'string' || t.length > 120) return null;
  const m = /^([0-9a-f-]{36})\.([btmeij])\.(\d{9,11})\.([0-9a-f]{20})$/.exec(t);
  if (!m) return null;
  const base = `${m[1]}.${m[2]}.${m[3]}`;
  const good = sig(base);
  if (!crypto.timingSafeEqual(Buffer.from(m[4]), Buffer.from(good))) return null;
  if (Number(m[3]) * 1000 < Date.now()) return null;
  const channel = ({ b: 'bump', t: 'thanks', m: 'members', e: 'email', i: 'email', j: 'email' } as const)[m[2] as 'b' | 't' | 'm' | 'e' | 'i' | 'j'];
  return { customerId: m[1], channel, exp: Number(m[3]), ...(m[2] === 'i' || m[2] === 'j' ? { contact: true } : {}), ...(m[2] === 'j' ? { followup: true } : {}) };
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
  const tok = readChannelToken(q.co);
  // link do e-mail dos importados vale com o envio ligado, mesmo com a oferta geral desligada
  const importedLink = Boolean(tok?.contact && (cfg.imported.enabled || cfg.imported.startedAt));
  if ((!cfg.enabled && !importedLink) || pageSlug !== cfg.page_slug) return null;
  let channel: Channel | null = null;
  let until = new Date(Date.now() + 24 * 3600_000).toISOString();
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
  if (!channel || (!cfg.channels[channel] && !importedLink)) return null;
  // 2º/3º e-mail da sequência da lista: o desconto maior da sequência
  const percent = tok?.followup ? cfg.imported.followup.clubPercent : cfg.discounts[channel];
  if (!percent) return null;
  const p = await clubProduct(cfg);
  if (!p) return null;
  // e-mail (1º envio): preço promocional exato, se configurado
  const promo = channel === 'email' && !tok?.followup ? emailFirst(cfg, p.monthly_cents) : null;
  return { first_cents: promo ? promo.firstCents : withDiscount(p.monthly_cents, percent), until, percent: promo ? promo.percent : percent, channel, couponTag: tok?.followup ? 'email2' : channel, monthly_cents: p.monthly_cents as number };
}

/** Cupom do canal (criado sozinho, código aleatório que nunca aparece): desconto fixo no checkout do Clube. */
export async function clubOfferCoupon(checkoutId: string, orgId: string | null, offCents: number, channel: Channel, couponTag: string = channel) {
  if (offCents <= 0) return null;
  const cfg = await getClubOffer();
  const tag = `${couponTag}-${checkoutId.slice(0, 8)}`;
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
  const { marketingRoom } = await import('./email.js');
  if ((await marketingRoom(now)) <= 0) return 0; // limite do servidor de e-mail: o de acesso tem prioridade
  const p = await clubProduct(cfg);
  if (!p) return 0;
  const { data: page } = await supabase.from('upsell_pages').select('slug, active').eq('slug', cfg.page_slug).maybeSingle();
  if (!(page as any)?.active) return 0;
  const owner = await ownerOrgId();
  const to = new Date(now - cfg.emailDelayHours * 3600_000).toISOString();
  const from = new Date(now - (cfg.emailDelayHours + 48) * 3600_000).toISOString();
  let q = supabase
    .from('orders')
    .select('id, customer_id, paid_at, org_id, provider, tracking, customer:customers(name, email), items:order_items(kind, name, product_id)')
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
    if (o.provider === 'stripe') continue; // compra internacional: o Clube é em português e no Pix, não oferece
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
      ...emailFirst(cfg, p.monthly_cents), // 1º mês: promoção do e-mail (ex.: R$ 4,97) ou o % de desconto
      monthlyCents: p.monthly_cents,
      url: await clubOfferUrl(cid, 'email'),
      modules: mods ?? 0,
    }).catch(() => false);
    if (ok) sent++;
  }
  return sent;
}

// ------------------------------------------------------------------ e-mail para os contatos importados (checkout antigo)
type Contact = { id: string; name: string | null; first_name: string | null; email: string | null; last_product: string | null; last_purchase: string | null };
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Chave para comparar o nome comprado com o da loja, ignorando acentos, pontuação, palavras genéricas
 * ("guia", "pack", "de"…) e a versão ("premium", "pro", "básico"…). Ex.: "Pack Sublimação de Canecas Premium"
 * e "Pack Sublimação Canecas (PRO)" viram "sublimacao canecas".
 */
const VARIANT = new Set(['premium', 'pro', 'plano', 'basico', 'completo', 'combo', 'plus', 'vip', 'super', 'desconto']);
const GENERIC = new Set(['guia', 'metodo', 'pack', 'pacote', 'kit', 'de', 'da', 'do', 'das', 'dos', 'o', 'a']);
const nameWords = (s: string) => norm(s).replace(/pegagogia/g, 'pedagogia').match(/[a-z0-9]+/g) ?? [];
export const productKey = (s: string) => nameWords(s).filter((w) => !VARIANT.has(w) && !GENERIC.has(w)).join(' ');
const isVariant = (s: string) => nameWords(s).some((w) => VARIANT.has(w) && w !== 'basico');

/**
 * Produto da loja para quem comprou `name` (com página na loja e entrega), ou null:
 * 1º o mesmo produto (nome parecido; quem levou a versão Premium vê a Premium, se existir);
 * 2º o produto "parecido" configurado (productMap), marcado como similar (o e-mail muda o texto).
 */
async function storeProductByName(name: string | null, map: { from: string; to: string; recs?: string[] }[] = []) {
  if (!name) return null;
  // todos os produtos ativos com entrega; o "mesmo produto" e o parecido automático só olham os da loja,
  // mas a regra do "Produto parecido" pode apontar para qualquer produto (ex.: um que não está na loja)
  const { data } = await supabase.from('products').select('*').eq('active', true);
  const { hasDelivery } = await import('./store.js');
  const all = ((data ?? []) as any[]).filter((x) => !x.club && hasDelivery(x));
  const list = all.filter((x) => x.store_visible && x.store_slug);
  const k = productKey(name);
  const want = isVariant(name);
  let p: any = null;
  let similar = false;
  let recs: string[] = []; // recomendados escolhidos para o grupo (regra do produto parecido)
  const same = list.filter((x) => k && productKey(x.name) === k).sort((a, b) => Number(isVariant(a.name) !== want) - Number(isVariant(b.name) !== want));
  if (same.length) p = same[0];
  else {
    const m = map.find((r) => k.includes(productKey(r.from)) && productKey(r.from));
    p = m ? (all.find((x) => x.id === m.to || x.store_slug === m.to) ?? null) : null;
    if (p && m?.recs?.length) recs = m.recs;
    // sem regra: o produto da loja com mais palavras em comum (ex.: "UNO da Matemática" → atividades de matemática)
    if (!p) p = closestProduct(k, list);
    similar = Boolean(p);
  }
  if (!p) return null;
  const { data: ck } = await supabase.from('checkouts').select('price_cents, slug').eq('product_id', p.id).eq('active', true).order('created_at', { ascending: true }).limit(1);
  if (!ck?.length) return null; // sem checkout ativo não dá para vender
  // o material está dentro do Clube? (nicho escolhido no Clube automático) → o e-mail avisa
  const { getClubAuto } = await import('./clubAuto.js');
  const inClub = Boolean(p.category_id && (await getClubAuto()).category_ids.includes(p.category_id));
  // o e-mail leva direto para o checkout do produto (página com os dados e o Pix), nunca para a loja
  const page = `/c/${(ck[0] as any).slug}`;
  return { ...p, similar, inClub, recs, page, price: ((ck[0] as any)?.price_cents ?? p.price_cents) as number };
}

/** Palavras que não dizem nada do assunto do produto. */
const WEAK = new Set(['com', 'e', 'em', 'para', 'pra', 'no', 'na', 'os', 'as', 'um', 'uma', 'pdf', 'ebook', 'curso', 'material', 'materiais', 'atividades', 'modelos', 'caderno', 'extra']);
/** Produto parecido pelo assunto: mais palavras em comum (pelo menos 1 forte); empate → versão simples, nome menor. */
export function closestProduct<T extends { name: string }>(key: string, list: T[]): T | null {
  const want = key.split(' ').filter((w) => w.length > 2 && !WEAK.has(w) && !/^\d+$/.test(w));
  if (!want.length) return null;
  let best: T | null = null;
  let score = 0;
  for (const x of list) {
    const have = new Set(productKey(x.name).split(' '));
    const n = want.filter((w) => have.has(w) || (w.length > 5 && [...have].some((h) => h.length > 5 && (h.startsWith(w.slice(0, 6)) || w.startsWith(h.slice(0, 6)))))).length;
    if (n > score || (n === score && n > 0 && best && (Number(isVariant(x.name)) - Number(isVariant(best.name)) || x.name.length - best.name.length) < 0)) {
      best = x;
      score = n;
    }
  }
  return score > 0 ? best : null;
}
/** O que tem dentro do Clube (seções com material), para a lista do e-mail. */
async function clubContents(clubId: string) {
  const [{ data: secs }, { data: mods }] = await Promise.all([
    supabase.from('member_sections').select('id, title, sort').eq('product_id', clubId).order('sort', { ascending: true }),
    supabase.from('member_modules').select('section_id').eq('product_id', clubId),
  ]);
  const count = (id: string) => ((mods ?? []) as any[]).filter((m) => m.section_id === id).length;
  const items = ((secs ?? []) as any[]).filter((s) => count(s.id) > 0 && !/^sess[aã]o \d+$/i.test(s.title)).map((s) => `${s.title} (${count(s.id)} ${count(s.id) === 1 ? 'material' : 'materiais'})`);
  return { items: items.slice(0, 7), modules: ((mods ?? []) as any[]).length };
}

/** Monta o e-mail de um contato (produto que comprou + Clube com o desconto do e-mail). */
export async function returningEmailFor(c: Contact, to?: string) {
  const cfg = await getClubOffer();
  const club = await clubProduct(cfg);
  if (!club || !(to ?? c.email)) return null;
  const prod = await storeProductByName(c.last_product, cfg.imported.productMap);
  const contents = await clubContents(club.id);
  const bullets = prod?.short_description
    ? String(prod.short_description).split(/(?<=[.!])\s+|\s*[•;]\s*/).map((t: string) => t.replace(/[.!]$/, '').trim()).filter((t: string) => t.length > 3).slice(0, 3)
    : [];
  const percent = cfg.discounts.email;
  const { storeRecommendations, storePicks } = await import('./store.js');
  const recs =
    cfg.imported.style === 'pincel' && cfg.imported.recommend
      ? prod?.recs?.length
        ? await storePicks(prod.recs).catch(() => []) // escolhidos para o grupo (ex.: Guia PND → Mapas Mentais + Kit de Atividades)
        : await storeRecommendations(prod?.name ?? c.last_product, 3).catch(() => [])
      : [];
  // código assinado (14 dias): o checkout troca por nome, e-mail e WhatsApp do contato — nada pessoal aberto no link
  const ct = channelToken(c.id, 'email', 14, true);
  return {
    style: cfg.imported.style,
    // recomendados vão direto para o checkout do produto (oferta "exclusiva" do e-mail), não para a loja
    recommended: recs.map((r) => ({ name: r.name, image: r.image, priceCents: r.priceCents, url: `${env.PUBLIC_URL}/c/${r.checkoutSlug}?ct=${ct}&utm_source=email&utm_medium=retorno&utm_campaign=recomendados` })),
    signature: cfg.imported.signature || undefined,
    to: (to ?? c.email)!,
    name: c.first_name || c.name || '',
    boughtName: c.last_product || 'um material',
    product: prod
      ? {
          name: prod.name,
          similar: prod.similar, // produto parecido (o comprado não está mais na loja)
          inClub: prod.inClub, // o material também está dentro do Clube
          image: prod.image_url ? String(prod.image_url).split('#')[0] : null,
          url: `${env.PUBLIC_URL}${prod.page}?ct=${ct}&utm_source=email&utm_medium=retorno&utm_campaign=importados`,
          priceCents: prod.price,
          bullets: bullets.length ? bullets : ['Material completo, pronto para usar', 'Acesso imediato no e-mail e no WhatsApp', 'Pagamento único no Pix'],
          label: cfg.imported.productLabel,
        }
      : null,
    club: {
      name: club.name,
      image: club.image_url ? String(club.image_url).split('#')[0] : null,
      url: `${env.PUBLIC_URL}/oferta/${cfg.page_slug}?co=${channelToken(c.id, 'email', 7, true)}&utm_source=email&utm_medium=retorno&utm_campaign=clube`,
      ...emailFirst(cfg, club.monthly_cents), // 1º mês: promoção do e-mail (ex.: R$ 4,97) ou o % de desconto
      monthlyCents: club.monthly_cents,
      items: cfg.imported.clubItems.length ? cfg.imported.clubItems : contents.items,
      modules: 0, // sem número exato de materiais no e-mail
    },
  };
}

/** Quantos podem sair hoje: começa em `startPerDay` e sobe `rampPerDay` por dia até `maxPerDay`. */
export function importedQuota(cfg: ClubOffer, now = Date.now()) {
  const im = cfg.imported;
  if (!im.startedAt) return im.startPerDay;
  const days = Math.max(0, Math.floor((now - new Date(im.startedAt).getTime()) / 86_400_000));
  return Math.min(im.maxPerDay, im.startPerDay + days * im.rampPerDay);
}
const spDayStart = (now: number) => {
  const d = new Date(now - 3 * 3600_000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + 3 * 3600_000;
};
const spHour = (now: number) => new Date(now - 3 * 3600_000).getUTCHours();
/** Janela do envio para a lista de e-mail (horário de Brasília): das 7h às 23h. */
const SEND_FROM = 7;
const SEND_TO = 23;

export async function importedStats(now = Date.now()) {
  const cfg = await getClubOffer();
  const [{ count: total }, { count: today }, { count: withEmail }] = await Promise.all([
    supabase.from('events').select('id', { count: 'exact', head: true }).eq('type', 'imported_email'),
    supabase.from('events').select('id', { count: 'exact', head: true }).eq('type', 'imported_email').gte('created_at', new Date(spDayStart(now)).toISOString()),
    supabase.from('email_contacts').select('id', { count: 'exact', head: true }),
  ]);
  const funnel = await importedFunnel();
  const quota = importedQuota(cfg, now);
  // situação em palavras para o painel (por que está zerado, quando começa…)
  const h = spHour(now);
  const { marketingCooldown } = await import('./email.js');
  const cool = marketingCooldown(now);
  const status = cool && cfg.imported.enabled
    ? `Esperando: o servidor de e-mail (Hostinger) chegou no limite por hora. Volta sozinho às ${new Date(cool).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })}. O e-mail de acesso dos compradores tem prioridade.`
    : !cfg.imported.enabled
    ? 'Desligado: ligue “Enviando” e salve para começar.'
    : !(withEmail ?? 0)
      ? 'Sem e-mails na lista: suba o CSV em Listas.'
      : h < SEND_FROM || h >= SEND_TO
        ? `Ligado. Os envios saem das ${SEND_FROM}h às ${SEND_TO}h (horário de Brasília): ${h >= SEND_TO ? 'amanhã' : 'hoje'} às ${SEND_FROM}h começa a próxima leva.`
        : (today ?? 0) >= quota
          ? `Ligado. A cota de hoje (${quota}) já saiu; amanhã às ${SEND_FROM}h sai a próxima leva.`
          : `Enviando agora: até 40 a cada rodada de alguns minutos, ${quota} hoje no total.`;
  return { sent: total ?? 0, today: today ?? 0, quota, contacts: withEmail ?? 0, remaining: Math.max(0, (withEmail ?? 0) - (total ?? 0)), enabled: cfg.imported.enabled, paused_reason: cfg.imported.paused_reason, status, funnel };
}

/** Pessoas distintas (ref "imp-<contato>") com o evento; o teste ("imp-test-…") fica de fora. */
async function distinctRefs(type: string) {
  const seen = new Set<string>();
  for (let page = 0; page < 100; page++) {
    const { data } = await supabase.from('events').select('session_id').eq('type', type).like('session_id', 'imp-%').order('created_at', { ascending: true }).range(page * 1000, page * 1000 + 999);
    for (const r of (data ?? []) as any[]) if (r.session_id && !r.session_id.startsWith('imp-test')) seen.add(r.session_id);
    if (!data || data.length < 1000) break;
  }
  return seen.size;
}
/**
 * Funil do e-mail dos importados: abriram (aproximado), clicaram (preciso), Pix gerados, vendas pagas e faturamento.
 * As vendas são os pedidos que chegaram com utm_source=email e utm_medium=retorno (os links do e-mail levam essas UTMs).
 */
export async function importedFunnel() {
  const [opened, clicked, { data: ords }] = await Promise.all([
    distinctRefs('email_open'),
    distinctRefs('email_click'),
    supabase.from('orders').select('status, total_cents, tracking').eq('tracking->>utm_source', 'email').eq('tracking->>utm_medium', 'retorno').limit(1000),
  ]);
  const list = ((ords ?? []) as any[]).filter((o) => o.tracking?.utm_source === 'email' && o.tracking?.utm_medium === 'retorno');
  const paid = list.filter((o) => o.status === 'paid');
  return { opened, clicked, orders: list.length, paid: paid.length, revenue_cents: paid.reduce((s, o) => s + (o.total_cents ?? 0), 0) };
}

/**
 * Envio gradual (rodado pelos jobs): das 7h às 23h, em lotes de até 40 por rodada, até a cota do dia.
 * Mais recentes primeiro; 1 e-mail por contato; pula descadastrados e quem já tem o Clube.
 * Pausa sozinho se mais de 30% dos últimos 50 envios falharem.
 */
export async function sendImportedEmails(now = Date.now()) {
  const cfg = await getClubOffer();
  if (!cfg.imported.enabled) return 0;
  const h = spHour(now);
  if (h < SEND_FROM || h >= SEND_TO) return 0;
  if (!cfg.imported.startedAt) await store({ ...cfg, imported: { ...cfg.imported, startedAt: new Date(now).toISOString() } });
  const stats = await importedStats(now);
  const { marketingRoom } = await import('./email.js');
  // limite do servidor de e-mail: o que cabe nesta hora (e nada durante a pausa de 1 h depois de bater no limite)
  const room = Math.min(40, stats.quota - stats.today, await marketingRoom(now));
  if (room <= 0) return 0;
  // anda pela lista (mais recentes primeiro) até achar contatos ainda não enviados
  const todo: Contact[] = [];
  for (let page = 0; page < 40 && todo.length < room * 2; page++) {
    const { data: cand } = await supabase
      .from('email_contacts') // lista de e-mail (Páginas upsell), separada dos contatos do WhatsApp
      .select('id, name, first_name, email, last_product, last_purchase')
      .order('last_purchase', { ascending: false, nullsFirst: false })
      .order('id', { ascending: true })
      .range(page * 1000, page * 1000 + 999);
    const list = ((cand ?? []) as Contact[]).filter((c) => c.email && /@/.test(c.email));
    if (!(cand ?? []).length) break;
    const sentIds = new Set<string>();
    for (let i = 0; i < list.length; i += 200) {
      const { data } = await supabase.from('events').select('session_id').eq('type', 'imported_email').in('session_id', list.slice(i, i + 200).map((c) => `c:${c.id}`));
      for (const e of (data ?? []) as any[]) sentIds.add(String(e.session_id).slice(2));
    }
    todo.push(...list.filter((c) => !sentIds.has(c.id)));
  }
  const { isUnsubscribed, sendReturningEmail, emailConfigured, marketingCooldown } = await import('./email.js');
  const { fixEmailDomain, domainAcceptsMail } = await import('./emailContacts.js');
  let sent = 0;
  for (const c of todo) {
    if (sent >= room) break;
    // marca antes de enviar: nunca duas vezes para o mesmo contato
    await supabase.from('events').insert({ type: 'imported_email', session_id: `c:${c.id}`, data: { product: c.last_product } });
    // domínio digitado errado: corrige (gmail.comn → gmail.com); domínio que não recebe e-mail: pula (evita devolução)
    c.email = fixEmailDomain(c.email!);
    if (!(await domainAcceptsMail(c.email))) {
      await supabase.from('integration_logs').insert({ integration: 'email', event: 'imported_skip', ok: true, message: 'domínio sem e-mail (MX)' }).then(() => {}, () => {});
      continue;
    }
    if (await isUnsubscribed(c.email!)) continue;
    const { data: cust } = await supabase.from('customers').select('id').eq('email', c.email!.toLowerCase()).maybeSingle();
    if ((cust as any)?.id && (await ownsClub((cust as any).id))) continue;
    const mail = await returningEmailFor(c);
    if (!mail) continue;
    const ok = await sendReturningEmail(mail, `imp-${c.id}`).catch(() => false);
    if (!ok && emailConfigured() && !(await isUnsubscribed(c.email!))) {
      const limited = Boolean(marketingCooldown());
      // falhou no envio: volta para a fila. Limite do servidor não é culpa do contato (sempre volta);
      // outras falhas (ex.: conexão caiu) contam, até 3 vezes
      if (!limited) await supabase.from('events').insert({ type: 'imported_email_fail', session_id: `c:${c.id}`, data: {} });
      const { count: fails } = limited ? { count: 0 } : await supabase.from('events').select('id', { count: 'exact', head: true }).eq('type', 'imported_email_fail').eq('session_id', `c:${c.id}`);
      if ((fails ?? 0) < 3) await supabase.from('events').delete().eq('type', 'imported_email').eq('session_id', `c:${c.id}`);
      if (limited) break; // bateu no limite: para a rodada (volta em 1 hora)
    }
    sent++; // conta a tentativa (o erro fica no log e entra na pausa automática)
  }
  // pausa automática: muitos erros seguidos (servidor de e-mail recusando)
  const { data: last } = await supabase.from('integration_logs').select('ok, message').eq('integration', 'email').eq('event', 'imported_email').order('created_at', { ascending: false }).limit(50);
  // limite do servidor e queda de conexão não desligam o envio (ele só espera); outras falhas sim (ex.: senha errada)
  const { isRateLimitError } = await import('./email.js');
  const fails = ((last ?? []) as any[]).filter((l) => !l.ok && !isRateLimitError(String(l.message ?? '')) && !/connection closed|ECONNRESET|ETIMEDOUT|timeout/i.test(String(l.message ?? ''))).length;
  if ((last ?? []).length >= 20 && fails / (last ?? []).length > 0.3) {
    const c2 = await getClubOffer();
    await store({ ...c2, imported: { ...c2.imported, enabled: false, paused_reason: `Pausado sozinho: ${fails} de ${(last ?? []).length} envios falharam. Confira o e-mail em Integrações.` } });
    logger.warn({ fails }, 'E-mail para importados pausado: muitas falhas');
  }
  return sent;
}

/** Teste: monta o e-mail do contato mais recente e manda para o e-mail informado. */
export async function sendImportedTest(to: string) {
  const { data } = await supabase.from('email_contacts').select('id, name, first_name, email, last_product, last_purchase').not('last_product', 'is', null).order('last_purchase', { ascending: false, nullsFirst: false }).limit(1);
  const c = (data?.[0] as Contact) ?? { id: '00000000-0000-4000-8000-000000000000', name: 'Cliente Teste', first_name: 'Cliente', email: to, last_product: null, last_purchase: null };
  const mail = await returningEmailFor(c, to);
  if (!mail) return { ok: false, message: 'Clube não encontrado' };
  const { sendReturningEmail } = await import('./email.js');
  const ok = await sendReturningEmail(mail, `imp-test-${Date.now()}`, 'imported_email_test');
  return { ok, message: ok ? `Teste enviado para ${to} (exemplo: quem comprou ${c.last_product ?? 'um material'})` : 'Não foi possível enviar: confira o e-mail em Integrações' };
}

// ------------------------------------------------------------------ sequência da lista (2º e 3º e-mail)
/** Monta o 2º/3º e-mail de um contato: o Clube com o desconto maior da sequência (link "j", só pelo e-mail). */
async function followupMailFor(c: Contact, step: 2 | 3, to?: string) {
  const cfg = await getClubOffer();
  const f = cfg.imported.followup;
  const club = await clubProduct(cfg);
  if (!club || !(to ?? c.email)) return null;
  const days = step === 2 ? Math.max(1, f.days3 - f.days2) : 2; // o link vale até o próximo e-mail (o último, 2 dias)
  return {
    to: (to ?? c.email)!,
    name: c.first_name || c.name || '',
    boughtName: c.last_product || 'um material',
    step: step === 2 ? ('downsell' as const) : ('last' as const),
    subject: step === 2 ? f.subject2 : f.subject3,
    text: step === 2 ? f.text2 : f.text3,
    style: step === 2 ? f.style2 : f.style3,
    signature: cfg.imported.signature || undefined,
    offer: {
      name: club.name as string,
      image: club.image_url ? String(club.image_url).split('#')[0] : null,
      priceCents: withDiscount(club.monthly_cents, f.clubPercent),
      compareCents: club.monthly_cents as number,
      url: `${env.PUBLIC_URL}/oferta/${cfg.page_slug}?co=${channelToken(c.id, 'email', days, true, true)}&utm_source=email&utm_medium=retorno&utm_campaign=clube${step}`,
    },
  };
}

/**
 * Rodado pelos jobs (das 7h às 23h): quem recebeu o 1º e-mail há `days2` dias e não comprou recebe o 2º;
 * há `days3` dias, o 3º. Até 40 por rodada e o "máximo por dia" do envio. Pula descadastrados, quem comprou
 * depois do 1º e-mail e quem já tem o Clube.
 */
export async function sendImportedFollowups(now = Date.now()) {
  const cfg = await getClubOffer();
  const f = cfg.imported.followup;
  if (!f.enabled) return 0;
  const h = spHour(now);
  if (h < 7 || h >= 23) return 0;
  const dayStart = new Date(spDayStart(now)).toISOString();
  const { count: today } = await supabase.from('events').select('id', { count: 'exact', head: true }).eq('type', 'imported_followup').gte('created_at', dayStart);
  const { isUnsubscribed, sendFunnelEmail, emailConfigured, marketingRoom, marketingCooldown } = await import('./email.js');
  let room = Math.min(40, cfg.imported.maxPerDay - (today ?? 0), await marketingRoom(now));
  if (room <= 0) return 0;
  const { fixEmailDomain, domainAcceptsMail } = await import('./emailContacts.js');
  let sent = 0;
  for (const step of [3, 2] as const) {
    const days = step === 2 ? f.days2 : f.days3;
    const until = new Date(now - days * 86_400_000).toISOString();
    for (let page = 0; page < 20 && room > 0; page++) {
      // quem recebeu o 1º e-mail há pelo menos `days` dias
      const { data: firsts } = await supabase.from('events').select('session_id, created_at').eq('type', 'imported_email').lt('created_at', until).order('created_at', { ascending: true }).range(page * 1000, page * 1000 + 999);
      const rows = ((firsts ?? []) as any[]).filter((e) => /^c:/.test(e.session_id));
      if (!rows.length) break;
      const refs = rows.map((e) => e.session_id as string);
      const done = new Map<string, Map<number, string>>(); // contato → etapa → quando saiu
      for (let i = 0; i < refs.length; i += 200) {
        const { data: fu } = await supabase.from('events').select('session_id, data, created_at').eq('type', 'imported_followup').in('session_id', refs.slice(i, i + 200));
        for (const e of (fu ?? []) as any[]) (done.get(e.session_id) ?? done.set(e.session_id, new Map()).get(e.session_id)!).set(Number(e.data?.step), e.created_at);
      }
      for (const e of rows) {
        if (room <= 0) break;
        const got = done.get(e.session_id) ?? new Map<number, string>();
        if (got.has(step)) continue;
        // o 3º só depois do 2º, com o mesmo intervalo entre eles (days3 − days2)
        if (step === 3 && (!got.has(2) || new Date(got.get(2)!).getTime() > now - (f.days3 - f.days2) * 86_400_000)) continue;
        const id = String(e.session_id).slice(2);
        const { data: ct } = await supabase.from('email_contacts').select('id, name, first_name, email, last_product, last_purchase').eq('id', id).maybeSingle();
        const c = ct as Contact | null;
        const mark = (extra: Record<string, unknown> = {}) => supabase.from('events').insert({ type: 'imported_followup', session_id: e.session_id, data: { step, ...extra } });
        if (!c?.email) {
          await mark({ skipped: 'sem_contato' });
          continue;
        }
        c.email = fixEmailDomain(c.email);
        // comprou depois do 1º e-mail ou já tem o Clube: a sequência para
        const { data: cust } = await supabase.from('customers').select('id').eq('email', c.email).maybeSingle();
        if ((cust as any)?.id) {
          const { data: paid } = await supabase.from('orders').select('id').eq('customer_id', (cust as any).id).eq('status', 'paid').gte('paid_at', e.created_at).limit(1);
          if (paid?.length || (await ownsClub((cust as any).id))) {
            await mark({ skipped: 'comprou' });
            continue;
          }
        }
        if ((await isUnsubscribed(c.email)) || !(await domainAcceptsMail(c.email))) {
          await mark({ skipped: 'descadastrado_ou_invalido' });
          continue;
        }
        const mail = await followupMailFor(c, step);
        if (!mail) return sent;
        await mark();
        const ok = await sendFunnelEmail(mail, null as any, `imp${step}-${c.id}`).catch((err) => (logger.warn({ err: err?.message }, 'Sequência da lista: envio falhou'), false));
        if (!ok && emailConfigured()) {
          // falhou no envio: tira a marca para tentar de novo (limite do servidor sempre volta; outras falhas, até 3 vezes)
          const limited = Boolean(marketingCooldown());
          if (!limited) await supabase.from('events').insert({ type: 'imported_email_fail', session_id: `${e.session_id}#${step}`, data: {} });
          const { count: fails } = limited ? { count: 0 } : await supabase.from('events').select('id', { count: 'exact', head: true }).eq('type', 'imported_email_fail').eq('session_id', `${e.session_id}#${step}`);
          if ((fails ?? 0) < 3) await supabase.from('events').delete().eq('type', 'imported_followup').eq('session_id', e.session_id).eq('data->>step', String(step));
          if (limited) return sent;
        }
        sent++;
        room--;
      }
      if ((firsts ?? []).length < 1000) break;
    }
  }
  return sent;
}

/** Números da sequência: enviados e quem clicou em cada e-mail. */
export async function importedFollowupStats() {
  const out: Record<'2' | '3', { sent: number; clicked: number }> = { '2': { sent: 0, clicked: 0 }, '3': { sent: 0, clicked: 0 } };
  for (const step of ['2', '3'] as const) {
    const { data: ev } = await supabase.from('events').select('data').eq('type', 'imported_followup').limit(100000);
    out[step].sent = ((ev ?? []) as any[]).filter((x) => String(x.data?.step) === step && !x.data?.skipped).length;
    const { data: cl } = await supabase.from('events').select('session_id').eq('type', 'email_click').like('session_id', `imp${step}-%`).limit(100000);
    out[step].clicked = new Set(((cl ?? []) as any[]).map((x) => x.session_id)).size;
  }
  return out;
}

/** Teste do 2º/3º e-mail: contato mais recente como exemplo, só para o e-mail informado. */
export async function sendImportedFollowupTest(to: string, step: 2 | 3) {
  const { data } = await supabase.from('email_contacts').select('id, name, first_name, email, last_product, last_purchase').not('last_product', 'is', null).order('last_purchase', { ascending: false, nullsFirst: false }).limit(1);
  const c = (data?.[0] as Contact) ?? { id: '00000000-0000-4000-8000-000000000000', name: 'Cliente Teste', first_name: 'Cliente', email: to, last_product: null, last_purchase: null };
  const mail = await followupMailFor(c, step, to);
  if (!mail) return { ok: false, message: 'Clube não encontrado' };
  const { sendFunnelEmail } = await import('./email.js');
  const ok = await sendFunnelEmail(mail, null as any, `imp-test-${Date.now()}`);
  return { ok, message: ok ? `Teste do ${step}º e-mail enviado para ${to}` : 'Não foi possível enviar: confira o e-mail em Integrações' };
}

/** Preço do 1º mês no e-mail: o preço promocional (se tiver e for menor) ou o % de desconto do e-mail. */
export function emailFirst(cfg: { emailFirstCents?: number | null; discounts: { email: number } }, monthly: number) {
  const promo = cfg.emailFirstCents && cfg.emailFirstCents < monthly ? cfg.emailFirstCents : null;
  const firstCents = promo ?? withDiscount(monthly, cfg.discounts.email);
  return { firstCents, percent: promo ? Math.round((1 - promo / monthly) * 100) : cfg.discounts.email };
}
