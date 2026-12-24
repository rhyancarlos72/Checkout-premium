import { appLink, isAppLink } from './appAccess.js';
import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { z } from 'zod';
import { HttpError, productCode, supabase } from '../lib/core.js';
import { orgKey, runAsOrg } from '../lib/tenant.js';
import { subscriptionAccess } from './subscriptions.js';

// ------------------------------------------------------------------ sessão do aluno
// Token assinado (HMAC) com o id do cliente e a validade: não precisa de tabela de sessões.
const SESSION_DAYS = 30;
const key = () => crypto.createHmac('sha256', env.SUPABASE_SERVICE_ROLE_KEY).update('members-session-v1').digest();
const sign = (payload: string) => crypto.createHmac('sha256', key()).update(payload).digest('base64url');

export function createMemberSession(customerId: string) {
  const payload = Buffer.from(JSON.stringify({ c: customerId, e: Date.now() + SESSION_DAYS * 86400_000 })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}
export function readMemberSession(token: string | undefined | null): string | null {
  if (!token) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const { c, e } = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return typeof c === 'string' && typeof e === 'number' && e > Date.now() ? c : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ código por e-mail
export const hashCode = (email: string, code: string) => crypto.createHmac('sha256', key()).update(`${email.toLowerCase()}:${code}`).digest('hex');
export const newCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

// ------------------------------------------------------------------ acesso
/**
 * Produtos que o cliente comprou (pedidos pagos; order bumps contam).
 * Assinatura mensal: vale só enquanto estiver em dia (ou nos 3 dias de tolerância).
 */
export async function ownedProductIds(customerId: string) {
  const [{ data }, subs, full] = await Promise.all([
    supabase.from('orders').select('id, items:order_items(*)').eq('customer_id', customerId).eq('status', 'paid'), // '*': inclui "recurring" quando existir
    subscriptionAccess(customerId),
    hasFullAccess(customerId),
  ]);
  const ids = new Set<string>();
  for (const o of (data ?? []) as any[]) for (const i of o.items ?? []) if (i.product_id && !i.recurring) ids.add(i.product_id);
  for (const pid of subs.active) ids.add(pid);
  if (full) {
    // acesso a tudo (dono/equipe): todas as áreas de membros
    const { data: all } = await supabase.from('products').select('id').eq('members_enabled', true);
    for (const p of (all ?? []) as any[]) ids.add(p.id);
  }
  return ids;
}

// ------------------------------------------------------------------ acesso a tudo (dono/equipe)
/** E-mails que entram na área de membros com todos os produtos liberados, sem compra (configurado pelo dono). */
const FULL_KEY = 'members_full_access';
let fullCache: { at: number; emails: string[] } | null = null;
export async function fullAccessEmails() {
  if (fullCache && Date.now() - fullCache.at < 60_000) return fullCache.emails;
  const { data } = await supabase.from('settings').select('value').eq('key', FULL_KEY).maybeSingle();
  const emails = Array.isArray((data as any)?.value?.emails) ? ((data as any).value.emails as string[]).map((e) => String(e).toLowerCase()) : [];
  fullCache = { at: Date.now(), emails };
  return emails;
}
export async function setFullAccessEmails(input: unknown) {
  const emails = [...new Set(z.array(z.string().trim().toLowerCase().email('E-mail inválido')).max(20).parse(input))];
  const { error } = await supabase.from('settings').upsert({ key: FULL_KEY, value: { emails }, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(500, error.message);
  fullCache = null;
  return emails;
}
async function hasFullAccess(customerId: string) {
  const emails = await fullAccessEmails();
  if (!emails.length) return false;
  const { data } = await supabase.from('customers').select('email').eq('id', customerId).maybeSingle();
  return Boolean((data as any)?.email && emails.includes(String((data as any).email).toLowerCase()));
}

/** Link que entra direto na área de membros a partir do pedido (entrega, página do Pix, WhatsApp). */
export const membersLink = (publicToken: string) => `${env.PUBLIC_URL}/membros/entrar?o=${publicToken}`;

/** Abas guardadas no produto (products.members_tabs): só as válidas, na ordem salva. */
export function memberTabs(v: unknown): { id: string; title: string }[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((t) => t && typeof t.id === 'string' && /^[a-z0-9]{4,24}$/.test(t.id) && typeof t.title === 'string' && t.title.trim())
    .map((t) => ({ id: t.id as string, title: (t.title as string).trim().slice(0, 40) }))
    .slice(0, 20);
}

type ModuleRow = { id: string; product_id: string; section_id: string; title: string; subtitle: string | null; cover_url: string | null; sort: number };

/** Card do Clube na vitrine da área de membros (quem ainda não tem o Clube). */
async function clubMemberOffer(customerId: string, owned: Set<string>, skip: Set<string>) {
  const { getClubOffer, clubProduct, clubOfferUrl, withDiscount } = await import('./clubOffer.js');
  const cfg = await getClubOffer();
  if (!cfg.enabled || !cfg.channels.members) return null;
  const p = await clubProduct(cfg);
  if (!p || owned.has(p.id) || skip.has(p.id)) return null;
  const { count } = await supabase.from('member_modules').select('id', { count: 'exact', head: true }).eq('product_id', p.id);
  return {
    id: p.id as string,
    name: p.name as string,
    description: (p.description ?? null) as string | null,
    cover_url: (p.image_url ?? null) as string | null,
    modules: count ?? 0,
    checkout_url: await clubOfferUrl(customerId, 'members'),
    code: productCode(p.number),
    badge: (cfg.badge || null) as string | null,
    price_cents: withDiscount(p.monthly_cents, cfg.discounts.members) as number | null,
  };
}

/** Monta a área do aluno: cursos liberados (seções → módulos) e cursos adicionais bloqueados. */
export async function memberHome(customerId: string) {
  const owned = await ownedProductIds(customerId);
  const [{ data: customer }, { data: products }] = await Promise.all([
    supabase.from('customers').select('name, email').eq('id', customerId).maybeSingle(),
    supabase.from('products').select('*').eq('members_enabled', true), // '*' inclui org_id quando o marketplace está ativo
  ]);
  const all = ((products ?? []) as any[]).filter((p) => owned.has(p.id) || p.active);
  const ids = all.length ? all.map((p) => p.id) : ['00000000-0000-0000-0000-000000000000'];
  const [{ data: sections }, { data: modules }, { data: lessons }, { data: progress }, { data: checkouts }] = await Promise.all([
    // '*' traz a aba da seção (tab_id) quando o SQL das abas já rodou; sem ele, segue sem abas
    supabase.from('member_sections').select('*').in('product_id', ids).order('sort', { ascending: true }),
    supabase.from('member_modules').select('id, product_id, section_id, title, subtitle, cover_url, sort').in('product_id', ids).order('sort', { ascending: true }),
    supabase.from('member_lessons').select('id, module_id, product_id').in('product_id', ids),
    supabase.from('member_progress').select('lesson_id').eq('customer_id', customerId),
    supabase.from('checkouts').select('slug, product_id, active, created_at').in('product_id', ids).eq('active', true).order('created_at', { ascending: true }),
  ]);
  const done = new Set(((progress ?? []) as any[]).map((p) => p.lesson_id));
  const lessonsByModule = new Map<string, string[]>();
  for (const l of (lessons ?? []) as any[]) lessonsByModule.set(l.module_id, [...(lessonsByModule.get(l.module_id) ?? []), l.id]);
  const checkoutOf = new Map<string, string>();
  for (const c of (checkouts ?? []) as any[]) if (!checkoutOf.has(c.product_id)) checkoutOf.set(c.product_id, c.slug);

  const moduleView = (m: ModuleRow) => {
    const ls = lessonsByModule.get(m.id) ?? [];
    return { id: m.id, title: m.title, subtitle: m.subtitle, cover_url: m.cover_url, lessons: ls.length, completed: ls.filter((id) => done.has(id)).length };
  };
  const sort = (a: { sort: number }, b: { sort: number }) => a.sort - b.sort;
  const courses = all
    .filter((p) => owned.has(p.id))
    .map((p) => {
      const secs = ((sections ?? []) as any[]).filter((s) => s.product_id === p.id).sort(sort);
      const mods = ((modules ?? []) as ModuleRow[]).filter((m) => m.product_id === p.id);
      const total = mods.reduce((n, m) => n + (lessonsByModule.get(m.id)?.length ?? 0), 0);
      const completed = mods.reduce((n, m) => n + (lessonsByModule.get(m.id) ?? []).filter((id) => done.has(id)).length, 0);
      return {
        id: p.id,
        name: p.name,
        description: p.description,
        image_url: p.image_url,
        banner_url: p.members_banner_url ?? null,
        progress: { total, completed },
        sections: secs.map((s) => ({ id: s.id, title: s.title, tab_id: (s.tab_id ?? null) as string | null, modules: mods.filter((m) => m.section_id === s.id).sort(sort).map(moduleView) })).filter((s) => s.modules.length),
      };
    })
    .map((c) => {
      // abas do curso (ex.: "Alfabetização"): só as que têm alguma fileira com módulo; seção com aba apagada vai para "sem aba"
      const tabs = memberTabs(all.find((p) => p.id === c.id)?.members_tabs).filter((t) => c.sections.some((s) => s.tab_id === t.id));
      const known = new Set(tabs.map((t) => t.id));
      return { ...c, tabs, sections: c.sections.map((s) => ({ ...s, tab_id: s.tab_id && known.has(s.tab_id) ? s.tab_id : null })) };
    });
  // vitrine escolhida no painel (Área de membros → Produtos adicionais); sem escolha: automática
  // cursos que a pessoa ainda não tem: aparecem bloqueados, com o link do checkout para liberar
  const autoExtras = all
    .filter((p) => !owned.has(p.id) && p.active && checkoutOf.has(p.id))
    .map((p) => {
      const firstModule = ((modules ?? []) as ModuleRow[]).filter((m) => m.product_id === p.id).sort(sort)[0];
      return {
        id: p.id,
        name: p.name,
        description: p.description,
        cover_url: firstModule?.cover_url ?? p.image_url,
        modules: ((modules ?? []) as ModuleRow[]).filter((m) => m.product_id === p.id).length,
        checkout_url: `/checkout?produto_id=${checkoutOf.get(p.id)}`,
        code: productCode(p.number),
        badge: null as string | null,
        price_cents: null as number | null,
        org_id: (p.org_id ?? null) as string | null,
      };
    });
  // vitrine por produtor: o aluno só vê ofertas dos produtores de quem ele comprou (nunca de outros)
  const myOrgs = [...new Set(all.filter((p) => owned.has(p.id)).map((p) => (p.org_id ?? null) as string | null))];
  let offers = { title: 'Cursos adicionais', subtitle: 'Libere mais conteúdos' };
  const extras: Omit<(typeof autoExtras)[number], 'org_id'>[] = [];
  for (const org of myOrgs) {
    const cfg = await runAsOrg(org, () => getMembersConfig());
    if (!extras.length) offers = { title: cfg.offersTitle, subtitle: cfg.offersSubtitle };
    // só o que foi escolhido no painel, para as áreas de membros marcadas (sem modo automático)
    if (cfg.offers.length) extras.push(...(await manualExtras(owned, cfg)));
  }
  // assinatura vencida (depois da tolerância): o curso aparece bloqueado com o botão de renovar pelo Pix
  const { paused } = await subscriptionAccess(customerId);
  const renew = [...paused].flatMap(([pid, url]) => {
    const p = ((products ?? []) as any[]).find((x) => x.id === pid);
    if (!p) return [];
    const mods = ((modules ?? []) as ModuleRow[]).filter((m) => m.product_id === p.id).sort(sort);
    return [{ id: p.id, name: p.name, description: p.description, cover_url: mods[0]?.cover_url ?? p.image_url, modules: mods.length, checkout_url: url, code: productCode(p.number), badge: 'Renovar assinatura' as string | null, price_cents: null as number | null }];
  });
  const renewIds = new Set(renew.map((r) => r.id));
  // oferta do Clube: em primeiro na vitrine, com selo e o link do canal (desconto da área de membros, se houver)
  const club = await clubMemberOffer(customerId, owned, renewIds).catch(() => null);
  const rest = extras.filter((x) => !renewIds.has(x.id) && x.id !== club?.id);
  // ofertas adicionais: order bumps dos checkouts comprados que a pessoa não levou (preço do bump, Pix a 1 clique)
  const shown = new Set([...renewIds, ...(club ? [club.id] : []), ...rest.map((x) => x.id)]);
  const bumpOffers = (await memberBumpOffers(customerId, owned).catch(() => [])).filter((b) => !shown.has(b.id));
  if (!extras.length && bumpOffers.length) offers = { title: 'Ofertas exclusivas para você', subtitle: 'Adicione à sua compra com preço especial de cliente' };
  if (club && !extras.length && !renew.length && !bumpOffers.length) offers = { title: 'Leve também', subtitle: 'Todos os materiais da nossa biblioteca: atividades, concursos, mapas mentais e mais' };
  const purchases = await memberPurchases(owned, customerId).catch(() => []);
  return { customer, courses, purchases, extras: [...renew, ...(club ? [club] : []), ...rest, ...bumpOffers], offers };
}

// ------------------------------------------------------------------ meus produtos (entregues por link/arquivo)
/**
 * Produtos comprados que não têm área de membros (entrega por link ou arquivo): aparecem em "Meus produtos"
 * com o botão "Acessar". Arquivo privado vira link temporário (6 h). Itens sem entrega (ex.: "Atualizações") ficam de fora.
 */
export async function memberPurchases(owned: Set<string>, customerId?: string) {
  const ids = [...owned];
  if (!ids.length) return [];
  const { data } = await supabase.from('products').select('id, name, description, image_url, delivery_type, delivery_url, members_enabled').in('id', ids);
  const list = ((data ?? []) as any[]).filter((p) => !p.members_enabled && p.delivery_url && (p.delivery_type === 'link' || p.delivery_type === 'file'));
  // produto entregue num app: o link leva o código do último pedido pago dele
  const appToken = new Map<string, string>();
  if (customerId && list.some((p) => isAppLink(p.delivery_url))) {
    const { data: os } = await supabase.from('orders').select('public_token, paid_at, items:order_items(product_id)').eq('customer_id', customerId).eq('status', 'paid').order('paid_at', { ascending: true });
    for (const o of (os ?? []) as any[]) for (const i of o.items ?? []) if (i.product_id) appToken.set(i.product_id, o.public_token);
  }
  const out = await Promise.all(
    list.map(async (p) => {
      let url: string | null = p.delivery_url;
      if (isAppLink(url)) url = appToken.has(p.id) ? appLink(p.delivery_url, appToken.get(p.id)!) : null;
      if (p.delivery_type === 'file') {
        const { data: s } = await supabase.storage.from('deliverables').createSignedUrl(p.delivery_url, 6 * 3600).catch(() => ({ data: null }) as any);
        url = s?.signedUrl ?? null;
      }
      return { id: p.id as string, name: p.name as string, description: (p.description ?? null) as string | null, image_url: (p.image_url ?? null) as string | null, url };
    }),
  );
  return out.filter((p) => p.url).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}

// ------------------------------------------------------------------ ofertas adicionais (order bumps não levados)
export interface MemberBumpOffer {
  id: string; // produto oferecido
  name: string;
  description: string | null;
  cover_url: string | null;
  modules: number;
  checkout_url: string;
  code: string | null;
  badge: string | null;
  price_cents: number;
  compare_cents: number | null;
  bump_id: string; // qual order bump define o preço (a compra confere de novo no servidor)
  slug: string; // checkout do produto oferecido (o pedido nasce nele, com o preço do bump)
  /** destaque escolhido no painel: a área mostra um card grande no topo */
  featured?: boolean;
  /** o botão do destaque abre este link (ex.: site do app) em vez de gerar o Pix; o card não mostra preço */
  cta_url?: string | null;
}

/**
 * Para cada checkout em que a pessoa comprou: os order bumps ativos que ela ainda não tem.
 * Fica de fora: assinatura mensal (o Clube tem oferta própria), produto sem entrega (ex.: "Atualizações")
 * e produto sem checkout ativo (o pedido precisa de um checkout do próprio produto). No máximo 8, sem repetir produto.
 */
export async function memberBumpOffers(customerId: string, owned?: Set<string>): Promise<MemberBumpOffer[]> {
  const mine = owned ?? (await ownedProductIds(customerId));
  const { data: orders } = await supabase.from('orders').select('checkout_id').eq('customer_id', customerId).eq('status', 'paid');
  const checkoutIds = [...new Set(((orders ?? []) as any[]).map((o) => o.checkout_id).filter(Boolean))];
  if (!checkoutIds.length) return [];
  const { data: cks } = await supabase
    .from('checkouts')
    .select('id, product_id, checkout_bumps(sort, bump:order_bumps(*, product:products(*)))')
    .in('id', checkoutIds);
  const hl = (await getMembersConfig().catch(() => null))?.highlight;
  // destaque com link (vendido no site do app): o card continua mesmo com o order bump pausado no checkout
  const linked = (b: any) => Boolean(hl?.product_id && hl.cta_url && b.product_id === hl.product_id);
  const candidates: any[] = [];
  for (const ck of (cks ?? []) as any[]) {
    const rows = ((ck.checkout_bumps ?? []) as any[]).filter((r) => r?.bump && (r.bump.active || linked(r.bump))).sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
    for (const r of rows) {
      const b = r.bump;
      const p = b.product;
      if (!p?.active || !b.product_id || b.product_id === ck.product_id || mine.has(b.product_id)) continue;
      if (b.recurring || p.recurring || p.club) continue; // assinatura: fica para a oferta do Clube
      if (!p.members_enabled && (p.delivery_type === 'none' || !p.delivery_url)) continue; // nada para entregar sozinho
      if (!(b.price_cents > 0)) continue;
      candidates.push(b);
    }
  }
  const productIds = [...new Set(candidates.map((b) => b.product_id))];
  if (!productIds.length) return [];
  const { data: own } = await supabase
    .from('checkouts')
    .select('slug, product_id, price_cents, created_at')
    .in('product_id', productIds)
    .eq('active', true)
    .order('created_at', { ascending: true });
  const checkoutOf = new Map<string, any>();
  for (const c of (own ?? []) as any[]) if (!checkoutOf.has(c.product_id)) checkoutOf.set(c.product_id, c);
  // destaque escolhido no painel: vai primeiro (e com o preço especial, se tiver)
  if (hl?.product_id) candidates.sort((a, b) => Number(b.product_id === hl.product_id) - Number(a.product_id === hl.product_id));
  const out: MemberBumpOffer[] = [];
  const seen = new Set<string>();
  for (const b of candidates) {
    const ck = checkoutOf.get(b.product_id);
    if (!ck || seen.has(b.product_id)) continue;
    seen.add(b.product_id);
    const full = (ck.price_cents ?? b.product.price_cents ?? null) as number | null;
    const compare = (b.compare_at_cents as number | null) ?? full;
    const isHl = Boolean(hl?.product_id && b.product_id === hl.product_id);
    const price = isHl && hl!.price_cents ? hl!.price_cents : (b.price_cents as number);
    out.push({
      id: b.product_id,
      name: (b.title || b.product.name) as string,
      description: (b.description ?? b.product.description ?? null) as string | null,
      cover_url: (b.image_url || b.product.image_url || null) as string | null,
      modules: 0,
      checkout_url: `/checkout?produto_id=${ck.slug}`,
      code: productCode(b.product.number),
      badge: isHl ? hl!.badge || 'Só para clientes' : 'Oferta de cliente',
      price_cents: price,
      compare_cents: compare && compare > price ? compare : null,
      bump_id: b.id as string,
      slug: ck.slug as string,
      ...(isHl ? { featured: true, cta_url: hl!.cta_url } : {}),
    });
    if (out.length >= 8) break;
  }
  return out;
}

/**
 * Compra a 1 clique na área de membros: confere de novo que a oferta vale para este aluno, usa os dados do
 * cadastro e gera o Pix com o preço do order bump (definido aqui no servidor, nunca vindo do navegador).
 */
export async function buyMemberOffer(customerId: string, bumpId: string, meta: { ip: string | null; userAgent: string | null; geo?: Record<string, string> }) {
  const offer = (await memberBumpOffers(customerId)).find((o) => o.bump_id === bumpId);
  // destaque com link é vendido no site do app: não gera Pix aqui
  if (!offer || offer.cta_url) throw new HttpError(404, 'Esta oferta não está mais disponível');
  const { data } = await supabase.from('customers').select('name, email, phone, document').eq('id', customerId).maybeSingle();
  const c: any = data;
  if (!c?.email) throw new HttpError(400, 'Cadastro não encontrado');
  const name = String(c.name ?? '').trim().length >= 3 ? String(c.name).trim() : c.email.split('@')[0].padEnd(3, '.');
  const { createOrder } = await import('./orders.js');
  return createOrder(
    {
      checkout_slug: offer.slug,
      customer: { name, email: c.email, phone: c.phone ?? null, document: c.document ?? null },
      bump_ids: [],
      coupon_code: null,
      // relatório: vendas da vitrine da área de membros
      tracking: { utm_source: 'membros', utm_medium: 'area_membros', utm_campaign: 'oferta_adicional' },
      payment_method: 'pix',
      card: null,
    },
    meta,
    { mainPriceCents: offer.price_cents },
  );
}

// ------------------------------------------------------------------ vitrine de produtos adicionais
const offerSchema = z.object({
  product_id: z.string().uuid(),
  title: z.string().trim().max(80).nullable().optional().transform((v) => v || null),
  description: z.string().trim().max(300).nullable().optional().transform((v) => v || null),
  cover_url: z.string().trim().url().max(1000).refine((u) => /^https?:\/\//i.test(u), 'Use um endereço que comece com https://').or(z.literal('')).nullable().optional().transform((v) => v || null),
  badge: z.string().trim().max(20).nullable().optional().transform((v) => v || null),
  // áreas de membros (produtos) onde a oferta aparece: só para quem tem acesso a uma delas
  areas: z.array(z.string().uuid()).max(50).optional().default([]),
});
export const membersConfigSchema = z.object({
  offersTitle: z.string().trim().min(1).max(60).default('Cursos adicionais'),
  offersSubtitle: z.string().trim().max(120).default('Libere mais conteúdos'),
  offers: z.array(offerSchema).max(30).default([]),
  /**
   * Oferta de cliente em destaque (ex.: Gerador de Etiquetas): se o produto é um order bump que o aluno não levou,
   * aparece em 1º lugar nas ofertas da área, com este preço (definido aqui no servidor; o checkout segue igual).
   */
  highlight: z
    .object({
      product_id: z.string().uuid().or(z.literal('')).default(''),
      price_cents: z.number().int().min(100).max(1_000_000).nullable().default(null),
      badge: z.string().trim().max(20).nullable().optional().transform((v) => v || null),
      /** com link: o botão abre esse endereço e o card não mostra preço nem Pix */
      cta_url: z.string().trim().url('Link inválido').max(1000).refine((u) => /^https:\/\//i.test(u), 'Use um endereço que comece com https://').or(z.literal('')).nullable().optional().transform((v) => v || null),
    })
    .prefault({}),
});
export type MembersConfig = z.infer<typeof membersConfigSchema>;
export async function getMembersConfig(): Promise<MembersConfig> {
  const { data } = await supabase.from('settings').select('value').eq('key', await orgKey('members')).maybeSingle();
  const r = membersConfigSchema.safeParse((data as any)?.value ?? {});
  return r.success ? r.data : membersConfigSchema.parse({});
}
export async function saveMembersConfig(input: unknown) {
  const value = membersConfigSchema.parse(input);
  const { error } = await supabase.from('settings').upsert({ key: await orgKey('members'), value, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(500, error.message);
  return value;
}

/** Produtos escolhidos no painel, na ordem definida, menos os que a pessoa já tem. */
async function manualExtras(owned: Set<string>, cfg: MembersConfig) {
  // só as ofertas marcadas para uma área de membros que a pessoa tem (sem área escolhida: não aparece)
  const offers = cfg.offers.filter((o) => (o.areas ?? []).some((a) => owned.has(a)));
  const ids = offers.map((o) => o.product_id).filter((id) => !owned.has(id));
  if (!ids.length) return [];
  const [{ data: products }, { data: checkouts }, { data: modules }] = await Promise.all([
    supabase.from('products').select('*').in('id', ids),
    supabase.from('checkouts').select('slug, product_id, price_cents, active, created_at').in('product_id', ids).eq('active', true).order('created_at', { ascending: true }),
    supabase.from('member_modules').select('product_id, cover_url, sort').in('product_id', ids).order('sort', { ascending: true }),
  ]);
  const prod = new Map(((products ?? []) as any[]).map((p) => [p.id, p]));
  const ck = new Map<string, any>();
  for (const c of (checkouts ?? []) as any[]) if (!ck.has(c.product_id)) ck.set(c.product_id, c);
  const firstCover = new Map<string, string>();
  for (const m of (modules ?? []) as any[]) if (m.cover_url && !firstCover.has(m.product_id)) firstCover.set(m.product_id, m.cover_url);
  return offers
    .filter((o) => !owned.has(o.product_id) && prod.get(o.product_id)?.active && ck.has(o.product_id))
    .map((o) => {
      const p = prod.get(o.product_id);
      const c = ck.get(o.product_id);
      return {
        id: p.id,
        name: o.title || p.name,
        description: o.description || p.description,
        cover_url: o.cover_url || firstCover.get(p.id) || p.image_url,
        modules: 0,
        checkout_url: `/checkout?produto_id=${c.slug}`,
        code: productCode(p.number),
        badge: o.badge,
        price_cents: (c.price_cents ?? p.price_cents) as number | null,
      };
    });
}

/**
 * Materiais da aula para o aluno: PDF guardado no sistema (área privada) vira um link temporário (6 h);
 * links comuns seguem como estão. O caminho interno do arquivo nunca vai para o aluno.
 */
async function attachmentLinks(list: unknown) {
  if (!Array.isArray(list)) return [];
  return Promise.all(
    list.map(async (a: any) => {
      if (a?.file) {
        const { data } = await supabase.storage.from('deliverables').createSignedUrl(a.file, 6 * 3600).catch(() => ({ data: null }) as any);
        return { name: a.name, url: data?.signedUrl ?? a.url ?? null, pdf: true };
      }
      return { name: a?.name, url: a?.url ?? null };
    }),
  ).then((r) => r.filter((a) => a.name && a.url));
}

/** Módulo com as aulas (só para quem tem o produto). */
export async function memberModule(customerId: string, moduleId: string) {
  const { data: m } = await supabase.from('member_modules').select('id, product_id, section_id, title, subtitle, cover_url, sort').eq('id', moduleId).maybeSingle();
  const mod = m as ModuleRow | null;
  if (!mod) throw new HttpError(404, 'Módulo não encontrado');
  const owned = await ownedProductIds(customerId);
  if (!owned.has(mod.product_id)) throw new HttpError(403, 'Você ainda não tem acesso a este conteúdo');
  const [{ data: lessons }, { data: progress }, { data: product }, { data: siblings }] = await Promise.all([
    supabase.from('member_lessons').select('id, title, description, video_url, duration, attachments, sort').eq('module_id', moduleId).order('sort', { ascending: true }),
    supabase.from('member_progress').select('lesson_id').eq('customer_id', customerId),
    supabase.from('products').select('name').eq('id', mod.product_id).maybeSingle(),
    supabase.from('member_modules').select('id, title, sort, section_id').eq('product_id', mod.product_id).order('sort', { ascending: true }),
  ]);
  const done = new Set(((progress ?? []) as any[]).map((p) => p.lesson_id));
  // próximo módulo (mesma ordem da tela inicial: seção, depois módulo)
  const { data: secs } = await supabase.from('member_sections').select('id, sort').eq('product_id', mod.product_id);
  const secSort = new Map(((secs ?? []) as any[]).map((s) => [s.id, s.sort]));
  const ordered = ((siblings ?? []) as any[]).sort((a, b) => (secSort.get(a.section_id) ?? 0) - (secSort.get(b.section_id) ?? 0) || a.sort - b.sort);
  const idx = ordered.findIndex((x) => x.id === mod.id);
  const next = idx >= 0 ? ordered[idx + 1] : null;
  return {
    id: mod.id,
    title: mod.title,
    subtitle: mod.subtitle,
    cover_url: mod.cover_url,
    course: (product as any)?.name ?? '',
    next_module: next ? { id: next.id, title: next.title } : null,
    lessons: await Promise.all(((lessons ?? []) as any[]).map(async (l) => ({ ...l, attachments: await attachmentLinks(l.attachments), completed: done.has(l.id) }))),
  };
}

export async function setLessonDone(customerId: string, lessonId: string, done: boolean) {
  const { data: l } = await supabase.from('member_lessons').select('id, product_id').eq('id', lessonId).maybeSingle();
  if (!l) throw new HttpError(404, 'Aula não encontrada');
  const owned = await ownedProductIds(customerId);
  if (!owned.has((l as any).product_id)) throw new HttpError(403, 'Sem acesso');
  if (done) await supabase.from('member_progress').upsert({ customer_id: customerId, lesson_id: lessonId, completed_at: new Date().toISOString() }, { onConflict: 'customer_id,lesson_id' });
  else await supabase.from('member_progress').delete().eq('customer_id', customerId).eq('lesson_id', lessonId);
}

// ------------------------------------------------------------------ conta do aluno (e-mail + senha)
const PASS_ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O, 1/l/I
/** Senha aleatória fácil de digitar no celular (ex.: "Kp7m-x3Qa"). */
export function randomPassword() {
  const pick = (n: number) => Array.from({ length: n }, () => PASS_ALPHABET[crypto.randomInt(PASS_ALPHABET.length)]).join('');
  return pick(8); // 8 caracteres seguidos, sem traço (fácil de copiar e digitar no celular)
}
export function hashPassword(password: string) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  return `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}
export function verifyPassword(password: string, stored: string) {
  const [alg, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const a = crypto.scryptSync(password, Buffer.from(salt, 'base64url'), 32);
  const b = Buffer.from(hash, 'base64url');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const encKey = () => crypto.createHmac('sha256', env.SUPABASE_SERVICE_ROLE_KEY).update('members-password-enc-v1').digest();
function encrypt(text: string) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return `${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
}
function decrypt(payload: string | null | undefined) {
  try {
    const [iv, tag, body] = String(payload ?? '').split('.');
    const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export interface MemberAccess {
  loginUrl: string;
  email: string;
  /** senha gerada pelo sistema; null quando o aluno já trocou a senha (não temos como reenviar) */
  password: string | null;
}

/**
 * Todo pedido → garante a conta do aluno (e-mail + senha aleatória) e devolve os dados de acesso para o
 * e-mail e o WhatsApp de entrega. Na área ficam os produtos comprados ("Meus produtos") e as ofertas adicionais.
 * Idempotente: compras seguintes reaproveitam a mesma conta e a mesma senha (enquanto o aluno não trocar).
 */
export async function ensureMemberAccess(orderId: string): Promise<MemberAccess | null> {
  const { data } = await supabase.from('orders').select('customer_id, customer:customers(email)').eq('id', orderId).maybeSingle();
  const o: any = data;
  if (!o?.customer_id || !o.customer?.email) return null;
  const read = async () => (await supabase.from('member_accounts').select('password_hash, password_enc').eq('customer_id', o.customer_id).maybeSingle()).data as any;
  let acc = await read();
  if (!acc) {
    const password = randomPassword();
    // e-mail e WhatsApp rodam ao mesmo tempo: quem chegar primeiro cria, o outro reaproveita
    await supabase.from('member_accounts').upsert({ customer_id: o.customer_id, password_hash: hashPassword(password), password_enc: encrypt(password) }, { onConflict: 'customer_id', ignoreDuplicates: true });
    acc = await read();
  }
  return { loginUrl: `${env.PUBLIC_URL}/membros/login`, email: o.customer.email, password: decrypt(acc?.password_enc) };
}

/** Login do aluno: e-mail + senha → id do cliente (ou null). */
export async function loginWithPassword(email: string, password: string) {
  const { data: c } = await supabase.from('customers').select('id').eq('email', email).maybeSingle();
  if (!c) {
    hashPassword(password); // mesmo tempo de resposta com ou sem conta
    return null;
  }
  const { data: acc } = await supabase.from('member_accounts').select('password_hash').eq('customer_id', (c as any).id).maybeSingle();
  if (!acc || !verifyPassword(password, (acc as any).password_hash)) return null;
  await supabase.from('member_accounts').update({ last_login_at: new Date().toISOString() }).eq('customer_id', (c as any).id);
  return (c as any).id as string;
}

/** Aluno define a própria senha (depois disso a senha gerada deixa de existir). */
export async function setMemberPassword(customerId: string, password: string) {
  await supabase
    .from('member_accounts')
    .upsert({ customer_id: customerId, password_hash: hashPassword(password), password_enc: null, updated_at: new Date().toISOString() }, { onConflict: 'customer_id' });
}

// ------------------------------------------------------------------ aviso da área de membros (compradores antigos)
/** Produtos cujos compradores recebem o aviso (busca pelo nome: as duas versões do Pack Etiquetas). */
export const MEMBERS_WELCOME_PRODUCTS = /^Pack Etiquetas Escolares/i;

/**
 * Envio gradual (rodado pelos jobs de marketing): quem comprou o produto e ainda não recebeu o aviso.
 * Uma vez por cliente (registro em events ANTES de enviar: nunca duplica, nem com dois servidores);
 * quem já tem conta na área fica de fora; no máximo `max` por rodada e dentro da cota de marketing por hora.
 */
export async function sendMembersWelcomeBatch(max = 30, now = Date.now()) {
  const { marketingCooldown, marketingRoom, sendMembersWelcomeEmail, isUnsubscribed } = await import('./email.js');
  const room = Math.min(max, await marketingRoom(now));
  if (room <= 0) return 0;
  const { data: prods } = await supabase.from('products').select('id, name');
  const ids = ((prods ?? []) as any[]).filter((p) => MEMBERS_WELCOME_PRODUCTS.test(p.name ?? '')).map((p) => p.id);
  if (!ids.length) return 0;
  const { data: items } = await supabase.from('order_items').select('order_id').in('product_id', ids).limit(20000);
  const orderIds = [...new Set(((items ?? []) as any[]).map((i) => i.order_id).filter(Boolean))];
  const orders: any[] = [];
  for (let i = 0; i < orderIds.length; i += 200) {
    const { data } = await supabase.from('orders').select('id, status, customer_id, public_token, paid_at, customer:customers(name, email)').in('id', orderIds.slice(i, i + 200)).eq('status', 'paid');
    orders.push(...((data ?? []) as any[]));
  }
  // pedido pago mais recente de cada cliente (é o link de "entrar direto")
  const byCustomer = new Map<string, any>();
  for (const o of orders) {
    if (!o?.customer_id || !o.customer?.email || !o.public_token) continue;
    const cur = byCustomer.get(o.customer_id);
    if (!cur || String(o.paid_at ?? '') > String(cur.paid_at ?? '')) byCustomer.set(o.customer_id, o);
  }
  if (!byCustomer.size) return 0;
  const all = [...byCustomer.keys()];
  // já recebeu o aviso, ou já tinha conta antes da área existir para ele: pula
  const done = new Set<string>();
  for (let i = 0; i < all.length; i += 200) {
    const chunk = all.slice(i, i + 200);
    const [{ data: ev }, { data: acc }] = await Promise.all([
      supabase.from('events').select('session_id').eq('type', 'members_welcome').in('session_id', chunk),
      supabase.from('member_accounts').select('customer_id').in('customer_id', chunk),
    ]);
    for (const e of (ev ?? []) as any[]) done.add(e.session_id);
    for (const a of (acc ?? []) as any[]) done.add(a.customer_id);
  }
  let sent = 0;
  for (const [cid, o] of byCustomer) {
    if (sent >= room) break;
    if (done.has(cid)) continue;
    // registra antes de enviar (uma vez por cliente); descadastrado: registra e não envia
    const { error } = await supabase.from('events').insert({ type: 'members_welcome', session_id: cid, order_id: o.id, data: {} });
    if (error) continue;
    if (await isUnsubscribed(o.customer.email)) continue;
    const acc = await ensureMemberAccess(o.id);
    if (!acc) continue;
    const ok = await sendMembersWelcomeEmail({ to: o.customer.email, name: o.customer.name ?? '', customerId: cid, orderId: o.id, enterUrl: membersLink(o.public_token), loginUrl: acc.loginUrl, password: acc.password });
    if (!ok) {
      // limite do servidor de e-mail: libera este cliente para a próxima rodada e para por aqui
      // (outro erro, ex.: endereço inválido, fica registrado para não travar a fila)
      if (marketingCooldown()) {
        await supabase.from('events').delete().eq('type', 'members_welcome').eq('session_id', cid);
        break;
      }
      continue;
    }
    sent++;
  }
  return sent;
}
