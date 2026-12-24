import crypto from 'node:crypto';
import { Router } from 'express';
import { adminMembersRouter } from './adminMembers.js';
import { adminStoreRouter } from './adminStore.js';
import { exitOfferSchema } from '../services/exitOffer.js';
import { z } from 'zod';
import { env, isProd } from '../config/env.js';
import { HttpError, must, productCode } from '../lib/core.js';
// todas as consultas do painel passam pelo filtro da organização (cada produtor só vê os próprios dados)
import { ownerOrgId, tenantCtx, tenantDb as supabase } from '../lib/tenant.js';
import { cancelSubscription, renewUrl } from '../services/subscriptions.js';
import { audit } from '../services/audit.js';
import { platformRouter } from './platform.js';
import { supabase as rawDb } from '../lib/core.js';
import { clearAuthCache, requireAdmin, requireOwner, requireSuperAdmin } from '../middleware/auth.js';
import { emitInvoice, getInvoiceSettings, invoiceFile, refreshInvoice, saveInvoiceSettings, testSpedy } from '../services/invoices.js';
import { efi, providerStatus, stripe, woovi } from '../providers/index.js';
import { testDriveKey } from '../services/drive.js';
import { efiConfig, googleConfig, mailConfig, mask as gwMask, patchGateways, randomSecret, refreshGateways, sealSecret, stripeConfig, validatePfx, wooviConfig } from '../services/gateways.js';
import { RECOVERY_ORDER_SELECT, sendRecoveryForOrder, testEmail } from '../services/email.js';
import { emailDeliverability } from '../services/deliverability.js';
import { runJobs } from '../services/jobs.js';
import { clearCheckoutCache, dispatchTracking, renewOrder, resendDelivery, syncOrderWithProvider } from '../services/orders.js';
import { testPayTracking, testWebhook } from '../services/paytracking.js';
import { lastJobRunAt } from '../services/jobs.js';
import { OFFER_NEW_FIELDS, OFFER_SELECT, OFFER_SELECT_BASE, OFFER_SELECT_VSL, missingOfferColumns, offerSchema, offerStats, selectOffers } from '../services/offers.js';
import { importContacts, importSchema, contactsSummary, deleteContactList } from '../services/waContacts.js';
import { backfillStatus, clearContactsPause, coldUsageToday, contactsPauseInfo, evolutionWebhookUrl, getWaAudioConfig, registerOptOutWebhook, saveWaAudioConfig, waAudioReport, waAudioSchema } from '../services/waAudio.js';
import { buildApprovedMessage, buildRecoveryMessage, diagnoseWhatsApp, evolutionConnectStatus, evolutionCreateInstance, evolutionReconnect, fetchEvolutionInstances, getWhatsAppConfig, instancesStatus, normalizePhoneBR, phoneVariants, saveWhatsAppConfig, sendWhatsAppAudio, sendWhatsAppRecoveryNow, sendWhatsAppText, sendWhatsAppVideo, setWarmupDays, startWarmup, stopWarmup, getWarmup, upsellBlockedInstances, warmingInstances, whatsappSchema } from '../services/whatsapp.js';
import { allWebhooks, listWebhooks, mask, newWebhookId, saveWebhooks, WEBHOOK_EVENTS, type Webhook } from '../services/webhooks.js';
import { getSettings, saveSettings } from '../services/settings.js';
import { recordRefund } from '../services/ledger.js';

export const adminRouter = Router();
adminRouter.use(requireAdmin);
// a partir daqui, toda consulta usa a organização de quem está logado
adminRouter.use((req, _res, next) => tenantCtx.run({ orgId: req.orgId ?? null }, () => next()));
// gateways, credenciais, WhatsApp da plataforma, equipe da Prime, jobs e gestão da plataforma: só o Super Admin
export const SUPER_ADMIN_PATH = /^\/(gateways|whatsapp|team|jobs|platform|subscriptions|club|club-offer|upsell-pages|store|email-list|funnels)(\/|$)|^\/integrations\/?$|^\/integrations\/(email|efi|google)(\/|$)/i;
// webhooks/PayTracking e nota fiscal da própria organização: só o dono da organização (não a equipe)
export const OWNER_ONLY_PATH = /^\/webhooks(\/|$)|^\/integrations\/(invoices|paytracking)(\/|$)/i;
adminRouter.use((req, res, next) => (SUPER_ADMIN_PATH.test(req.path) ? requireSuperAdmin(req, res, next) : OWNER_ONLY_PATH.test(req.path) ? requireOwner(req, res, next) : next()));
// auditoria: toda alteração em gateways, WhatsApp da plataforma, equipe e jobs fica registrada (sem segredos)
adminRouter.use((req, res, next) => {
  if (req.method !== 'GET' && SUPER_ADMIN_PATH.test(req.path) && !req.path.startsWith('/platform')) res.on('finish', () => res.statusCode < 400 && void audit(req, `${req.method} ${req.path}`, null, req.body));
  next();
});
adminRouter.use('/platform', platformRouter);
// ids na URL (pedido/produto/checkout) precisam ser da organização: sem isso, serviços chamados com o id
// (sincronizar, reenviar entrega, nota...) poderiam agir sobre dados de outro produtor
for (const [path, table] of [['/orders/:id', 'orders'], ['/products/:id', 'products'], ['/checkouts/:id', 'checkouts']] as const) {
  adminRouter.use(path, async (req, _res, next) => {
    const id = String(req.params.id ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return next();
    const { data } = await supabase.from(table).select('id').eq('id', id).maybeSingle();
    if (!data) return next(new HttpError(404, 'Não encontrado'));
    next();
  });
}
// qualquer alteração no painel invalida o cache dos checkouts públicos
adminRouter.use((req, _res, next) => {
  if (req.method !== 'GET') clearCheckoutCache();
  next();
});

adminRouter.use('/members', adminMembersRouter);
adminRouter.use('/store', adminStoreRouter);

const uuid = z.string().uuid();
const urlOrEmpty = z.string().url().refine((u) => /^https?:\/\//i.test(u), 'Use um endereço que comece com https://').or(z.literal('')).nullable().optional().transform((v) => v || null);

adminRouter.get('/me', async (req, res) => {
  const { globalProvider } = await import('../services/gateways.js');
  const { data: org } = req.orgId ? await supabase.from('organizations').select('id, name, status, is_platform_owner, split_enabled').eq('id', req.orgId).maybeSingle() : { data: null };
  res.json({
    id: req.adminId,
    email: req.adminEmail,
    role: req.adminRole ?? 'staff',
    superAdmin: Boolean(req.isSuperAdmin),
    org: org ? { id: (org as any).id, name: (org as any).name, owner: Boolean((org as any).is_platform_owner), sellingEnabled: Boolean((org as any).is_platform_owner || (org as any).split_enabled) } : null,
    defaultProvider: globalProvider(),
  });
});

// ------------------------------------------------------------------ equipe (somente o dono)
async function authUser(id: string) {
  const { data } = await supabase.auth.admin.getUserById(id);
  return data.user;
}
adminRouter.get('/team', async (_req, res) => {
  const { data, error } = await supabase.from('admins').select('*').order('created_at');
  if (error) throw new HttpError(500, error.message);
  const rows = await Promise.all(
    (data ?? []).map(async (a: any) => {
      const u = await authUser(a.user_id);
      const email = (u?.email ?? a.email ?? '').toLowerCase();
      const owner = env.ADMIN_EMAIL ? email === env.ADMIN_EMAIL : a.role !== 'staff';
      return { user_id: a.user_id, email, name: (u?.user_metadata?.full_name as string) ?? '', role: owner ? 'owner' : 'staff', created_at: a.created_at, last_sign_in_at: u?.last_sign_in_at ?? null };
    }),
  );
  res.json(rows);
});
/** Envia o convite (link para criar a senha) e devolve o id do usuário no Supabase Auth. */
async function inviteUser(email: string) {
  const redirectTo = `${env.PUBLIC_URL}/admin/nova-senha`;
  let userId: string | null = null;
  const invited = await supabase.auth.admin.inviteUserByEmail(email, { redirectTo });
  if (invited.data?.user) userId = invited.data.user.id;
  else {
    // já tem conta: localiza e manda link para definir a senha
    for (let page = 1; page <= 20 && !userId; page++) {
      const { data } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
      userId = data?.users.find((u) => u.email?.toLowerCase() === email)?.id ?? null;
      if (!data || data.users.length < 200) break;
    }
    if (!userId) throw new HttpError(502, `Não foi possível convidar: ${invited.error?.message ?? 'erro'}`);
    await supabase.auth.resetPasswordForEmail(email, { redirectTo });
  }
  return userId;
}

/** Convida alguém como equipe da Prime: e-mail com link para criar a senha + acesso sem integrações. */
async function inviteStaff(emailRaw: string) {
  const email = emailRaw.trim().toLowerCase();
  if (email === env.ADMIN_EMAIL) throw new HttpError(400, 'Este e-mail já é o dono da conta');
  const userId = await inviteUser(email);
  const r = await supabase.from('admins').upsert({ user_id: userId, role: 'staff', email });
  if (r.error && /role|email/.test(r.error.message)) throw new HttpError(400, 'Rode no Supabase o SQL "20261105000000_admin_roles.sql" antes de adicionar pessoas à equipe');
  if (r.error) throw new HttpError(500, r.error.message);
  clearAuthCache();
  return `Convite enviado para ${email}. A pessoa define a senha pelo link do e-mail.`;
}
adminRouter.post('/team', async (req, res) => {
  const { email } = z.object({ email: z.string().trim().toLowerCase().email('E-mail inválido') }).parse(req.body);
  if (email === req.adminEmail?.toLowerCase()) throw new HttpError(400, 'Este e-mail já é o dono da conta');
  res.json({ ok: true, message: await inviteStaff(email) });
});
// pedidos de cadastro (tela de login → "Criar cadastro")
adminRouter.get('/team/requests', async (_req, res) => {
  const { data, error } = await supabase.from('access_requests').select('id, name, email, phone, company, message, status, created_at').eq('status', 'pending').order('created_at', { ascending: false }).limit(50);
  if (error) return res.json([]);
  res.json(data ?? []);
});
adminRouter.post('/team/requests/:id/:action', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const action = z.enum(['approve', 'reject']).parse(req.params.action);
  const { data: r } = await supabase.from('access_requests').select('*').eq('id', id).eq('status', 'pending').maybeSingle();
  if (!r) throw new HttpError(404, 'Pedido não encontrado ou já decidido');
  if (action === 'reject') {
    await supabase.from('access_requests').update({ status: 'rejected', decided_at: new Date().toISOString() }).eq('id', id);
    return res.json({ ok: true, message: 'Pedido recusado' });
  }
  // marketplace ativo: o pedido de cadastro vira um PRODUTOR (organização própria, isolada); sem marketplace: equipe
  const msg = (await ownerOrgId()) ? await approveProducer(r as any, req.adminId!) : await inviteStaff((r as any).email);
  await supabase.from('access_requests').update({ status: 'approved', decided_at: new Date().toISOString() }).eq('id', id);
  await audit(req, 'producer.approve', (r as any).email, { request_id: id });
  res.json({ ok: true, message: msg });
});

/** Aprova um produtor: cria a organização dele (vendas só depois de configurar o recebimento) e envia o convite. */
async function approveProducer(r: { name: string; email: string; phone?: string | null; company?: string | null; document?: string | null; terms_accepted_at?: string | null }, actorId: string) {
  const email = r.email.trim().toLowerCase();
  const { data: admin } = await supabase.from('admins').select('user_id').eq('email', email).maybeSingle();
  if (admin || email === env.ADMIN_EMAIL) throw new HttpError(400, 'Este e-mail já é da equipe da plataforma');
  const userId = await inviteUser(email);
  const { data: existing } = await supabase.from('org_members').select('org_id').eq('user_id', userId).maybeSingle();
  if (existing) return `${email} já tem uma conta de produtor. Convite reenviado.`;
  const org = must(
    await supabase
      .from('organizations')
      .insert({ name: r.company || r.name, legal_name: r.company || null, document: r.document || null, phone: r.phone || null, status: 'active', terms_accepted_at: r.terms_accepted_at ?? null, created_by: actorId })
      .select('id')
      .single(),
  ) as { id: string };
  must(await supabase.from('org_members').insert({ org_id: org.id, user_id: userId, role: 'owner', email }).select('org_id').single());
  clearAuthCache();
  return `Produtor aprovado. Convite enviado para ${email}. As vendas ficam liberadas quando você configurar o recebimento (split) dele em Plataforma → Produtores.`;
}

adminRouter.delete('/team/:userId', async (req, res) => {
  const id = uuid.parse(req.params.userId);
  if (id === req.adminId) throw new HttpError(400, 'Você não pode remover a si mesmo');
  const u = await authUser(id);
  if (env.ADMIN_EMAIL && u?.email?.toLowerCase() === env.ADMIN_EMAIL) throw new HttpError(400, 'O dono da conta não pode ser removido');
  const { error } = await supabase.from('admins').delete().eq('user_id', id);
  if (error) throw new HttpError(500, error.message);
  clearAuthCache();
  res.status(204).end();
});

// ------------------------------------------------------------------ CRUD genérico
function crud<S extends z.ZodTypeAny>(path: string, table: string, schema: S, select = '*', order = 'created_at') {
  adminRouter.get(`/${path}`, async (_req, res) => {
    res.json(must(await supabase.from(table).select(select).order(order, { ascending: false })));
  });
  adminRouter.get(`/${path}/:id`, async (req, res) => {
    res.json(must(await supabase.from(table).select(select).eq('id', uuid.parse(req.params.id)).maybeSingle()));
  });
  adminRouter.post(`/${path}`, async (req, res) => {
    res.status(201).json(must(await supabase.from(table).insert(schema.parse(req.body)).select().single()));
  });
  adminRouter.put(`/${path}/:id`, async (req, res) => {
    const body = (schema as any).partial ? (schema as any).partial().parse(req.body) : schema.parse(req.body);
    res.json(must(await supabase.from(table).update(body).eq('id', uuid.parse(req.params.id)).select().single()));
  });
  adminRouter.delete(`/${path}/:id`, async (req, res) => {
    const { error } = await supabase.from(table).delete().eq('id', uuid.parse(req.params.id));
    if (error) throw new HttpError(409, error.code === '23503' ? 'Item em uso por outro registro (desative em vez de excluir)' : error.message);
    res.status(204).end();
  });
}

const productSchema = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().max(2000).nullable().optional(),
  price_cents: z.number().int().min(1),
  image_url: urlOrEmpty,
  delivery_type: z.enum(['link', 'file', 'none', 'members']).default('link'), // padrão: link (Drive)
  // link: só http(s) (nunca javascript:); arquivo: caminho no armazenamento (sem ":")
  delivery_url: z.string().trim().max(1000).refine((u) => /^https?:\/\//i.test(u) || !u.includes(':'), 'Link inválido: use um endereço https://').nullable().optional(),
  delivery_note: z.string().max(1000).nullable().optional(),
  active: z.boolean().default(true),
  // assinatura mensal por Pix Automático quando o produto é oferecido como order bump (só a Prime)
  recurring: z.boolean().optional(),
  recurring_price_cents: z.number().int().min(100, 'Mensalidade mínima de R$ 1,00').nullable().optional(),
  // Clube: área de membros RECORRENTE (o produto principal é a mensalidade; sem pagamento o acesso pausa)
  club: z.boolean().optional(),
  // internacional: checkout no idioma do comprador e opção de pagamento pela Stripe (só vendas da Prime)
  international: z.boolean().optional(),
  // moeda padrão para estrangeiros ('auto' = pelo país do navegador) e preços fixos opcionais (centavos)
  intl_currency: z.enum(['auto', 'usd', 'eur', 'brl']).optional(),
  price_usd_cents: z.number().int().min(50, 'Preço mínimo de US$ 0,50').max(10_000_000).nullable().optional(),
  price_eur_cents: z.number().int().min(50, 'Preço mínimo de € 0,50').max(10_000_000).nullable().optional(),
});
// Assinatura (Pix Automático): só o Super Admin liga (vendas da Prime); banco sem o SQL → os campos novos são ignorados
const subsColumns: Record<string, boolean> = {};
adminRouter.use(/^\/(products|bumps)(\/[0-9a-f-]{36})?$/, async (req, _res, next) => {
  if (req.method !== 'POST' && req.method !== 'PUT') return next();
  const b = req.body ?? {};
  if (!('recurring' in b) && !('recurring_price_cents' in b) && !('club' in b)) return next();
  if (b.recurring && !req.isSuperAdmin) return next(new HttpError(403, 'Assinatura mensal só pode ser ligada pelo administrador da plataforma'));
  const table = req.path.startsWith('/products') ? 'products' : 'order_bumps';
  // Clube (área de membros recorrente): só o Super Admin; exige o SQL do Clube
  if ('club' in b) {
    if (b.club && !req.isSuperAdmin) return next(new HttpError(403, 'Só o administrador da plataforma cria o Clube'));
    if (!subsColumns.club) subsColumns.club = !(await supabase.from('products').select('club').limit(1)).error;
    if (!subsColumns.club) {
      if (b.club) return next(new HttpError(400, 'Rode no Supabase o SQL do Clube (20261118000000_club_base.sql) para criar a área de membros recorrente'));
      delete b.club;
    }
  }
  // só guarda o "sim": se o SQL ainda não tinha sido rodado, confere de novo na próxima vez (sem precisar reiniciar o servidor)
  if (!subsColumns[table]) subsColumns[table] = !(await supabase.from(table).select('recurring').limit(1)).error;
  if (('recurring' in b || 'recurring_price_cents' in b) && !subsColumns[table]) {
    if (b.recurring) return next(new HttpError(400, 'Rode no Supabase o SQL das assinaturas (20261114000000_subscriptions.sql e 20261115000000_product_subscriptions.sql) para ligar a assinatura mensal'));
    delete b.recurring;
    delete b.recurring_price_cents;
  }
  next();
});

// Cada produto tem seu link de checkout com um CÓDIGO próprio (ex.: /checkout?produto_id=9452229),
// criado automaticamente junto com o produto.
/** Código numérico aleatório de 7 dígitos (ex.: 9452229) usado em /checkout?produto_id=… — não revela o nome do produto. */
function linkCode() {
  return String(crypto.randomInt(1_000_000, 10_000_000));
}

type CheckoutTemplate = { theme?: unknown; fields?: unknown; tracking?: unknown; provider?: string; price_cents?: number | null; pix_expires_minutes?: number; bumpIds?: string[] };

async function createDefaultCheckout(product: { id: string; name: string; number?: number | null }, template: CheckoutTemplate = {}) {
  const provider = template.provider ?? (woovi.isConfigured() ? 'woovi' : efi.isConfigured() ? 'efi' : 'woovi');
  for (let i = 0; i < 8; i++) {
    const r = await supabase
      .from('checkouts')
      .insert({
        // 1ª tentativa: o próprio ID do produto (link ?produto_id= igual ao ID); depois, código aleatório
        slug: i === 0 && product.number ? productCode(product.number) : linkCode(),
        name: product.name,
        product_id: product.id,
        provider,
        price_cents: template.price_cents ?? null,
        pix_expires_minutes: template.pix_expires_minutes ?? 120,
        fields: template.fields ?? { phone: true, document: false },
        theme: template.theme ?? {},
        tracking: template.tracking ?? {},
      })
      .select('id, slug')
      .single();
    if (!r.error) {
      if (template.bumpIds?.length) await saveBumps(r.data.id, template.bumpIds);
      return r.data;
    }
    if (r.error.code !== '23505') throw new HttpError(500, r.error.message);
  }
  throw new HttpError(500, 'Não foi possível gerar um código único');
}

/** "Área de membros" na forma de entrega = produto entregue pela área (members_enabled) e sem link. */
function mapDelivery<T extends { delivery_type?: string }>(b: T) {
  if (b.delivery_type === undefined) return b;
  const members = b.delivery_type === 'members';
  return { ...b, delivery_type: members ? 'none' : b.delivery_type, members_enabled: members };
}
/** Primeira vez como área de membros: cria a "Sessão 1" para o curso já aparecer pronto para configurar. */
async function ensureCourse(productId: string) {
  const { count } = await supabase.from('member_sections').select('id', { count: 'exact', head: true }).eq('product_id', productId);
  if (!count) await supabase.from('member_sections').insert({ product_id: productId, title: 'Sessão 1', sort: 0 });
}

adminRouter.post('/products', async (req, res) => {
  const product = must(await supabase.from('products').insert(mapDelivery(productSchema.parse(req.body))).select().single()) as any;
  if (product.members_enabled) await ensureCourse(product.id);
  const checkout = await createDefaultCheckout(product);
  res.status(201).json({ ...product, checkout });
});
adminRouter.put('/products/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  // só os campos enviados: os valores padrão do formulário (entrega "link", ativo) não sobrescrevem o que já existe
  const parsed = productSchema.partial().parse(req.body) as Record<string, unknown>;
  const body = Object.fromEntries(Object.entries(parsed).filter(([k]) => k in (req.body ?? {}))) as z.infer<typeof productSchema>;
  const { data: before } = await supabase.from('products').select('price_cents').eq('id', id).maybeSingle();
  const product = must(await supabase.from('products').update(mapDelivery(body)).eq('id', id).select().single()) as any;
  if (product.members_enabled) await ensureCourse(id);
  // mudou o preço do produto: os checkouts dele passam a usar o preço novo (sai o "preço neste checkout"
  // antigo, que fazia o valor ficar parado). Quem quiser preço diferente define de novo no editor do checkout.
  if (body.price_cents !== undefined && (before as any)?.price_cents !== body.price_cents && req.body?.keep_checkout_prices !== true) {
    await supabase.from('checkouts').update({ price_cents: null }).eq('product_id', id).not('price_cents', 'is', null);
  }
  res.json(product);
});
adminRouter.post('/products/:id/checkout', async (req, res) => {
  const product = must(await supabase.from('products').select('id, name, number').eq('id', uuid.parse(req.params.id)).maybeSingle(), 'Produto não encontrado') as any;
  res.status(201).json(await createDefaultCheckout(product));
});

// ------------------------------------------------------------------ produtos adicionais (order bumps) do produto principal
const productBumpsSchema = z.object({
  items: z
    .array(
      z.object({
        product_id: uuid,
        price_cents: z.number().int().min(1),
        compare_at_cents: z.number().int().min(0).nullable().optional(),
        title: z.string().trim().max(120).optional(),
        description: z.string().max(600).nullable().optional(),
      }),
    )
    .max(10),
});

// ------------------------------------------------------------------ upsell pós-compra (1 por produto principal)
const upsellSchema = z.object({
  /** página de vendas upsell: depois de pagar, a pessoa vai para ela (no lugar do popup) */
  page_id: z.string().uuid().nullable().optional(),
  offer_product_id: z.string().uuid('Escolha o produto oferecido').optional(),
  headline: z.string().trim().max(120).optional().nullable(),
  title: z.string().trim().max(120).optional().nullable(),
  description: z.string().trim().max(600).optional().nullable(),
  image_url: urlOrEmpty,
  price_cents: z.number().int().min(100, 'Preço mínimo de R$ 1,00').max(100_000_00).optional(),
  compare_at_cents: z.number().int().min(0).max(100_000_00).optional().nullable(),
  cta_text: z.string().trim().max(80).optional().nullable(),
  active: z.boolean().default(true),
});
adminRouter.get('/upsells', async (_req, res) => {
  const { data, error } = await supabase.from('upsells').select('*, offer:products!upsells_offer_product_id_fkey(name, image_url, price_cents)').order('created_at');
  if (error) throw new HttpError(500, /relation|does not exist|schema cache/i.test(error.message) ? 'Rode no Supabase o SQL 20261107000000_upsells.sql' : error.message);
  res.json(data ?? []);
});
adminRouter.put('/products/:id/upsell', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const b = upsellSchema.parse(req.body);
  if (b.page_id) {
    // redirecionar: o produto e o preço vêm do checkout da página de vendas
    const { data: pg } = await supabase.from('upsell_pages').select('id, checkout:checkouts(product_id, price_cents, product:products(price_cents))').eq('id', b.page_id).maybeSingle();
    const ck = (pg as any)?.checkout;
    if (!ck?.product_id) throw new HttpError(400, 'Página de vendas não encontrada');
    b.offer_product_id = ck.product_id;
    b.price_cents = ck.price_cents ?? ck.product?.price_cents ?? b.price_cents ?? 100;
  } else {
    if (!b.offer_product_id) throw new HttpError(400, 'Escolha o produto oferecido');
    if (!b.price_cents) throw new HttpError(400, 'Informe o preço da oferta');
  }
  if (b.offer_product_id === id) throw new HttpError(400, b.page_id ? 'Esta página vende o próprio produto. Escolha outra página.' : 'Ofereça um produto diferente do principal');
  const row = { product_id: id, ...b, page_id: b.page_id ?? null, compare_at_cents: b.compare_at_cents || null, updated_at: new Date().toISOString() };
  let r = await supabase.from('upsells').upsert(row, { onConflict: 'product_id' }).select().single();
  if (r.error && /page_id/i.test(r.error.message)) {
    if (b.page_id) throw new HttpError(409, 'Rode no Supabase o SQL do redirecionamento (supabase/migrations/20261121000000_upsell_redirect.sql) e recarregue.');
    const { page_id: _p, ...old } = row;
    r = await supabase.from('upsells').upsert(old, { onConflict: 'product_id' }).select().single();
  }
  const { data, error } = r;
  if (error) throw new HttpError(500, error.message);
  res.json(data);
});
// Upsell 2 e 3 do produto (sequência: depois do upsell 1, comprando ou recusando, vem o próximo)
adminRouter.get('/upsells/seq', async (_req, res) => {
  const { listProductSeqs } = await import('../services/funnels.js');
  res.json(await listProductSeqs());
});
adminRouter.put('/products/:id/upsell/:n', async (req, res) => {
  const n = Number(req.params.n);
  if (n !== 2 && n !== 3) throw new HttpError(404, 'Não encontrado');
  const { saveProductSeqOffer } = await import('../services/funnels.js');
  res.json(await saveProductSeqOffer(uuid.parse(req.params.id), n, req.body));
});
adminRouter.delete('/products/:id/upsell/:n', async (req, res) => {
  const n = Number(req.params.n);
  if (n !== 2 && n !== 3) throw new HttpError(404, 'Não encontrado');
  const { saveProductSeqOffer } = await import('../services/funnels.js');
  await saveProductSeqOffer(uuid.parse(req.params.id), n, null);
  res.status(204).end();
});
adminRouter.delete('/products/:id/upsell', async (req, res) => {
  await supabase.from('upsells').delete().eq('product_id', uuid.parse(req.params.id));
  res.status(204).end();
});

/** Produtos adicionais oferecidos junto com este produto (via checkouts dele). */
adminRouter.get('/products/:id/bumps', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { data } = await supabase
    .from('checkouts')
    .select('id, checkout_bumps(sort, bump:order_bumps(id, product_id, title, description, price_cents, compare_at_cents, image_url, active, product:products(name, price_cents, image_url)))')
    .eq('product_id', id)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  const items = [...(((data as any)?.checkout_bumps ?? []) as any[])].sort((a, b) => a.sort - b.sort).map((cb) => cb.bump).filter(Boolean);
  res.json(items);
});

/**
 * Define os produtos adicionais do produto principal: cria/atualiza um order bump
 * por produto oferecido e aplica a lista (na ordem) em TODOS os checkouts do produto.
 */
adminRouter.put('/products/:id/bumps', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { items } = productBumpsSchema.parse(req.body);
  if (items.some((i) => i.product_id === id)) throw new HttpError(400, 'O produto principal não pode ser oferecido como adicional dele mesmo');
  if (new Set(items.map((i) => i.product_id)).size !== items.length) throw new HttpError(400, 'Produto adicional repetido');

  const offered = items.length
    ? ((must(await supabase.from('products').select('id, name, description, image_url').in('id', items.map((i) => i.product_id))) as any[]) ?? [])
    : [];
  const { data: checkouts } = await supabase.from('checkouts').select('id, checkout_bumps(bump:order_bumps(id, product_id))').eq('product_id', id);
  if (!checkouts?.length) throw new HttpError(400, 'Gere o link de checkout deste produto primeiro');

  // reaproveita os bumps já ligados a este produto principal (mesmo produto oferecido)
  const existing = new Map<string, string>();
  for (const c of checkouts as any[]) for (const cb of c.checkout_bumps ?? []) if (cb.bump) existing.set(cb.bump.product_id, cb.bump.id);

  const bumpIds: string[] = [];
  for (const it of items) {
    const p = offered.find((o) => o.id === it.product_id);
    if (!p) throw new HttpError(400, 'Produto adicional não encontrado');
    const row = {
      product_id: it.product_id,
      title: it.title || `Leve também: ${p.name}`,
      description: it.description ?? p.description ?? null,
      price_cents: it.price_cents,
      compare_at_cents: it.compare_at_cents ?? null,
      image_url: p.image_url ?? null,
      active: true,
    };
    const prevId = existing.get(it.product_id);
    const r = prevId
      ? await supabase.from('order_bumps').update(row).eq('id', prevId).select('id').single()
      : await supabase.from('order_bumps').insert(row).select('id').single();
    if (r.error) throw new HttpError(500, r.error.message);
    bumpIds.push(r.data.id);
  }
  for (const c of checkouts as any[]) await saveBumps(c.id, bumpIds);
  res.json({ ok: true, count: bumpIds.length });
});

/** Duplica o produto e o checkout principal dele (visual, campos e order bumps), com novo código de link. */
adminRouter.post('/products/:id/duplicate', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const src = must(await supabase.from('products').select('*').eq('id', id).maybeSingle(), 'Produto não encontrado') as any;
  const { id: _id, number: _n, created_at: _c, updated_at: _u, ...data } = src;
  // o endereço da loja (store_slug) é único: a cópia nasce fora da vitrine, sem endereço próprio
  const copy = must(await supabase.from('products').insert({ ...data, name: `${src.name} (cópia)`.slice(0, 120), store_slug: null, store_visible: false, store_featured: false }).select().single()) as any;
  const { data: ck } = await supabase
    .from('checkouts')
    .select('theme, fields, tracking, provider, price_cents, pix_expires_minutes, checkout_bumps(bump_id, sort)')
    .eq('product_id', id)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  const tpl: CheckoutTemplate = ck
    ? { ...(ck as any), bumpIds: [...((ck as any).checkout_bumps ?? [])].sort((a: any, b: any) => a.sort - b.sort).map((b: any) => b.bump_id) }
    : {};
  const checkout = await createDefaultCheckout(copy, tpl);
  res.status(201).json({ ...copy, checkout });
});
/**
 * Excluir produto. O banco não deixa apagar um produto que ainda tem checkout (todo produto ganha um ao ser
 * criado), então antes ele apaga os checkouts do produto. Os pedidos antigos continuam (só perdem o vínculo).
 * Bloqueia só quando apagar quebraria algo: página de vendas usando o checkout, ou área de membros com compradores.
 */
adminRouter.delete('/products/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const product = must(await supabase.from('products').select('id, name, members_enabled, checkouts(id)').eq('id', id).maybeSingle(), 'Produto não encontrado') as any;
  const checkoutIds: string[] = (product.checkouts ?? []).map((c: any) => c.id);
  if (checkoutIds.length) {
    const { data: pages } = await rawDb.from('upsell_pages').select('title, slug').in('checkout_id', checkoutIds).limit(3);
    if (pages?.length) throw new HttpError(409, `Este produto está em uma página de vendas (${pages.map((p: any) => p.title || p.slug).join(', ')}). Troque o checkout da página ou exclua a página antes.`);
  }
  if (product.members_enabled) {
    const { count } = await supabase.from('order_items').select('id', { count: 'exact', head: true }).eq('product_id', id);
    if (count) throw new HttpError(409, `Este produto tem área de membros com ${count} compra(s): excluir apagaria as aulas e o acesso dos compradores. Desative o produto em vez de excluir.`);
  }
  if (checkoutIds.length) {
    const { error } = await supabase.from('checkouts').delete().in('id', checkoutIds);
    if (error) throw new HttpError(409, error.message);
  }
  const { error } = await supabase.from('products').delete().eq('id', id);
  if (error) throw new HttpError(409, error.code === '23503' ? 'Produto em uso por outro registro (desative em vez de excluir)' : error.message);
  clearCheckoutCache();
  await audit(req, 'product.delete', product.name, { id }).catch(() => {});
  res.status(204).end();
});
crud('products', 'products', productSchema, '*, checkouts(id, slug, name, active, created_at, checkout_bumps(sort, bump:order_bumps(id, product_id, title, price_cents)))', 'created_at');

const bumpSchema = z.object({
  product_id: uuid,
  title: z.string().trim().min(2).max(120),
  description: z.string().max(600).nullable().optional(),
  price_cents: z.number().int().min(1),
  compare_at_cents: z.number().int().min(0).nullable().optional(),
  image_url: urlOrEmpty,
  active: z.boolean().default(true),
  // assinatura mensal por Pix Automático (só a Prime): valor de cada mês (vazio = o mesmo preço)
  recurring: z.boolean().optional(),
  recurring_price_cents: z.number().int().min(100, 'Mensalidade mínima de R$ 1,00').nullable().optional(),
  // produto internacional: preço fixo do bump em dólar/euro (vazio = converte pela cotação)
  price_usd_cents: z.number().int().min(1).max(10_000_000).nullable().optional(),
  price_eur_cents: z.number().int().min(1).max(10_000_000).nullable().optional(),
  // título e descrição em espanhol/inglês (comprador estrangeiro); vazio = português
  i18n: z
    .object({
      es: z.object({ title: z.string().trim().max(120).optional(), description: z.string().max(600).optional() }).optional(),
      en: z.object({ title: z.string().trim().max(120).optional(), description: z.string().max(600).optional() }).optional(),
    })
    .nullable()
    .optional(),
});
crud('bumps', 'order_bumps', bumpSchema, '*, product:products(*)');


const couponSchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,40}$/, 'Use letras, números, _ ou -'),
  type: z.enum(['percent', 'fixed']),
  value: z.number().int().min(1),
  max_uses: z.number().int().min(1).nullable().optional(),
  min_cents: z.number().int().min(0).default(0),
  checkout_id: uuid.nullable().optional(),
  expires_at: z.string().datetime({ offset: true }).nullable().optional(),
  active: z.boolean().default(true),
});
crud('coupons', 'coupons', couponSchema, '*, checkout:checkouts(name)');

// ------------------------------------------------------------------ checkouts (com bumps)
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Cor inválida (use #RRGGBB)');
const themeSchema = z
  .object({
    mode: z.enum(['light', 'dark', 'auto']).default('light'),
    primaryColor: hex.default('#059669'),
    backgroundColor: hex.default('#f4f5f7'),
    radius: z.enum(['sharp', 'soft', 'round']).default('soft'),
    headline: z.string().max(140).optional(),
    subheadline: z.string().max(400).optional(),
    producerName: z.string().max(80).optional(),
    compareAtCents: z.number().int().min(0).nullable().optional(),
    benefits: z.array(z.string().max(120)).max(8).default([]),
    buttonText: z.string().max(40).default('Finalizar compra'),
    logoUrl: urlOrEmpty,
    bannerUrl: urlOrEmpty,
    mockupUrl: urlOrEmpty,
    guaranteeDays: z.number().int().min(0).max(365).default(7),
    guaranteeText: z.string().max(400).optional(),
    testimonials: z.array(z.object({ name: z.string().max(60), text: z.string().max(400), avatarUrl: urlOrEmpty })).max(6).default([]),
    footerText: z.string().max(600).optional(),
    announcement: z.string().max(120).optional(),
    showTimer: z.boolean().default(false),
    timerMinutes: z.number().int().min(1).max(120).default(15),
    timerText: z.string().max(60).optional(),
    timerBgColor: hex.nullable().optional(),
    timerTextColor: hex.nullable().optional(),
    showSeals: z.boolean().default(true),
    stickyMobileCta: z.boolean().default(true),
  })
  .strip();

const checkoutSchema = z.object({
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{3,60}$/, 'Use letras minúsculas, números e hífen'),
  name: z.string().trim().min(2).max(120),
  product_id: uuid,
  provider: z.enum(['woovi', 'efi']),
  price_cents: z.number().int().min(1).nullable().optional(),
  theme: themeSchema.default({} as any),
  fields: z.object({ phone: z.boolean().default(true), document: z.boolean().default(false) }).default({ phone: true, document: false }),
  tracking: z.object({ metaPixelId: z.string().regex(/^\d{5,20}$/).or(z.literal('')).optional() }).default({}),
  pix_expires_minutes: z.number().int().min(5).max(1440).default(120),
  active: z.boolean().default(true),
  bump_ids: z.array(uuid).max(10).default([]),
  // cupom de saída (popup quando a pessoa tenta sair do checkout)
  exit_offer: exitOfferSchema.optional(),
});
/** Salva o checkout; sem o SQL do cupom de saída, salva o resto e avisa. */
async function saveCheckoutRow(run: (row: Record<string, unknown>) => PromiseLike<any>, data: Record<string, unknown>) {
  let r = await run(data);
  if (r.error && /exit_offer/i.test(r.error.message ?? '')) {
    const { exit_offer: _x, ...rest } = data;
    r = await run(rest);
    if (!r.error && _x && (_x as any).enabled) throw new HttpError(409, 'Checkout salvo, mas o cupom de saída precisa do SQL: alter table public.checkouts add column if not exists exit_offer jsonb;');
  }
  return r;
}

const checkoutSelect = '*, product:products(name, price_cents, number), checkout_bumps(bump_id, sort)';

adminRouter.get('/checkouts', async (_req, res) => {
  res.json(must(await supabase.from('checkouts').select(checkoutSelect).order('created_at', { ascending: false })));
});
adminRouter.get('/checkouts/:id', async (req, res) => {
  res.json(must(await supabase.from('checkouts').select(checkoutSelect).eq('id', uuid.parse(req.params.id)).maybeSingle()));
});

async function saveBumps(checkoutId: string, ids: string[]) {
  await supabase.from('checkout_bumps').delete().eq('checkout_id', checkoutId);
  if (ids.length) await supabase.from('checkout_bumps').insert(ids.map((bump_id, sort) => ({ checkout_id: checkoutId, bump_id, sort })));
}

function slugConflict(e: { code?: string; message: string } | null) {
  if (e?.code === '23505') throw new HttpError(409, 'Já existe um checkout com este endereço (slug)');
  if (e) throw new HttpError(500, e.message);
}

adminRouter.post('/checkouts', async (req, res) => {
  const { bump_ids, ...data } = checkoutSchema.parse(req.body);
  const r = await saveCheckoutRow((row) => supabase.from('checkouts').insert(row).select().single(), data);
  slugConflict(r.error);
  await saveBumps(r.data!.id, bump_ids);
  res.status(201).json(r.data);
});
adminRouter.put('/checkouts/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { bump_ids, ...data } = checkoutSchema.parse(req.body);
  const r = await saveCheckoutRow((row) => supabase.from('checkouts').update(row).eq('id', id).select().single(), data);
  slugConflict(r.error);
  await saveBumps(id, bump_ids);
  res.json(r.data);
});
adminRouter.delete('/checkouts/:id', async (req, res) => {
  const { error } = await supabase.from('checkouts').delete().eq('id', uuid.parse(req.params.id));
  if (error) throw new HttpError(409, error.message);
  res.status(204).end();
});

// ------------------------------------------------------------------ pedidos
const orderListQuery = z.object({
  status: z.enum(['pending', 'paid', 'expired', 'canceled', 'refunded', 'failed', 'all']).default('all'),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(100).default(25),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

function ordersQuery(f: z.infer<typeof orderListQuery>, select: string, count = true) {
  let q = supabase
    .from('orders')
    .select(select, count ? { count: 'exact' } : undefined)
    .order('created_at', { ascending: false });
  if (f.status !== 'all') q = q.eq('status', f.status);
  if (f.from) q = q.gte('created_at', f.from);
  if (f.to) q = q.lt('created_at', f.to);
  if (f.q) {
    const term = f.q.replace(/[%,()]/g, '');
    if (/^\d+$/.test(term)) q = q.eq('number', Number(term));
    else q = q.or(`email.ilike.%${term}%,name.ilike.%${term}%`, { referencedTable: 'customers' });
  }
  return q;
}

const orderListSelect = 'id, number, status, provider, payment_method, total_cents, discount_cents, created_at, paid_at, recovery_sent_at, tracking, customer:customers!inner(name, email, phone), checkout:checkouts(name, slug), items:order_items(kind, name, price_cents, product:products(number))';

adminRouter.get('/orders', async (req, res) => {
  const f = orderListQuery.parse(req.query);
  const sel = f.q && !/^\d+$/.test(f.q) ? orderListSelect : orderListSelect.replace('customers!inner', 'customers');
  let { data, error, count } = await ordersQuery(f, sel).range((f.page - 1) * f.pageSize, f.page * f.pageSize - 1);
  // banco sem a coluna payment_method (SQL do cartão não rodado): tudo é Pix
  if (error && /payment_method/.test(error.message)) ({ data, error, count } = await ordersQuery(f, sel.replace(' payment_method,', '')).range((f.page - 1) * f.pageSize, f.page * f.pageSize - 1));
  if (error) throw new HttpError(500, error.message);
  res.json({ data, total: count ?? 0, page: f.page, pageSize: f.pageSize });
});

adminRouter.get('/orders/export.csv', async (req, res) => {
  const f = orderListQuery.parse(req.query);
  const sel = f.q && !/^\d+$/.test(f.q) ? orderListSelect : orderListSelect.replace('customers!inner', 'customers');
  let { data, error } = await ordersQuery(f, sel, false).limit(5000);
  if (error && /payment_method/.test(error.message)) ({ data, error } = await ordersQuery(f, sel.replace(' payment_method,', ''), false).limit(5000));
  if (error) throw new HttpError(500, error.message);
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = (data as any[]).map((o) =>
    [o.number, o.created_at, o.status, o.payment_method === 'card' ? 'Cartão' : 'Pix', o.provider, (o.total_cents / 100).toFixed(2).replace('.', ','), o.items.map((i: any) => `${i.product?.number ? `#${i.product.number} ` : ''}${i.name}`).join(' + '), o.customer?.name, o.customer?.email, o.customer?.phone, o.checkout?.name, o.tracking?.utm_source, o.tracking?.utm_campaign, o.paid_at]
      .map(esc)
      .join(';'),
  );
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="pedidos.csv"');
  res.send('﻿' + ['Pedido;Data;Status;Pagamento;Gateway;Total;Produtos (ID);Cliente;Email;Telefone;Checkout;utm_source;utm_campaign;Pago em', ...rows].join('\n'));
});

adminRouter.get('/orders/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const order: any = must(
    await supabase
      .from('orders')
      .select('*, customer:customers(*), checkout:checkouts(name, slug), coupon:coupons(code), items:order_items(*, product:products(number))')
      .eq('id', id)
      .maybeSingle(),
  );
  const [logs, events] = await Promise.all([
    supabase.from('integration_logs').select('*').eq('order_id', id).order('created_at', { ascending: false }).limit(50),
    supabase.from('events').select('*').eq('order_id', id).order('created_at', { ascending: false }).limit(50),
  ]);
  const { data: invoice } = await supabase.from('invoices').select('type, status, number, message, amount_cents, attempts, created_at, updated_at, provider_id').eq('order_id', id).maybeSingle();
  res.json({ ...order, invoice: invoice ?? null, logs: logs.data ?? [], events: events.data ?? [] });
});

adminRouter.post('/orders/:id/sync', async (req, res) => {
  res.json({ result: await syncOrderWithProvider(uuid.parse(req.params.id)) });
});
adminRouter.post('/orders/:id/resend-delivery', async (req, res) => {
  await resendDelivery(uuid.parse(req.params.id));
  res.json({ ok: true });
});
/** Recuperação manual por e-mail (ícone ao lado do status, só pedidos pendentes). */
// Recuperação manual (botão em Vendas): e-mail + WhatsApp na hora. No WhatsApp conta como a próxima tentativa
// da sequência automática (ex.: o 1º já saiu → este é o 2º) e o próximo automático conta a partir deste.
adminRouter.post('/orders/:id/recovery-email', async (req, res) => {
  let id = uuid.parse(req.params.id);
  let { data: o }: any = await supabase
    .from('orders')
    .select(`${RECOVERY_ORDER_SELECT}, payment_method`)
    .eq('id', id)
    .maybeSingle();
  if (!o) throw new HttpError(404, 'Pedido não encontrado');
  // Pix que falhou ao gerar (ex.: gateway fora do ar): gera um Pix novo com os mesmos itens e manda ESSE para o cliente
  let regenerated = '';
  if (o.status === 'failed' && o.payment_method !== 'card') {
    const { token } = await renewOrder(o.public_token);
    const { data: fresh }: any = await supabase.from('orders').select(`${RECOVERY_ORDER_SELECT}, payment_method, number`).eq('public_token', token).maybeSingle();
    if (!fresh || fresh.status === 'failed') throw new HttpError(502, 'Não foi possível gerar o novo Pix agora. Tente de novo em alguns minutos.');
    if (fresh.status === 'paid') throw new HttpError(400, 'Este cliente já pagou essa compra em outro pedido.');
    o = fresh;
    id = fresh.id;
    regenerated = `Pix novo gerado (pedido ${productCode(fresh.number)}) · `;
  }
  if (o.status !== 'pending' && o.status !== 'expired') throw new HttpError(400, 'Só pedidos pendentes ou com Pix que falhou recebem recuperação');

  // e-mail e WhatsApp AO MESMO TEMPO, com tempo máximo de resposta: o botão não fica rodando; o que ainda não
  // terminou continua em segundo plano e sai em instantes
  const LIMIT = 20_000;
  const late = <T,>(p: Promise<T>, fallback: T) => Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), LIMIT))]);
  const emailJob = (async (): Promise<{ ok: boolean; text: string }> => {
    if (!mailConfig().configured) return { ok: false, text: 'e-mail: SMTP não configurado' };
    if (!o.customer?.email || !o.checkout) return { ok: false, text: 'e-mail: pedido sem e-mail do cliente' };
    if (await sendRecoveryForOrder(o)) return { ok: true, text: `e-mail enviado para ${o.customer.email}` };
    // mostra o motivo real (ex.: senha do SMTP recusada, limite do servidor, cliente descadastrado)
    const { data: last } = await supabase.from('integration_logs').select('message').eq('order_id', id).eq('integration', 'email').eq('event', 'recovery').order('created_at', { ascending: false }).limit(1).maybeSingle();
    const why = String((last as any)?.message ?? '');
    const hint = /auth|535|credentials|password|login/i.test(why) ? ' (confira usuário e senha do SMTP)' : /ratelimit|4\.7\.1/i.test(why) ? ' (limite por hora da Hostinger: tente de novo em alguns minutos)' : /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timeout/i.test(why) ? ' (confira servidor e porta do SMTP)' : '';
    return { ok: false, text: `e-mail não enviado${why ? `: ${why}` : ''}${hint}` };
  })().catch((e) => ({ ok: false, text: `e-mail não enviado: ${String(e?.message ?? e)}` }));
  const waJob = sendWhatsAppRecoveryNow(id).catch((e) => ({ ok: false, message: String(e?.message ?? e) }));
  const [email, wa] = await Promise.all([
    late(emailJob, { ok: true, text: 'e-mail sendo enviado (sai em instantes)' }),
    late(waJob, { ok: true, message: 'sendo enviado (sai em instantes)' }),
  ]);
  const waText = wa.ok ? `WhatsApp enviado (${wa.message})` : `WhatsApp não enviado: ${wa.message}`;

  const ok = email.ok || wa.ok;
  let sentAt: string | null = null;
  if (ok) {
    sentAt = new Date().toISOString();
    await supabase.from('orders').update({ recovery_sent_at: sentAt }).eq('id', id);
  }
  res.json({ ok, message: `${regenerated}${email.ok ? 'Recuperação enviada: ' : ''}${email.text} · ${waText}`, sent_at: sentAt, email: email.ok, whatsapp: wa.ok });
});

// ------------------------------------------------------------------ nota fiscal do pedido (Spedy)
adminRouter.post('/orders/:id/invoice', async (req, res) => {
  res.json(await emitInvoice(uuid.parse(req.params.id), { retry: true, manual: true }));
});
adminRouter.post('/orders/:id/invoice/refresh', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { data } = await supabase.from('invoices').select('type, provider_id').eq('order_id', id).maybeSingle();
  if (!(data as any)?.provider_id) throw new HttpError(400, 'Nota ainda não foi criada na Spedy');
  const st = await refreshInvoice(id, (data as any).type, (data as any).provider_id);
  res.json({ ok: Boolean(st), message: st ? `Status atualizado: ${({ issued: 'emitida', processing: 'em processamento', error: 'com erro', canceled: 'cancelada' } as any)[st]}` : 'Não foi possível consultar a Spedy' });
});
adminRouter.get('/orders/:id/invoice/:kind', async (req, res) => {
  const kind = z.enum(['pdf', 'xml']).parse(req.params.kind);
  const f = await invoiceFile(uuid.parse(req.params.id), kind);
  if (!f) throw new HttpError(404, 'Arquivo da nota ainda não disponível');
  res.setHeader('Content-Type', f.type);
  res.setHeader('Content-Disposition', `attachment; filename="nota-fiscal.${kind}"`);
  res.send(f.body);
});

// configuração da Spedy (somente o dono: rota em /integrations)
adminRouter.get('/integrations/invoices', async (_req, res) => {
  const s = await getInvoiceSettings();
  res.json({ ...s, apiKey: '', apiKey_hint: gwMask(s.apiKey), has_apiKey: Boolean(s.apiKey) });
});
adminRouter.put('/integrations/invoices', async (req, res) => {
  try {
    await saveInvoiceSettings(req.body);
  } catch (e: any) {
    if (e?.status === 400) throw new HttpError(400, e.message);
    throw e;
  }
  res.json({ ok: true });
});
adminRouter.post('/integrations/invoices/test', async (req, res) => res.json(await testSpedy(req.body ?? {})));
adminRouter.get('/integrations/invoices/list', async (_req, res) => {
  const { data, error } = await supabase.from('invoices').select('order_id, type, status, number, message, amount_cents, updated_at, order:orders(number, customer:customers(name))').order('created_at', { ascending: false }).limit(30);
  if (error) throw new HttpError(500, error.message);
  res.json(data ?? []);
});

/**
 * Exclui uma cobrança (ex.: testes) e tudo que é dela: itens, eventos de conversão, logs e nota.
 * Somente o dono. A cobrança no gateway (Pix) não é afetada: se alguém pagar depois, o webhook é ignorado.
 */
adminRouter.delete('/orders/:id', requireOwner, async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { data: o } = await supabase.from('orders').select('id, status, coupon_id').eq('id', id).maybeSingle();
  if (!o) throw new HttpError(404, 'Pedido não encontrado');
  const { error } = await supabase.from('orders').delete().eq('id', id);
  if (error) throw new HttpError(500, error.message);
  // devolve o uso do cupom se a venda excluída era paga
  if ((o as any).status === 'paid' && (o as any).coupon_id) {
    const { data: c } = await supabase.from('coupons').select('used_count').eq('id', (o as any).coupon_id).maybeSingle();
    if (c) await supabase.from('coupons').update({ used_count: Math.max(0, ((c as any).used_count ?? 1) - 1) }).eq('id', (o as any).coupon_id);
  }
  clearCheckoutCache();
  res.status(204).end();
});

adminRouter.post('/orders/:id/refund', async (req, res) => {
  // Marca como reembolsado no sistema (o estorno do PIX é feito no painel do gateway)
  const id = uuid.parse(req.params.id);
  const { data } = await supabase.from('orders').update({ status: 'refunded' }).eq('id', id).eq('status', 'paid').select('id');
  if (!data?.length) throw new HttpError(400, 'Só pedidos pagos podem ser marcados como reembolsados');
  await recordRefund(id); // livro-razão: estorno (e devolução da comissão, se a política mandar)
  void dispatchTracking(id, 'sale.refunded');
  res.json({ ok: true });
});
/** Reembolso de verdade: devolve o dinheiro no gateway da venda e marca o pedido. Só o dono da conta. */
adminRouter.post('/orders/:id/refund-gateway', requireOwner, async (req, res) => {
  const id = uuid.parse(req.params.id);
  const b = z.object({ reason: z.string().trim().max(140).optional().nullable() }).parse(req.body ?? {});
  const { refundOrder } = await import('../services/refunds.js');
  const r = await refundOrder(id, { reason: b.reason });
  await audit(req, 'order.refund', id, { gateway: r.gateway, status: r.status, reason: b.reason ?? null });
  res.json(r);
});
adminRouter.post('/orders/:id/resend-tracking', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { data } = await supabase.from('orders').select('status').eq('id', id).maybeSingle();
  if (!data) throw new HttpError(404, 'Pedido não encontrado');
  const map: Record<string, any> = { paid: 'sale.approved', pending: 'sale.pending', refunded: 'sale.refunded', expired: 'sale.canceled', canceled: 'sale.canceled' };
  if (!map[data.status]) throw new HttpError(400, 'Status sem evento correspondente');
  await dispatchTracking(id, map[data.status]);
  res.json({ ok: true });
});

// ------------------------------------------------------------------ clientes
adminRouter.get('/customers', async (req, res) => {
  const q = z.object({ q: z.string().trim().max(100).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
  const pageSize = 30;
  // clientes são da plataforma; cada produtor vê só quem fez pedido nos checkouts dele
  let query = supabase
    .from('customers')
    .select(req.orgId ? 'id, name, email, phone, document, created_at, orders!inner(status, total_cents, created_at, org_id)' : 'id, name, email, phone, document, created_at, orders(status, total_cents, created_at)', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range((q.page - 1) * pageSize, q.page * pageSize - 1);
  if (req.orgId) query = query.eq('orders.org_id', req.orgId);
  if (q.q) {
    const t = q.q.replace(/[%,()]/g, '');
    query = query.or(`email.ilike.%${t}%,name.ilike.%${t}%,phone.ilike.%${t}%`);
  }
  const { data, error, count } = await query;
  if (error) throw new HttpError(500, error.message);
  res.json({
    data: (data as any[]).map(({ orders, document, ...c }) => ({
      ...c,
      document: document ? `***${String(document).slice(-4)}` : null,
      orders_count: orders.length,
      paid_count: orders.filter((o: any) => o.status === 'paid').length,
      total_spent_cents: orders.filter((o: any) => o.status === 'paid').reduce((s: number, o: any) => s + o.total_cents, 0),
      last_order_at: orders.map((o: any) => o.created_at).sort().at(-1) ?? null,
    })),
    total: count ?? 0,
    page: q.page,
    pageSize,
  });
});

// ------------------------------------------------------------------ financeiro do produtor (e da Prime, com taxas R$ 0,00)
adminRouter.get('/finance', async (req, res) => {
  const q = z.object({ from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional() }).parse(req.query);
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 86400_000);
  if (!req.orgId) return res.json({ enabled: false });
  const [{ data: orders }, { data: ledger }, { data: org }] = await Promise.all([
    supabase.from('orders').select('status, total_cents, platform_fee_cents, created_at, paid_at').gte('created_at', from.toISOString()).lt('created_at', to.toISOString()).limit(50_000),
    rawDb.from('ledger_entries').select('type, amount_cents, created_at, order_id').eq('org_id', req.orgId).order('created_at', { ascending: false }).limit(50_000),
    rawDb.from('organizations').select('is_platform_owner, split_enabled, pix_provider').eq('id', req.orgId).maybeSingle(),
  ]);
  const os = (orders ?? []) as any[];
  const all = (ledger ?? []) as any[];
  const inPeriod = all.filter((l) => l.created_at >= from.toISOString() && l.created_at < to.toISOString());
  const t = (rows: any[], type: string) => rows.filter((l) => l.type === type).reduce((s, l) => s + l.amount_cents, 0);
  const gross = t(inPeriod, 'sale');
  const fees = -t(inPeriod, 'platform_fee') - t(inPeriod, 'fee_reversal');
  const refunds = -t(inPeriod, 'refund');
  const chargebacks = -t(inPeriod, 'chargeback');
  res.json({
    enabled: true,
    period: { from, to },
    owner: Boolean((org as any)?.is_platform_owner), // Prime: isenta de taxas da plataforma
    split_enabled: Boolean((org as any)?.split_enabled || (org as any)?.is_platform_owner),
    gateway: (org as any)?.pix_provider ?? null,
    gross_cents: gross,
    approved_count: inPeriod.filter((l) => l.type === 'sale').length,
    pending_cents: os.filter((o) => o.status === 'pending').reduce((s, o) => s + o.total_cents, 0),
    pending_count: os.filter((o) => o.status === 'pending').length,
    platform_fees_cents: fees,
    refunds_cents: refunds,
    chargebacks_cents: chargebacks,
    net_estimated_cents: gross - fees - refunds - chargebacks, // antes das tarifas do gateway (conforme contrato)
    net_total_cents: all.reduce((s, l) => s + l.amount_cents, 0), // acumulado desde o início (o dinheiro cai direto na sua conta pelo split)
    entries: all.slice(0, 50),
  });
});

// ------------------------------------------------------------------ dashboard
const TZ = 'America/Sao_Paulo';
const hourFmt = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' });
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * Faturamento total da empresa (cartão da dashboard): histórico de antes do checkout (loja antiga, listas,
 * só totais por mês na tabela revenue_history) + tudo o que já foi aprovado no checkout, desde o início.
 * Só para a organização proprietária (os outros produtores não têm histórico importado).
 */
adminRouter.get('/dashboard/total', async (req, res) => {
  const owner = await ownerOrgId();
  if (owner && req.orgId !== owner) return res.json({ enabled: false });
  const { data: hist, error } = await supabase.from('revenue_history').select('month, source, orders, gross_cents, estimated').order('month').limit(5000);
  if (error) throw new HttpError(500, error.message);
  // pedidos aprovados no checkout, de 1.000 em 1.000 (o banco devolve no máximo 1.000 por consulta)
  const paid: { paid_at: string | null; created_at: string; total_cents: number }[] = [];
  for (let from = 0; ; from += 1000) {
    const r = await supabase.from('orders').select('paid_at, created_at, total_cents').eq('status', 'paid').order('created_at').range(from, from + 999);
    if (r.error) throw new HttpError(500, r.error.message);
    paid.push(...((r.data ?? []) as any[]));
    if ((r.data ?? []).length < 1000) break;
  }
  const CHECKOUT = 'Checkout próprio';
  const sources = new Map<string, { source: string; orders: number; gross_cents: number; estimated: boolean }>();
  const months = new Map<string, { month: string; history_cents: number; checkout_cents: number }>();
  const monthRow = (m: string) => months.get(m) ?? (months.set(m, { month: m, history_cents: 0, checkout_cents: 0 }), months.get(m)!);
  for (const h of (hist ?? []) as any[]) {
    const s = sources.get(h.source) ?? { source: h.source, orders: 0, gross_cents: 0, estimated: false };
    s.orders += h.orders;
    s.gross_cents += Number(h.gross_cents);
    s.estimated ||= Boolean(h.estimated);
    sources.set(h.source, s);
    monthRow(String(h.month).slice(0, 7)).history_cents += Number(h.gross_cents);
  }
  const own = { source: CHECKOUT, orders: paid.length, gross_cents: 0, estimated: false };
  for (const o of paid) {
    own.gross_cents += o.total_cents;
    monthRow(dayFmt.format(new Date(o.paid_at ?? o.created_at)).slice(0, 7)).checkout_cents += o.total_cents;
  }
  const list = [...[...sources.values()].sort((a, b) => b.gross_cents - a.gross_cents), own];
  res.json({
    enabled: true,
    total_cents: list.reduce((s, x) => s + x.gross_cents, 0),
    orders: list.reduce((s, x) => s + x.orders, 0),
    estimated: list.some((x) => x.estimated),
    sources: list,
    months: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)),
  });
});

adminRouter.get('/dashboard', async (req, res) => {
  const q = z
    .object({
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(),
      days: z.coerce.number().int().min(1).max(365).optional(),
      product_id: uuid.optional(),
    })
    .parse(req.query);
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - (q.days ?? 30) * 86400000);
  if (to.getTime() - from.getTime() > 366 * 86400000) throw new HttpError(400, 'Período máximo: 1 ano');

  const [ordersRes, productsRes] = await Promise.all([
    supabase
      .from('orders')
      .select('id, status, total_cents, provider, created_at, paid_at, recovery_sent_at, checkout_id, tracking, items:order_items(kind, product_id, name, price_cents, product:products(number))')
      .gte('created_at', from.toISOString())
      .lt('created_at', to.toISOString())
      .limit(50000),
    supabase.from('products').select('id, name, number, checkouts(id)').order('created_at', { ascending: false }),
  ]);
  if (ordersRes.error) throw new HttpError(500, ordersRes.error.message);

  const products = (productsRes.data ?? []) as any[];
  const checkoutIds = q.product_id ? new Set((products.find((p) => p.id === q.product_id)?.checkouts ?? []).map((c: any) => c.id)) : null;
  const orders = ((ordersRes.data ?? []) as any[]).filter((o) => !q.product_id || o.items.some((i: any) => i.kind === 'main' && i.product_id === q.product_id));
  // contagem feita no banco (antes baixava até 200 mil linhas de eventos para contar no servidor)
  const countEvents = async (type: string) => {
    if (checkoutIds && checkoutIds.size === 0) return 0;
    let q = supabase.from('events').select('id', { count: 'exact', head: true }).eq('type', type).gte('created_at', from.toISOString()).lt('created_at', to.toISOString());
    if (checkoutIds) q = q.in('checkout_id', [...checkoutIds] as string[]);
    const { count } = await q;
    return count ?? 0;
  };
  const [pageViews, initiatedCount] = await Promise.all([countEvents('page_view'), countEvents('initiate_checkout')]);
  // upsell aceito na oferta logo após a compra (1 clique): o pedido novo fica marcado no evento upsell_accepted
  const { data: acceptedRows } = await supabase.from('events').select('order_id').eq('type', 'upsell_accepted').gte('created_at', from.toISOString()).lt('created_at', to.toISOString()).limit(50000);
  const acceptedIds = new Set(((acceptedRows ?? []) as any[]).map((r) => r.order_id).filter(Boolean));

  const paid = orders.filter((o) => o.status === 'paid');
  const pending = orders.filter((o) => o.status === 'pending');
  const sum = (arr: any[]) => arr.reduce((s, o) => s + o.total_cents, 0);
  const bumpItems = paid.flatMap((o) => o.items.filter((i: any) => i.kind === 'bump'));
  const recovered = paid.filter((o) => o.recovery_sent_at && o.paid_at && new Date(o.paid_at) > new Date(o.recovery_sent_at));
  const initiated = initiatedCount;

  const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, paid: 0, revenue_cents: 0 }));
  const daily = new Map<string, { day: string; paid: number; revenue_cents: number }>();
  for (const o of paid) {
    const at = new Date(o.paid_at ?? o.created_at);
    const h = Number(hourFmt.format(at)) % 24;
    hourly[h].paid++;
    hourly[h].revenue_cents += o.total_cents;
    const d = dayFmt.format(at);
    const row = daily.get(d) ?? { day: d, paid: 0, revenue_cents: 0 };
    row.paid++;
    row.revenue_cents += o.total_cents;
    daily.set(d, row);
  }
  const methodLabel: Record<string, string> = { woovi: 'Pix · Woovi', efi: 'Pix · Efí', stripe: 'Cartão internacional · Stripe' };
  const methods = ['woovi', 'efi', 'stripe'].map((p) => {
    const list = paid.filter((o) => o.provider === p);
    return { method: p, label: methodLabel[p], count: list.length, revenue_cents: sum(list) };
  });

  const top = new Map<string, { name: string; kind: string; number: number | null; count: number; revenue_cents: number }>();
  for (const it of paid.flatMap((o) => o.items)) {
    const k = `${it.kind}:${it.product_id ?? it.name}`;
    const t = top.get(k) ?? { name: it.name, kind: it.kind, number: it.product?.number ?? null, count: 0, revenue_cents: 0 };
    t.count++;
    t.revenue_cents += it.price_cents;
    top.set(k, t);
  }

  // upsell: de onde veio cada pedido (WhatsApp tem prioridade: o link do áudio também abre a página de vendas)
  const UPSELL_SOURCES = [
    { key: 'whatsapp', label: 'Áudio no WhatsApp' },
    { key: 'page', label: 'Página de vendas' },
    { key: 'oneclick', label: 'Oferta pós-compra' },
  ] as const;
  const upsellSource = (o: any): (typeof UPSELL_SOURCES)[number]['key'] | null => {
    const t = o.tracking ?? {};
    if (/^whatsapp_audio_(upsell|importados)$/.test(String(t.content_category ?? '')) || (t.utm_source === 'whatsapp' && /^upsell/.test(String(t.utm_campaign ?? '')))) return 'whatsapp';
    if (t.offer) return 'page';
    if (acceptedIds.has(o.id)) return 'oneclick';
    return null;
  };
  const upsellOrders = orders.filter((o) => upsellSource(o));
  const upsellPaid = upsellOrders.filter((o) => o.status === 'paid');
  const upsell = {
    paid_count: upsellPaid.length,
    paid_cents: sum(upsellPaid),
    orders_count: upsellOrders.length,
    sources: UPSELL_SOURCES.map((s) => {
      const all = upsellOrders.filter((o) => upsellSource(o) === s.key);
      const ok = all.filter((o) => o.status === 'paid');
      return { key: s.key, label: s.label, orders: all.length, paid: ok.length, revenue_cents: sum(ok) };
    }),
  };

  res.json({
    period: { from, to },
    upsell,
    products: products.map((p) => ({ id: p.id, name: p.name, number: p.number ?? null })),
    kpis: {
      paid_cents: sum(paid),
      paid_count: paid.length,
      pending_cents: sum(pending),
      pending_count: pending.length,
      orders_count: orders.length,
      initiated_count: initiated,
      page_views: pageViews,
      checkout_conversion: initiated ? paid.length / initiated : 0,
      pix_conversion: orders.length ? paid.length / orders.length : 0,
      bump_cents: bumpItems.reduce((s, i) => s + i.price_cents, 0),
      bump_count: bumpItems.length,
      recovered_cents: sum(recovered),
      recovered_count: recovered.length,
      avg_ticket_cents: paid.length ? Math.round(sum(paid) / paid.length) : 0,
    },
    hourly,
    daily: [...daily.values()].sort((a, b) => a.day.localeCompare(b.day)),
    methods,
    top_products: [...top.values()].sort((a, b) => b.revenue_cents - a.revenue_cents).slice(0, 8),
  });
});

/** Progresso da meta mensal (card da barra lateral). */
adminRouter.get('/progress', async (_req, res) => {
  const s = await getSettings();
  const now = new Date();
  const [y, m] = dayFmt.format(now).split('-').map(Number);
  const monthStart = new Date(Date.UTC(y, m - 1, 1, 3)); // 00:00 em São Paulo (UTC-3)
  const { data } = await supabase.from('orders').select('total_cents').eq('status', 'paid').gte('paid_at', monthStart.toISOString()).limit(100000);
  const month = (data ?? []).reduce((acc: number, o: any) => acc + o.total_cents, 0);
  res.json({ goal_cents: s.goal.monthlyCents, month_cents: month, updated_at: now.toISOString() });
});

// ------------------------------------------------------------------ integrações
adminRouter.get('/integrations', async (_req, res) => {
  const lastWebhooks = await supabase.from('webhook_logs').select('provider, status, error, reference, created_at').order('created_at', { ascending: false }).limit(20);
  const lastLogs = await supabase.from('integration_logs').select('integration, event, ok, http_status, message, created_at').order('created_at', { ascending: false }).limit(20);
  res.json({
    providers: providerStatus(),
    paytracking: { configured: (await allWebhooks()).some((w) => w.active), signed: (await allWebhooks()).some((w) => w.active && Boolean(w.secret)) },
    email: { configured: mailConfig().configured, from: mailConfig().from || null },
    webhooks: {
      woovi: `${env.PUBLIC_URL}/api/webhooks/woovi`,
      wooviSecretConfigured: Boolean(wooviConfig().webhookSecret),
      efi: `${env.PUBLIC_URL}/api/webhooks/efi`,
      efiSecretConfigured: Boolean(efiConfig().webhookSecret),
      efiSandbox: efiConfig().sandbox,
    },
    jobs: { enabled: env.JOBS_ENABLED },
    lastWebhooks: lastWebhooks.data ?? [],
    lastLogs: lastLogs.data ?? [],
  });
});

adminRouter.post('/integrations/paytracking/test', async (_req, res) => res.json(await testPayTracking()));

// ------------------------------------------------------------------ gateways (Efí / Woovi) configurados no painel
adminRouter.get('/gateways', async (_req, res) => {
  await refreshGateways(true);
  const w = wooviConfig();
  const e = efiConfig();
  const g = (await import('../services/gateways.js'));
  res.json({
    defaultProvider: g.globalProvider(),
    pixExpiresMinutes: g.pixExpiresMinutes(),
    card: g.cardConfig(),
    woovi: {
      configured: Boolean(w.appId),
      source: w.source,
      appId_hint: gwMask(w.appId),
      hasWebhookSecret: Boolean(w.webhookSecret),
      webhookUrl: `${env.PUBLIC_URL}/api/webhooks/woovi`,
    },
    efi: {
      configured: e.configured,
      clientId_hint: gwMask(e.clientId),
      hasClientSecret: Boolean(e.clientSecret),
      pixKey: e.pixKey, // chave Pix não é segredo (é o que o pagador vê)
      payeeCode: e.payeeCode, // identificador de conta (público: vai para o navegador no cartão)
      sandbox: e.sandbox,
      cert: e.pfx || e.certError ? { source: e.certSource, ...g.efiCertMeta() } : null,
      hasWebhookSecret: Boolean(e.webhookSecret),
      webhookUrl: `${env.PUBLIC_URL}/api/webhooks/efi`,
    },
    // cartão internacional: nunca devolve a chave nem o segredo do webhook, só se existem
    stripe: (() => {
      const st = stripeConfig();
      return {
        configured: st.configured,
        enabled: st.switchedOn,
        ready: st.enabled,
        key_hint: gwMask(st.secretKey),
        live: st.live,
        publishableKey: st.publishableKey || null,
        rates: st.rates,
        margin: st.margin,
        autoRates: st.autoRates,
        ratesAt: st.ratesAt,
        ratesSource: st.ratesSource,
        localRatesAt: st.localRatesAt,
        account: st.account,
        hasWebhook: Boolean(st.webhookSecret),
        webhookAt: st.webhookAt,
        webhookUrl: `${env.PUBLIC_URL}/api/webhooks/stripe`,
        wallets: st.wallets,
      };
    })(),
    // assinatura mensal nos order bumps marcados (Efí, conta Empresas com Pix Automático liberado)
    pixAuto: (() => {
      const a = g.pixAutoConfig();
      return { enabled: a.configured, ready: a.enabled, efiReady: a.efiReady, account: a.account, webhooksAt: a.webhooksAt };
    })(),
  });
});

/** Gateway global: um só gateway para todos os produtos (também grava em todos os checkouts). */
/** Validade real do Pix para todos os produtos (o cronômetro de 15 min da página é só visual). */
adminRouter.put('/gateways/pix-expiration', async (req, res) => {
  const { minutes } = z.object({ minutes: z.number().int().min(15, 'Mínimo de 15 minutos').max(1440, 'Máximo de 24 horas') }).parse(req.body);
  await patchGateways((g) => ({ ...g, pixExpiresMinutes: minutes }));
  const h = minutes / 60;
  res.json({ ok: true, message: `Pix válido por ${Number.isInteger(h) ? `${h} hora${h > 1 ? 's' : ''}` : `${minutes} minutos`} em todos os produtos (vale para os próximos Pix gerados)` });
});

/** Cartão de crédito: liga/desliga, gateway e parcelas (só o Super Admin). */
adminRouter.put('/gateways/pix-auto', async (req, res) => {
  const b = z.object({ enabled: z.boolean(), account: z.string().trim().max(20).regex(/^[\d-]*$/, 'Número da conta: só números').optional().default('') }).parse(req.body);
  if (b.enabled && !efiConfig().configured) throw new HttpError(400, 'Configure a Efí Pix (credenciais, chave Pix e certificado) antes de ligar o Pix Automático');
  await patchGateways((g) => ({ ...g, pixAuto: { ...g.pixAuto, enabled: b.enabled, account: b.account || undefined } }));
  clearCheckoutCache();
  res.json({ ok: true, message: b.enabled ? 'Pix Automático ligado: os order bumps marcados como assinatura passam a cobrar todo mês.' : 'Pix Automático desligado: os order bumps de assinatura voltam a ser compra única.' });
});
/** Testa o Pix Automático na Efí (só consultas) e mostra o último motivo de recusa registrado numa venda. */
adminRouter.post('/integrations/efi/pix-auto-check', async (_req, res) => {
  if (!efi.isConfigured()) throw new HttpError(400, 'Configure a Efí primeiro (Client ID, Client Secret, Chave Pix e certificado)');
  const steps = await efi.diagnoseAuto();
  const { data: last } = await supabase.from('events').select('data, created_at').eq('type', 'pix_auto_error').order('created_at', { ascending: false }).limit(1);
  const le: any = last?.[0] ?? null;
  // assinaturas ativas criadas DEPOIS da recusa: o problema já foi resolvido (a recusa é antiga)
  const { count: okAfter } = le ? await supabase.from('subscriptions').select('id', { count: 'exact', head: true }).eq('status', 'active').gt('created_at', le.created_at) : { count: 0 };
  res.json({ steps, lastError: le ? { error: String(le.data?.error ?? ''), at: le.created_at, okAfter: okAfter ?? 0 } : null });
});
adminRouter.post('/integrations/efi/register-auto-webhooks', async (_req, res) => {
  if (!efi.isConfigured()) throw new HttpError(400, 'Configure a Efí primeiro (Client ID, Client Secret, Chave Pix e certificado)');
  let secret = efiConfig().webhookSecret;
  if (!secret) {
    secret = randomSecret();
    await patchGateways((g) => ({ ...g, efi: { ...g.efi, webhookSecret: secret } }));
  }
  const url = `${env.PUBLIC_URL}/api/webhooks/efi-auto?hmac=${encodeURIComponent(secret)}&ignorar=`;
  await efi.registerAutoWebhooks(url, url);
  await patchGateways((g) => ({ ...g, pixAuto: { ...g.pixAuto, webhooksAt: new Date().toISOString() } }));
  res.json({ ok: true, message: 'Avisos do Pix Automático registrados na Efí (autorizações e mensalidades)' });
});

// ---------------------------------------------------------------- Clube: planos (fundador, padrão...). O preço fica travado em cada assinatura.
const planSchema = z.object({
  name: z.string().trim().min(2, 'Nome do plano').max(60),
  price_cents: z.number().int().min(100, 'Mensalidade mínima de R$ 1,00'),
});
const clubTableError = (e: { message: string } | null) => (e && /club_plans|does not exist|schema cache/i.test(e.message) ? new HttpError(503, 'Rode no Supabase o SQL do Clube (20261118000000_club_base.sql)') : e ? new HttpError(500, e.message) : null);
adminRouter.get('/club/plans', async (req, res) => {
  const productId = uuid.parse(req.query.product_id);
  const { data, error } = await supabase.from('club_plans').select('*').eq('product_id', productId).order('created_at', { ascending: true });
  const err = clubTableError(error);
  if (err) throw err;
  // quantos assinantes ativos em cada plano (o preço deles não muda)
  const { data: subs } = await supabase.from('subscriptions').select('plan_id, status').in('status', ['active', 'past_due']);
  const count = new Map<string, number>();
  for (const s2 of (subs ?? []) as any[]) if (s2.plan_id) count.set(s2.plan_id, (count.get(s2.plan_id) ?? 0) + 1);
  res.json(((data ?? []) as any[]).map((p) => ({ ...p, active_subscribers: count.get(p.id) ?? 0 })));
});
adminRouter.post('/club/plans', async (req, res) => {
  const b = planSchema.extend({ product_id: uuid, on_sale: z.boolean().default(false) }).parse(req.body);
  const { data: prod } = await supabase.from('products').select('id, club').eq('id', b.product_id).maybeSingle();
  if (!(prod as any)?.club) throw new HttpError(400, 'Marque o produto como Clube (área de membros recorrente) antes de criar planos');
  if (b.on_sale) await supabase.from('club_plans').update({ on_sale: false }).eq('product_id', b.product_id);
  const { data, error } = await supabase.from('club_plans').insert(b).select('*').single();
  const err = clubTableError(error);
  if (err) throw err;
  clearCheckoutCache();
  res.status(201).json(data);
});
adminRouter.put('/club/plans/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const b = planSchema.partial().parse(req.body);
  const row = must(await supabase.from('club_plans').update(b).eq('id', id).select('*').single());
  clearCheckoutCache();
  res.json(row);
});
/** Plano à venda: o checkout do Clube passa a cobrar este preço de quem assinar daqui em diante. */
adminRouter.post('/club/plans/:id/on-sale', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const plan = must(await supabase.from('club_plans').select('id, product_id, name, price_cents').eq('id', id).maybeSingle(), 'Plano não encontrado') as any;
  await supabase.from('club_plans').update({ on_sale: false }).eq('product_id', plan.product_id);
  must(await supabase.from('club_plans').update({ on_sale: true }).eq('id', id).select('id').single());
  clearCheckoutCache();
  res.json({ ok: true, message: `Plano "${plan.name}" à venda: novos assinantes pagam ${(plan.price_cents / 100).toFixed(2).replace('.', ',')}/mês. Quem já assina continua no preço dele.` });
});
adminRouter.delete('/club/plans/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { error } = await supabase.from('club_plans').delete().eq('id', id);
  if (error) throw new HttpError(409, error.message);
  clearCheckoutCache();
  res.status(204).end();
});

// ---------------------------------------------------------------- assinaturas (Pix Automático)
adminRouter.get('/subscriptions', async (req, res) => {
  const status = z.enum(['all', 'pending', 'active', 'past_due', 'expired', 'canceled']).default('all').parse(req.query.status ?? 'all');
  let q = supabase.from('subscriptions').select('*, customer:customers(name, email, phone), origin:orders!subscriptions_origin_order_id_fkey(number, public_token)').order('created_at', { ascending: false }).limit(300);
  if (status !== 'all') q = q.eq('status', status);
  const { data, error } = await q;
  if (error) {
    if (/subscriptions/.test(error.message)) throw new HttpError(503, 'Rode no Supabase o SQL das assinaturas (20261114000000_subscriptions.sql)');
    throw new HttpError(500, error.message);
  }
  const rows = (data ?? []) as any[];
  const { data: paid } = rows.length ? await supabase.from('orders').select('subscription_id, total_cents').in('subscription_id', rows.map((r) => r.id)).eq('status', 'paid') : { data: [] as any[] };
  const totals = new Map<string, { n: number; cents: number }>();
  for (const o of (paid ?? []) as any[]) {
    const t = totals.get(o.subscription_id) ?? { n: 0, cents: 0 };
    totals.set(o.subscription_id, { n: t.n + 1, cents: t.cents + o.total_cents });
  }
  res.json(
    rows.map((r) => ({
      id: r.id,
      status: r.status,
      price_cents: r.price_cents,
      items: r.items,
      customer: r.customer,
      origin: r.origin,
      rec_status: r.rec_status,
      auto: r.rec_status === 'APROVADA',
      paid_until: r.paid_until,
      next_due: r.next_due,
      cobr_status: r.cobr_status,
      canceled_at: r.canceled_at,
      created_at: r.created_at,
      plan_name: r.plan_name ?? null,
      method: r.method ?? 'pix_automatico',
      started_at: r.started_at ?? null,
      cancel_reason: r.cancel_reason ?? null,
      canceled_by: r.canceled_by ?? null,
      payments: totals.get(r.id)?.n ?? 0,
      received_cents: totals.get(r.id)?.cents ?? 0,
      renew_url: renewUrl(r.id),
    })),
  );
});
adminRouter.post('/subscriptions/:id/cancel', async (req, res) => {
  const id = uuid.parse(req.params.id);
  await cancelSubscription(id, { by: 'admin' });
  res.json({ ok: true, message: 'Assinatura cancelada: os débitos param e o acesso segue até o fim do mês já pago' });
});

adminRouter.put('/gateways/card', async (req, res) => {
  const b = z.object({ enabled: z.boolean(), provider: z.enum(['woovi', 'efi']).default('woovi'), maxInstallments: z.number().int().min(1).max(12).default(1) }).parse(req.body);
  if (b.enabled && b.provider === 'woovi' && !wooviConfig().appId) throw new HttpError(400, 'Configure a Woovi (AppID) antes de ligar o cartão');
  if (b.enabled && b.provider === 'efi') {
    const e = efiConfig();
    if (!e.clientId || !e.clientSecret) throw new HttpError(400, 'Configure a Efí (Client ID e Client Secret) antes de ligar o cartão');
    if (!e.payeeCode) throw new HttpError(400, 'Informe o Identificador de conta da Efí (API → Introdução → Identificador de conta)');
  }
  await patchGateways((g) => ({ ...g, card: b }));
  clearCheckoutCache();
  res.json({ ok: true, message: b.enabled ? `Cartão ligado pela ${b.provider === 'efi' ? 'Efí' : 'Woovi'}${b.maxInstallments > 1 ? ` em até ${b.maxInstallments}x` : ''}.` : 'Cartão desligado' });
});

adminRouter.put('/gateways/default', async (req, res) => {
  const b = z.object({ provider: z.enum(['woovi', 'efi']).nullable() }).parse(req.body);
  if (b.provider && !(b.provider === 'woovi' ? woovi : efi).isConfigured())
    throw new HttpError(400, `Configure a ${b.provider === 'woovi' ? 'Woovi' : 'Efí Bank'} antes de usá-la em todos os produtos`);
  await patchGateways((g) => ({ ...g, defaultProvider: b.provider }));
  let updated = 0;
  if (b.provider) {
    const { data, error } = await supabase.from('checkouts').update({ provider: b.provider }).neq('provider', b.provider).select('id');
    if (error) throw new HttpError(500, error.message);
    updated = data?.length ?? 0;
  }
  res.json({
    ok: true,
    message: b.provider
      ? `Todos os produtos agora recebem pelo ${b.provider === 'woovi' ? 'Woovi' : 'Efí Bank'}${updated ? ` (${updated} checkout${updated > 1 ? 's' : ''} atualizado${updated > 1 ? 's' : ''})` : ''}`
      : 'Cada checkout volta a usar o gateway escolhido nele',
  });
});

/** Cria o webhook na Stripe (sem passo manual lá) e guarda o segredo só no servidor. */
async function setupStripeWebhook() {
  const w = await stripe.registerWebhook();
  await patchGateways((g) => ({ ...g, stripe: { ...g.stripe, webhookId: w.id, webhookSecret: w.secret, webhookAt: new Date().toISOString() } }));
  return w;
}

/** Apple Pay / Google Pay: cadastra o domínio do checkout na Stripe e guarda o status (nada secreto). */
async function setupStripeWallets() {
  const w = await stripe.registerWalletDomain();
  await patchGateways((g) => ({ ...g, stripe: { ...g.stripe, wallets: { ...w, at: new Date().toISOString() } } }));
  return w;
}
const walletMsg = (w: { applePay: string; googlePay: string; error?: string | null }) =>
  w.applePay === 'active'
    ? `Apple Pay${w.googlePay === 'active' ? ' e Google Pay' : ''} ativo no checkout.`
    : `Apple Pay ainda não ativo${w.error ? ` (${w.error})` : ''}. Confira se o Apple Pay está ligado na Stripe (Configurações → Formas de pagamento).`;

/**
 * Stripe: salva a chave secreta (conferida na Stripe antes de salvar), a moeda e liga/desliga.
 * Chave nova → lê a conta e cria o webhook sozinho.
 */
adminRouter.put('/gateways/stripe', async (req, res) => {
  const b = z
    .object({
      secretKey: z.string().trim().max(300).optional(),
      // chave publicável (checkout transparente); '' = remove e volta para a página da Stripe
      publishableKey: z.string().trim().max(300).optional(),
      enabled: z.boolean().optional(),
      // cotação manual (quantos reais vale 1 US$/€), margem % e atualização automática pelo Banco Central
      rates: z.object({ usd: z.number().positive().max(100).nullable().optional(), eur: z.number().positive().max(100).nullable().optional() }).optional(),
      margin: z.number().min(0).max(50).optional(),
      autoRates: z.boolean().optional(),
    })
    .parse(req.body);
  const key = b.secretKey || '';
  if (key && !/^(sk|rk)_(live|test)_[A-Za-z0-9]{10,}$/.test(key)) throw new HttpError(400, 'Cole a chave secreta da Stripe (começa com sk_live_ ou sk_test_). A chave publicável (pk_) não serve aqui.');
  const account = key ? await stripe.readAccount(key) : null; // chave errada para aqui (nada é salvo)
  const cur = stripeConfig();
  const enabled = b.enabled ?? cur.switchedOn;
  const pk = b.publishableKey;
  if (pk && !/^pk_(live|test)_[A-Za-z0-9]{10,}$/.test(pk)) throw new HttpError(400, 'A chave publicável da Stripe começa com pk_live_ ou pk_test_');
  const secretNow = key || cur.secretKey;
  if (pk && secretNow && pk.includes('_live_') !== secretNow.includes('_live_')) throw new HttpError(400, 'A chave publicável e a chave secreta precisam ser do mesmo modo (as duas de produção ou as duas de teste)');
  if (enabled && !key && !cur.configured) throw new HttpError(400, 'Cole a chave secreta da Stripe antes de ligar');
  // cotação digitada à mão: vale até a próxima atualização automática (se ligada)
  const ratesChanged = b.rates && (b.rates.usd !== undefined || b.rates.eur !== undefined) && (b.rates.usd !== cur.rates.usd || b.rates.eur !== cur.rates.eur);
  await patchGateways((g) => ({
    ...g,
    stripe: {
      ...g.stripe,
      ...(key ? { secretKey: key, account: { ...account!, live: key.includes('_live_') }, webhookId: undefined, webhookSecret: undefined, webhookAt: undefined, wallets: undefined } : {}),
      enabled,
      ...(b.rates ? { rates: { ...(g.stripe?.rates ?? {}), usd: b.rates.usd === undefined ? cur.rates.usd : b.rates.usd, eur: b.rates.eur === undefined ? cur.rates.eur : b.rates.eur } } : {}), // moedas locais ficam
      ...(ratesChanged ? { ratesAt: new Date().toISOString(), ratesSource: 'manual' as const } : {}),
      ...(b.margin !== undefined ? { margin: b.margin } : {}),
      ...(pk !== undefined ? { publishableKey: pk || undefined } : {}),
      ...(b.autoRates !== undefined ? { autoRates: b.autoRates } : {}),
      currency: undefined,
      rate: undefined,
    },
  }));
  clearCheckoutCache();
  let webhook = '';
  // chave nova ou checkout transparente ligado agora: (re)cria o webhook com os avisos da cobrança direta
  if (key || (pk && pk !== cur.publishableKey && cur.configured)) {
    try {
      await setupStripeWebhook();
      webhook = ' Webhook criado na Stripe.';
    } catch (e: any) {
      webhook = ` Não consegui criar o webhook (${String(e?.message ?? e).slice(0, 160)}). Toque em "Configurar webhook".`;
    }
  }
  // checkout transparente ligado (ou chave nova): cadastra o domínio para Apple Pay / Google Pay
  let wallets = '';
  if (stripeConfig().publishableKey && (key || (pk && pk !== cur.publishableKey))) {
    try {
      wallets = ` ${walletMsg(await setupStripeWallets())}`;
    } catch (e: any) {
      wallets = ` Não consegui ativar o Apple Pay (${String(e?.message ?? e).slice(0, 160)}). Toque em "Ativar Apple Pay".`;
    }
  }
  res.json({ ok: true, message: `${key ? `Conta Stripe conectada${account?.name ? `: ${account.name}` : ''} (${account?.country || '?'}, ${key.includes('_live_') ? 'produção' : 'teste'}).` : 'Stripe atualizada.'}${webhook}${enabled ? ' Opção "Internacional" ligada no checkout.' : ''}${pk ? ' Checkout transparente ligado: o cartão é digitado no próprio checkout.' : pk === '' ? ' Checkout transparente desligado (página da Stripe).' : ''}${wallets}` });
});

/** Busca agora a cotação oficial do dólar e do euro (PTAX do Banco Central). */
adminRouter.post('/gateways/stripe/rates', async (_req, res) => {
  const { updateRatesFromBcb, updateLocalRates } = await import('../services/currency.js');
  try {
    const r = await updateRatesFromBcb();
    // moedas locais (peso mexicano…) junto; se esse serviço falhar, o dólar/euro já ficou salvo
    const local = await updateLocalRates().catch(() => null);
    const f = (v: number) => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
    const extra = local ? ` · ${Object.keys(local.rates).length} moedas locais atualizadas` : ' · moedas locais: serviço de cotação fora do ar, mantida a anterior';
    res.json({ ok: true, rates: { usd: r.usd, eur: r.eur }, message: `Cotação de hoje (Banco Central): US$ 1 = R$ ${f(r.usd)} · € 1 = R$ ${f(r.eur)}${extra}` });
  } catch (e: any) {
    throw new HttpError(502, `Não consegui buscar a cotação no Banco Central (${String(e?.message ?? e).slice(0, 120)}). Digite a cotação à mão.`);
  }
});

adminRouter.post('/gateways/stripe/webhook', async (_req, res) => {
  if (!stripeConfig().configured) throw new HttpError(400, 'Cole a chave secreta da Stripe primeiro');
  const w = await setupStripeWebhook();
  res.json({ ok: true, message: `Webhook configurado na Stripe: ${w.url}` });
});

/** Botão "Ativar Apple Pay": cadastra (ou confere de novo) o domínio do checkout na Stripe. */
adminRouter.post('/gateways/stripe/wallets', async (_req, res) => {
  if (!stripeConfig().configured) throw new HttpError(400, 'Cole a chave secreta da Stripe primeiro');
  const w = await setupStripeWallets();
  res.json({ ok: w.applePay === 'active', wallets: w, message: walletMsg(w) });
});

adminRouter.post('/gateways/stripe/test', async (_req, res) => {
  if (!stripeConfig().configured) return res.json({ ok: false, message: 'Cole a chave secreta da Stripe primeiro' });
  try {
    const a = await stripe.readAccount();
    const live = stripeConfig().live;
    await patchGateways((g) => ({ ...g, stripe: { ...g.stripe, account: { ...a, live } } }));
    const warn = a.chargesEnabled ? '' : ' Atenção: a Stripe ainda não liberou cobranças nesta conta (termine o cadastro no painel da Stripe).';
    res.json({ ok: a.chargesEnabled, message: `Conexão com a Stripe OK: ${a.name || a.id} · país ${a.country} · moeda ${a.currency.toUpperCase()} · ${live ? 'produção' : 'teste'}.${warn}` });
  } catch (e: any) {
    res.json({ ok: false, message: String(e?.message ?? e) });
  }
});

/** Mostra o segredo do webhook da Woovi (para colar no campo Authorization do painel Woovi). */
adminRouter.get('/gateways/woovi/webhook-secret', async (_req, res) => {
  let secret = wooviConfig().webhookSecret;
  if (!secret) {
    secret = randomSecret();
    await patchGateways((g) => ({ ...g, woovi: { ...g.woovi, webhookSecret: secret } }));
  }
  res.set('Cache-Control', 'no-store').json({ secret });
});

adminRouter.put('/gateways/woovi', async (req, res) => {
  const b = z.object({ appId: z.string().trim().max(500).optional(), regenerateSecret: z.boolean().optional() }).parse(req.body);
  await patchGateways((g) => ({
    ...g,
    woovi: {
      ...g.woovi,
      ...(b.appId ? { appId: b.appId } : {}),
      // o segredo só é criado/trocado a pedido (senão a Woovi passaria a ser recusada sem você colar o valor lá)
      ...(b.regenerateSecret ? { webhookSecret: randomSecret() } : {}),
    },
  }));
  res.json({ ok: true });
});

adminRouter.put('/gateways/efi', async (req, res) => {
  const b = z
    .object({
      clientId: z.string().trim().max(500).optional(),
      clientSecret: z.string().trim().max(500).optional(),
      pixKey: z.string().trim().max(120).optional(),
      sandbox: z.boolean().optional(),
      payeeCode: z.string().trim().max(64).optional(), // Identificador de conta (cartão)
    })
    .parse(req.body);
  await patchGateways((g) => ({
    ...g,
    efi: {
      ...g.efi,
      ...(b.clientId ? { clientId: b.clientId } : {}),
      ...(b.clientSecret ? { clientSecret: b.clientSecret } : {}),
      ...(b.pixKey !== undefined && b.pixKey !== '' ? { pixKey: b.pixKey } : {}),
      ...(b.sandbox !== undefined ? { sandbox: b.sandbox } : {}),
      ...(b.payeeCode !== undefined ? { payeeCode: b.payeeCode } : {}),
      // mantém o segredo em uso (inclusive o das variáveis), para não invalidar webhook já registrado
      webhookSecret: g.efi?.webhookSecret || env.EFI_WEBHOOK_SECRET || randomSecret(),
    },
  }));
  res.json({ ok: true });
});

/** Envio do certificado .p12 da Efí (base64 no JSON). Validado com a senha antes de salvar. */
adminRouter.post('/gateways/efi/certificate', async (req, res) => {
  const b = z
    .object({
      fileName: z.string().trim().max(200).regex(/\.(p12|pfx)$/i, 'Envie o arquivo .p12 baixado da Efí'),
      fileBase64: z.string().min(100).max(200_000),
      passphrase: z.string().max(200).optional().default(''),
    })
    .parse(req.body);
  const pfx = Buffer.from(b.fileBase64, 'base64');
  const problem = validatePfx(pfx, b.passphrase, { fileName: b.fileName, sandbox: Boolean(efiConfig().sandbox) });
  if (problem) throw new HttpError(400, problem);
  // grava criptografado (AES-256-GCM): uma cópia do banco não serve sem a chave do servidor
  await patchGateways((g) => ({
    ...g,
    efi: { ...g.efi, certBase64: sealSecret(pfx.toString('base64')), passphrase: b.passphrase ? sealSecret(b.passphrase) : '', certName: b.fileName, certUploadedAt: new Date().toISOString() },
  }));
  res.json({ ok: true, message: 'Certificado salvo e validado' });
});

adminRouter.delete('/gateways/efi/certificate', async (_req, res) => {
  await patchGateways((g) => {
    const { certBase64: _c, passphrase: _p, certName: _n, certUploadedAt: _u, ...rest } = g.efi ?? {};
    return { ...g, efi: rest };
  });
  res.status(204).end();
});

adminRouter.post('/gateways/:name/test', async (req, res) => {
  const name = z.enum(['woovi', 'efi']).parse(req.params.name);
  const p = name === 'woovi' ? woovi : efi;
  if (!p.isConfigured()) return res.json({ ok: false, message: name === 'woovi' ? 'Informe o AppID primeiro' : 'Preencha Client ID, Client Secret, Chave Pix e envie o certificado' });
  try {
    await p.testConnection();
    res.json({ ok: true, message: name === 'woovi' ? 'Conexão com a Woovi OK' : `Conexão com a Efí OK (${efiConfig().sandbox ? 'homologação' : 'produção'})` });
  } catch (e: any) {
    res.json({ ok: false, message: String(e?.message ?? e) });
  }
});

// ------------------------------------------------------------------ WhatsApp (Evolution API)
adminRouter.get('/whatsapp', async (_req, res) => {
  const cfg = await getWhatsAppConfig();
  const { globalApiKey, ...rest } = cfg;
  res.json({ ...rest, globalApiKey: '', globalApiKey_hint: gwMask(globalApiKey), has_globalApiKey: Boolean(globalApiKey), instances: cfg.instances.map(({ token, ...i }) => ({ ...i, token_hint: gwMask(token), has_token: Boolean(token) })) });
});

/** Salva a configuração; instância com token vazio mantém o token já salvo (pelo nome). */
adminRouter.put('/whatsapp', async (req, res) => {
  const input = whatsappSchema.parse(req.body);
  const cur = await getWhatsAppConfig();
  const names = input.instances.map((i) => i.name);
  if (new Set(names).size !== names.length) throw new HttpError(400, 'Há instâncias com o mesmo nome');
  const instances = input.instances.map((i) => ({ ...i, token: i.token || cur.instances.find((c) => c.name === i.name)?.token || '' }));
  const globalApiKey = input.globalApiKey || cur.globalApiKey;
  if (input.enabled && (!input.apiUrl || !instances.some((i) => i.active && (i.token || globalApiKey)))) throw new HttpError(400, 'Informe a URL da API e pelo menos uma instância ativa com token (ou a API Key global)');
  await saveWhatsAppConfig({ ...input, globalApiKey, instances });
  res.json({ ok: true });
});

adminRouter.get('/whatsapp/status', async (_req, res) => res.json(await instancesStatus()));

/** Busca as instâncias na Evolution (nome exato, status, número). Tokens não vão para o navegador. */
adminRouter.post('/whatsapp/discover', async (req, res) => {
  const b = z.object({ apiUrl: z.string().trim().optional(), apiKey: z.string().trim().optional() }).parse(req.body);
  const cur = await getWhatsAppConfig();
  const apiUrl = b.apiUrl ? whatsappSchema.shape.apiUrl.parse(b.apiUrl) : cur.apiUrl;
  const key = b.apiKey || cur.globalApiKey || cur.instances.find((i) => i.token)?.token || '';
  const r = await fetchEvolutionInstances(apiUrl, key);
  if (!r.ok) return res.json(r);
  res.json({ ok: true, items: r.items.map(({ token, ...i }) => ({ ...i, hasToken: Boolean(token) })) });
});

/** Importa instâncias escolhidas: salva nome exato e token vindo da Evolution (ou usa a API Key global). */
adminRouter.post('/whatsapp/import', async (req, res) => {
  const b = z.object({ apiUrl: z.string().trim().optional(), apiKey: z.string().trim().optional(), names: z.array(z.string().min(1)).min(1).max(20), replace: z.boolean().default(true) }).parse(req.body);
  const cur = await getWhatsAppConfig();
  const apiUrl = b.apiUrl ? whatsappSchema.shape.apiUrl.parse(b.apiUrl) : cur.apiUrl;
  const key = b.apiKey || cur.globalApiKey || cur.instances.find((i) => i.token)?.token || '';
  const r = await fetchEvolutionInstances(apiUrl, key);
  if (!r.ok) throw new HttpError(400, r.error);
  const chosen = r.items.filter((i) => b.names.includes(i.name));
  if (!chosen.length) throw new HttpError(400, 'Nenhuma das instâncias escolhidas foi encontrada na Evolution');
  const imported = chosen.map((i) => ({ name: i.name, token: i.token ?? '', active: true }));
  const keep = b.replace ? [] : cur.instances.filter((c) => !imported.some((i) => i.name === c.name));
  const globalApiKey = b.apiKey || cur.globalApiKey || (imported.some((i) => !i.token) ? key : '');
  await saveWhatsAppConfig({ ...cur, apiUrl, globalApiKey, instances: [...keep, ...imported] });
  res.json({ ok: true, count: imported.length });
});
/** Cria uma instância nova na Evolution pelo painel e já a deixa no rodízio do checkout. */
adminRouter.post('/whatsapp/instances', async (req, res) => {
  const b = z
    .object({
      name: z.string().trim().regex(/^[A-Za-z0-9_-]{2,40}$/, 'Use de 2 a 40 letras, números, - ou _ (sem espaços)'),
      number: z.string().trim().max(30).optional().nullable(),
    })
    .parse(req.body);
  const cfg = await getWhatsAppConfig();
  if (cfg.instances.some((i) => i.name === b.name)) throw new HttpError(400, 'Já existe uma instância com esse nome no checkout');
  const r = await evolutionCreateInstance(cfg, b.name, b.number);
  if (!r.ok) return res.json(r);
  await saveWhatsAppConfig({ ...cfg, instances: [...cfg.instances, { name: b.name, token: r.token, active: true }] });
  await startWarmup(b.name, 'número novo');
  res.json({ ok: true, name: b.name, qr: r.qr, pairingCode: r.pairingCode });
});
// reconectar uma instância que caiu (QR Code novo + código), sem criar outra
adminRouter.post('/whatsapp/instances/:name/reconnect', async (req, res) => {
  const name = z.string().regex(/^[A-Za-z0-9_-]{2,40}$/).parse(req.params.name);
  const number = z.object({ number: z.string().trim().max(30).optional().nullable() }).parse(req.body ?? {}).number ?? null;
  const cfg = await getWhatsAppConfig();
  if (!cfg.instances.some((i) => i.name === name)) throw new HttpError(404, 'Instância não cadastrada no checkout');
  await startWarmup(name, 'reconectado'); // volta devagar: sem 1ª mensagem para quem não conhece o número por X dias
  res.set('Cache-Control', 'no-store').json(await evolutionReconnect(cfg, name, number));
});
adminRouter.get('/whatsapp/instances/:name/connect', async (req, res) => {
  const name = z.string().regex(/^[A-Za-z0-9_-]{2,40}$/).parse(req.params.name);
  const number = typeof req.query.number === 'string' ? req.query.number : null;
  res.set('Cache-Control', 'no-store').json(await evolutionConnectStatus(await getWhatsAppConfig(), name, number));
});

// aquecimento dos números: lista, iniciar/encerrar e quantos dias dura
const warmupView = async () => ({ ...(await getWarmup()), upsell_blocked: Object.fromEntries([...(await upsellBlockedInstances())].map(([k, t]) => [k, new Date(t).toISOString()])) });
adminRouter.get('/whatsapp/warmup', async (_req, res) => res.json(await warmupView()));
adminRouter.post('/whatsapp/warmup', async (req, res) => {
  const b = z.object({ instance: z.string().regex(/^[A-Za-z0-9_-]{2,40}$/), action: z.enum(['start', 'stop']) }).parse(req.body);
  if (!(await getWhatsAppConfig()).instances.some((i) => i.name === b.instance)) throw new HttpError(404, 'Instância não cadastrada no checkout');
  if (b.action === 'start') await startWarmup(b.instance, 'manual', { days: Math.max(1, (await getWarmup()).days || 3) });
  else await stopWarmup(b.instance);
  res.json(await warmupView());
});
adminRouter.put('/whatsapp/warmup/days', async (req, res) => {
  const b = z.object({ days: z.number().int().min(0).max(14), upsellStableDays: z.number().int().min(0).max(30).optional() }).parse(req.body);
  await setWarmupDays(b.days, b.upsellStableDays);
  res.json(await warmupView());
});

adminRouter.get('/whatsapp/diagnose', async (_req, res) => res.json(await diagnoseWhatsApp({ jobsEnabled: env.JOBS_ENABLED, lastJobRunAt })));
adminRouter.get('/whatsapp/logs', async (_req, res) => {
  const { data } = await supabase.from('integration_logs').select('event, ok, message, created_at, order_id').eq('integration', 'whatsapp').order('created_at', { ascending: false }).limit(15);
  res.json(data ?? []);
});

adminRouter.post('/whatsapp/test', async (req, res) => {
  const { phone, kind } = z.object({ phone: z.string().min(8), kind: z.enum(['text', 'approved', 'recovery']).default('approved') }).parse(req.body);
  const p = normalizePhoneBR(phone);
  if (!p) throw new HttpError(400, 'Telefone inválido (use DDD + número)');
  const msg =
    kind === 'recovery'
      ? buildRecoveryMessage({ phone: p, name: 'Cliente Teste', link: `${env.PUBLIC_URL}/r/aZ3kQg8`, attempt: 1, pixCode: '00020126...exemplo', product: 'Produto de exemplo', totalCents: 9700 })
      : kind === 'approved'
        ? buildApprovedMessage({ phone: p, name: 'Cliente Teste', totalCents: 9700, items: [{ name: 'Produto de exemplo', url: `${env.PUBLIC_URL}`, kind: 'main' }] })
        : 'Teste de envio do checkout: a integração com o WhatsApp está funcionando. 🙂';
  const r = await sendWhatsAppText(p, msg, undefined, { warm: true }); // teste manual
  await supabase.from('integration_logs').insert({ integration: 'whatsapp', event: `test_${kind}`, ok: r.ok, message: (r.ok ? `teste enviado (${r.instance})` : `${r.error ?? ''}${r.hint ? ` → ${r.hint}` : ''}`).slice(0, 500) });
  res.json({ ok: r.ok, message: r.ok ? `Mensagem de teste enviada pela instância ${r.instance}` : r.error, hint: r.hint });
});

// ------------------------------------------------------------------ páginas de vendas de upsell (/oferta/slug)
const OFFER_SQL_MSG = 'Rode no Supabase o SQL das páginas upsell (supabase/migrations/20261120000000_upsell_pages.sql) e recarregue.';
const offerMissing = (e: { message?: string } | null) => !!e && /relation "?(public\.)?upsell_pages"? does not exist|could not find the table '?(public\.)?upsell_pages/i.test(e.message ?? ''); // a tabela inteira não existe
adminRouter.get('/upsell-pages', async (_req, res) => {
  const [pages, checkouts] = await Promise.all([
    selectOffers((sel) => supabase.from('upsell_pages').select(sel).order('created_at', { ascending: false })),
    supabase.from('checkouts').select('id, slug, name, active, product:products(name, club)').order('created_at', { ascending: false }).limit(200),
  ]);
  const list = (pages.data ?? []) as any[];
  const stats = await offerStats(list.map((p) => ({ slug: p.slug, checkout_id: p.checkout_id })));
  res.set('Cache-Control', 'no-store').json({
    ready: !pages.error,
    sql_hint: pages.error ? (offerMissing(pages.error) ? OFFER_SQL_MSG : pages.error.message) : null,
    // SQL do visual novo ainda não rodou: o editor avisa (os campos novos não são salvos)
    vsl_ready: !pages.error && (!list.length || 'accent_color' in list[0]),
    design_ready: !pages.error && (!list.length || 'design' in list[0]), // SQL dos modelos (20261124)
    pages: list.map((p) => ({ ...p, stats: stats.get(p.slug), url: `${env.PUBLIC_URL}/oferta/${p.slug}` })),
    checkouts: ((checkouts.data ?? []) as any[]).filter((c) => c.active !== false).map((c) => ({ id: c.id, slug: c.slug, name: c.name, product: c.product?.name ?? null, club: Boolean(c.product?.club) })),
  });
});
const saveOffer = async (id: string | null, body: unknown) => {
  const v = offerSchema.parse(body);
  const row: Record<string, unknown> = { ...v, updated_at: new Date().toISOString() };
  const run = (r: Record<string, unknown>, sel: string) => (id ? supabase.from('upsell_pages').update(r).eq('id', id) : supabase.from('upsell_pages').insert(r)).select(sel).maybeSingle();
  let { data, error } = await run(row, OFFER_SELECT);
  if (error && /design/i.test(error.message ?? '') && !offerMissing(error)) {
    // SQL dos modelos ainda não rodou: salva o resto (a página segue no modelo clássico)
    delete row.design;
    ({ data, error } = await run(row, OFFER_SELECT_VSL));
  }
  if (error && missingOfferColumns(error) && !offerMissing(error)) {
    // SQL do visual novo ainda não rodou: salva o resto
    for (const k of OFFER_NEW_FIELDS) delete row[k];
    delete row.design;
    ({ data, error } = await run(row, OFFER_SELECT_BASE));
  }
  if (error) {
    if (offerMissing(error)) throw new HttpError(409, OFFER_SQL_MSG);
    if ((error as any).code === '23505' || /duplicate|unique/i.test(error.message)) throw new HttpError(409, 'Já existe uma página com este endereço');
    throw new HttpError(500, error.message);
  }
  if (!data) throw new HttpError(404, 'Página não encontrada');
  return data;
};
adminRouter.post('/upsell-pages', async (req, res) => res.status(201).json(await saveOffer(null, req.body)));
adminRouter.put('/upsell-pages/:id', async (req, res) => res.json(await saveOffer(z.string().uuid().parse(req.params.id), req.body)));
adminRouter.delete('/upsell-pages/:id', async (req, res) => {
  const { error } = await supabase.from('upsell_pages').delete().eq('id', z.string().uuid().parse(req.params.id));
  if (error) throw new HttpError(500, error.message);
  res.json({ ok: true });
});

// ------------------------------------------------------------------ contatos importados (CSV do checkout antigo)
adminRouter.get('/whatsapp/contacts', async (_req, res) => {
  const [summary, pause] = await Promise.all([contactsSummary(), contactsPauseInfo().catch(() => null)]);
  res.set('Cache-Control', 'no-store').json({ ...summary, paused: pause });
});
adminRouter.post('/whatsapp/contacts/import', async (req, res) => {
  res.json(await importContacts(importSchema.parse(req.body)));
});
adminRouter.delete('/whatsapp/contacts/lists/:name', async (req, res) => {
  await deleteContactList(z.string().trim().min(1).max(80).parse(decodeURIComponent(String(req.params.name))));
  res.json({ ok: true });
});

// ------------------------------------------------------------------ áudios no WhatsApp (3º lembrete + upsell)
const audioMissing = (e: { message?: string } | null) => !!e && /wa_audios|wa_queue|wa_optouts|wa_links|schema cache|does not exist/i.test(e.message ?? '');
const AUDIO_SQL_MSG = 'Rode no Supabase o SQL dos áudios (supabase/migrations/20261119000000_wa_audio.sql) e recarregue.';

adminRouter.get('/whatsapp/audio', async (_req, res) => {
  const [config, report, queue, optouts, checkouts, products, offerPages] = await Promise.all([
    getWaAudioConfig(),
    waAudioReport(),
    supabase.from('wa_queue').select('*').order('created_at', { ascending: false }).limit(30), // * : inclui o lembrete (attempt) quando o SQL já rodou
    supabase.from('wa_optouts').select('phone, word, created_at').order('created_at', { ascending: false }).limit(50),
    supabase.from('checkouts').select('slug, name, active').order('created_at', { ascending: false }).limit(200),
    supabase.from('products').select('id, name, active').order('name', { ascending: true }).limit(500),
    supabase.from('upsell_pages').select('slug, title, active').order('created_at', { ascending: false }).limit(100),
  ]);
  res.set('Cache-Control', 'no-store').json({
    ready: report.ready && !queue.error,
    sql_hint: report.ready ? null : AUDIO_SQL_MSG,
    config,
    webhook_url: evolutionWebhookUrl().replace(/[0-9a-f]{32}$/, '•••'),
    audios: report.audios,
    queue: queue.data ?? [],
    optouts: optouts.data ?? [],
    checkouts: (checkouts.data ?? []).filter((c: any) => c.active !== false).map((c: any) => ({ slug: c.slug, name: c.name })),
    products: (products.data ?? []).map((p: any) => ({ id: p.id, name: p.name, active: p.active !== false })),
    pages: ((offerPages.data ?? []) as any[]).map((p) => ({ slug: p.slug, title: p.title, active: p.active !== false })),
    backfill: await backfillStatus().catch(() => null),
    // proteção dos números: conversas de upsell iniciadas hoje por número, a pausa automática e o limite
    cold_today: await coldUsageToday().then((m) => [...m.entries()].map(([instance, used]) => ({ instance, used }))).catch(() => []),
    paused: await contactsPauseInfo().catch(() => null),
    // recuperação por áudio em mais de um lembrete precisa do SQL 20261122000000_wa_queue_attempt.sql
    attempt_ready: !(await supabase.from('wa_queue').select('attempt').limit(1)).error,
  });
});
adminRouter.put('/whatsapp/audio/config', async (req, res) => {
  const value = waAudioSchema.parse(req.body ?? {});
  if (value.contacts.enabled || value.backfill.enabled) await clearContactsPause(); // religou: tira o aviso da pausa automática
  if (value.windowEnd <= value.windowStart) throw new HttpError(400, 'O horário final precisa ser depois do inicial');
  await saveWaAudioConfig(value);
  res.json(value);
});
const audioFileSchema = z.object({
  kind: z.enum(['recovery', 'upsell']),
  name: z.string().trim().min(2, 'Dê um nome ao áudio').max(80),
  file_url: z.string().trim().url().max(600).refine((u) => u.startsWith('https://'), 'O arquivo precisa estar num endereço https'),
});
adminRouter.post('/whatsapp/audio/files', async (req, res) => {
  const body = audioFileSchema.parse(req.body);
  const { data, error } = await supabase.from('wa_audios').insert({ ...body, active: true }).select('*').single();
  if (error) throw new HttpError(audioMissing(error) ? 409 : 500, audioMissing(error) ? AUDIO_SQL_MSG : error.message);
  res.status(201).json(data);
});
adminRouter.put('/whatsapp/audio/files/:id', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const body = z.object({ name: z.string().trim().min(2).max(80).optional(), active: z.boolean().optional() }).parse(req.body ?? {});
  const { data, error } = await supabase.from('wa_audios').update(body).eq('id', id).select('*').maybeSingle();
  if (error) throw new HttpError(500, error.message);
  if (!data) throw new HttpError(404, 'Áudio não encontrado');
  res.json(data);
});
adminRouter.delete('/whatsapp/audio/files/:id', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  // envios pendentes deste áudio trocam por outro ativo na hora do envio
  await supabase.from('wa_queue').update({ audio_id: null }).eq('audio_id', id).eq('status', 'pending');
  const { error } = await supabase.from('wa_audios').delete().eq('id', id);
  if (error) throw new HttpError(500, error.message);
  res.json({ ok: true });
});
adminRouter.post('/whatsapp/audio/files/:id/test', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const p = normalizePhoneBR(z.object({ phone: z.string().min(8) }).parse(req.body).phone);
  if (!p) throw new HttpError(400, 'Telefone inválido (use DDD + número)');
  const { data } = await supabase.from('wa_audios').select('file_url').eq('id', id).maybeSingle();
  if (!data) throw new HttpError(404, 'Áudio não encontrado');
  const r = await sendWhatsAppAudio(p, (data as any).file_url, undefined, { warm: true }); // teste manual
  res.json({ ok: r.ok, message: r.ok ? `Áudio de teste enviado pela instância ${r.instance}` : r.error, hint: r.hint });
});
/** Teste do vídeo da campanha por produto (envio manual para um número). */
adminRouter.post('/whatsapp/audio/video-test', async (req, res) => {
  const b = z.object({ phone: z.string().min(8), url: z.string().trim().max(600).regex(/^https:\/\/\S+$/, 'Vídeo inválido'), caption: z.string().trim().max(500).default('') }).parse(req.body);
  const p = normalizePhoneBR(b.phone);
  if (!p) throw new HttpError(400, 'Telefone inválido (use DDD + número)');
  const r = await sendWhatsAppVideo(p, b.url, b.caption, undefined, { warm: true });
  res.json({ ok: r.ok, message: r.ok ? `Vídeo de teste enviado pela instância ${r.instance}` : r.error, hint: r.hint });
});
adminRouter.delete('/whatsapp/audio/optouts/:phone', async (req, res) => {
  const p = normalizePhoneBR(z.string().regex(/^\d{10,13}$/).parse(req.params.phone));
  if (!p) throw new HttpError(400, 'Telefone inválido');
  await supabase.from('wa_optouts').delete().in('phone', phoneVariants(p));
  res.json({ ok: true });
});
// liga na instância o aviso de mensagens recebidas (para "SAIR" descadastrar)
adminRouter.post('/whatsapp/instances/:name/optout-webhook', async (req, res) => {
  const name = z.string().regex(/^[A-Za-z0-9_-]{2,40}$/).parse(req.params.name);
  const force = z.object({ force: z.boolean().optional() }).parse(req.body ?? {}).force ?? false;
  const r = await registerOptOutWebhook(name, force);
  res.json(r); // ok: false + current = já manda para outro sistema (a tela pergunta antes de trocar)
});

adminRouter.get('/whatsapp/preview', async (_req, res) => {
  const phone = '5500000000000';
  res.json({
    approved: buildApprovedMessage({ phone, name: 'Maria Silva', totalCents: 11690, items: [{ name: 'Método Completo', url: 'https://link-de-acesso', kind: 'main' }, { name: 'Pack de Planilhas', url: 'https://link-do-bump', kind: 'bump' }] }),
    recovery1: buildRecoveryMessage({ phone, name: 'Maria Silva', link: `${env.PUBLIC_URL}/r/aZ3kQg8`, attempt: 1, pixCode: '00020126580014br.gov.bcb.pix…', product: 'Método Completo', totalCents: 9700 }),
    recovery2: buildRecoveryMessage({ phone, name: 'Maria Silva', link: `${env.PUBLIC_URL}/r/aZ3kQg8`, attempt: 2, pixCode: '00020126580014br.gov.bcb.pix…', product: 'Método Completo', totalCents: 9700 }),
    recovery3: buildRecoveryMessage({ phone, name: 'Maria Silva', link: `${env.PUBLIC_URL}/r/aZ3kQg8`, attempt: 3, pixCode: null, product: 'Método Completo', totalCents: 9700 }),
  });
});

// ------------------------------------------------------------------ webhooks de saída (PayTracking e outros)
const webhookInput = z.object({
  name: z.string().trim().min(2, 'Dê um nome ao webhook').max(60),
  preset: z.enum(['paytracking', 'custom', 'app']).default('custom'),
  product_ids: z.array(z.string().uuid()).max(50).optional(),
  url: z
    .string()
    .trim()
    .url('URL inválida')
    .refine((u) => u.startsWith('https://') || !isProd, 'Use uma URL com https://'),
  token: z.string().trim().max(500).optional(),
  secret: z.string().trim().max(500).optional(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, 'Escolha pelo menos um evento'),
  active: z.boolean().default(true),
});

async function lastLogs() {
  const { data } = await supabase.from('integration_logs').select('integration, ok, http_status, message, created_at').like('integration', 'webhook:%').order('created_at', { ascending: false }).limit(200);
  const map = new Map<string, any>();
  for (const l of data ?? []) if (!map.has(l.integration)) map.set(l.integration, l);
  return map;
}

/** Lista com token/segredo mascarados — nunca devolve os valores. */
adminRouter.get('/webhooks', async (_req, res) => {
  const [items, last] = await Promise.all([allWebhooks(), lastLogs()]);
  res.json({
    url: `${env.PUBLIC_URL}`,
    events: WEBHOOK_EVENTS,
    items: items.map(({ token, secret, ...w }) => ({ ...w, token_hint: mask(token), has_secret: Boolean(secret), last: last.get(`webhook:${w.id}`) ?? null })),
  });
});

adminRouter.post('/webhooks', async (req, res) => {
  const input = webhookInput.parse(req.body);
  const items = await listWebhooks();
  if (items.length >= 20) throw new HttpError(400, 'Limite de 20 webhooks');
  const w: Webhook = { id: newWebhookId(), name: input.name, preset: input.preset, url: input.url, token: input.token ?? '', secret: input.secret ?? '', events: input.events, active: input.active, ...(input.product_ids ? { product_ids: input.product_ids } : {}), created_at: new Date().toISOString() };
  await saveWebhooks([...items, w]);
  res.status(201).json({ id: w.id });
});

/** Atualiza; token/segredo vazios ou ausentes mantêm o valor salvo (use clear_secret para remover). */
adminRouter.put('/webhooks/:id', async (req, res) => {
  const id = String(req.params.id);
  if (id === 'env') throw new HttpError(400, 'Este webhook vem das variáveis de ambiente. Crie um no painel para editar por aqui.');
  const input = webhookInput.extend({ clear_secret: z.boolean().optional() }).parse(req.body);
  const items = await listWebhooks();
  const cur = items.find((w) => w.id === id);
  if (!cur) throw new HttpError(404, 'Webhook não encontrado');
  const next: Webhook = {
    ...cur,
    name: input.name,
    preset: input.preset,
    url: input.url,
    events: input.events,
    active: input.active,
    ...(input.product_ids ? { product_ids: input.product_ids } : {}),
    token: input.token ? input.token : cur.token,
    secret: input.clear_secret ? '' : input.secret ? input.secret : cur.secret,
  };
  await saveWebhooks(items.map((w) => (w.id === id ? next : w)));
  res.json({ ok: true });
});

adminRouter.delete('/webhooks/:id', async (req, res) => {
  const id = String(req.params.id);
  if (id === 'env') throw new HttpError(400, 'Remova as variáveis PAYTRACKING_* na Hostinger para desativar este webhook.');
  const items = await listWebhooks();
  await saveWebhooks(items.filter((w) => w.id !== id));
  res.status(204).end();
});

adminRouter.post('/webhooks/:id/test', async (req, res) => {
  const w = (await allWebhooks()).find((x) => x.id === String(req.params.id));
  if (!w) throw new HttpError(404, 'Webhook não encontrado');
  const r = await testWebhook(w);
  await supabase.from('integration_logs').insert({ integration: `webhook:${w.id}`, event: 'connection_test', ok: r.ok, http_status: r.status, message: `${w.name}: ${r.message}`.slice(0, 500) });
  res.json(r);
});
// ------------------------------------------------------------------ SMTP (e-mail) pelo painel — só o Super Admin
// ---------------------------------------------------------------- oferta do Clube nos 4 canais (order bump, obrigado, membros, e-mail)
adminRouter.get('/club-offer', async (_req, res) => {
  const { getClubOffer, clubProduct, withDiscount } = await import('../services/clubOffer.js');
  const cfg = await getClubOffer();
  const [p, { data: pages }, { data: clubs }] = await Promise.all([
    clubProduct(cfg),
    supabase.from('upsell_pages').select('slug, title, active').order('created_at', { ascending: false }),
    supabase.from('products').select('id, name').eq('club', true).eq('active', true),
  ]);
  const { pixAutoConfig } = await import('../services/gateways.js');
  const { count: emails } = await supabase.from('events').select('id', { count: 'exact', head: true }).eq('type', 'club_offer_email').gte('created_at', new Date(Date.now() - 30 * 86_400_000).toISOString());
  res.json({
    config: { ...cfg, coupons: undefined },
    product: p ? { id: p.id, name: p.name, monthly_cents: p.monthly_cents, image_url: p.image_url ?? null } : null,
    prices: p ? Object.fromEntries((['bump', 'thanks', 'members', 'email'] as const).map((c) => [c, withDiscount(p.monthly_cents, cfg.discounts[c])])) : null,
    pages: pages ?? [],
    clubs: clubs ?? [],
    pix_auto: pixAutoConfig().enabled,
    emails_30d: emails ?? 0,
    imported: await (await import('../services/clubOffer.js')).importedStats(),
    followup: await (await import('../services/clubOffer.js')).importedFollowupStats().catch(() => null),
  });
});
adminRouter.post('/club-offer/imported/followup-test', async (req, res) => {
  const b = z.object({ to: z.string().trim().email('E-mail inválido'), step: z.union([z.literal(2), z.literal(3)]) }).parse(req.body);
  const { sendImportedFollowupTest } = await import('../services/clubOffer.js');
  res.json(await sendImportedFollowupTest(b.to, b.step));
});
adminRouter.post('/club-offer/imported/test', async (req, res) => {
  const to = z.object({ to: z.string().trim().email('E-mail inválido') }).parse(req.body).to;
  const { sendImportedTest } = await import('../services/clubOffer.js');
  res.json(await sendImportedTest(to));
});
adminRouter.put('/club-offer', async (req, res) => {
  const { saveClubOffer } = await import('../services/clubOffer.js');
  const v = await saveClubOffer(req.body);
  res.json({ ok: true, config: { ...v, coupons: undefined } });
});

// ---------------------------------------------------------------- Google Drive (chave de API, só no servidor)
// ---------------------------------------------------------------- Funil de vendas (upsell → downsell, números por etapa)
adminRouter.get('/funnels', async (_req, res) => {
  const owner = await ownerOrgId();
  let pq = supabase.from('products').select('id, name, image_url, price_cents, active, club').eq('active', true).order('name');
  if (owner) pq = pq.eq('org_id', owner);
  const [{ data: prods }, ups, fun] = await Promise.all([
    pq,
    supabase.from('upsells').select('*, offer:products!upsells_offer_product_id_fkey(name)'),
    supabase.from('funnels').select('product_id, steps, active'),
  ]);
  const upOf = new Map(((ups.data ?? []) as any[]).map((u) => [u.product_id, u]));
  // textos da página de cada upsell (para abrir o formulário já preenchido)
  const pageIds = ((ups.data ?? []) as any[]).map((u) => u.page_id).filter(Boolean);
  const { data: pgs } = pageIds.length ? await supabase.from('upsell_pages').select('id, slug, subheadline, bullets, cta_text, video_url, active').in('id', pageIds) : { data: [] as any[] };
  const pageOf = new Map(((pgs ?? []) as any[]).map((g) => [g.id, g]));
  const funOf = new Map(((fun.data ?? []) as any[]).map((f) => [f.product_id, f]));
  res.json({
    ready: !fun.error,
    sql_hint: fun.error ? 'Rode no Supabase o SQL do funil (supabase/migrations/20261129200000_funnels.sql).' : null,
    products: ((prods ?? []) as any[])
      .filter((p) => !p.club)
      .map((p) => ({
        id: p.id,
        name: p.name,
        image_url: p.image_url,
        upsell: upOf.get(p.id) ? { active: upOf.get(p.id).active, offer_product_id: upOf.get(p.id).offer_product_id, name: upOf.get(p.id).offer?.name ?? null, price_cents: upOf.get(p.id).price_cents, headline: upOf.get(p.id).headline ?? null, page_id: upOf.get(p.id).page_id ?? null, page: pageOf.get(upOf.get(p.id).page_id) ?? null } : null,
        downsell: funOf.get(p.id)?.steps?.downsell ?? null,
      })),
  });
});
// funil padrão (todos os produtos sem upsell/downsell próprio)
adminRouter.get('/funnels/default', async (_req, res) => {
  const { getDefaultFunnel } = await import('../services/funnels.js');
  const { data: pages } = await supabase.from('upsell_pages').select('slug, title, active, checkout:checkouts(price_cents, product:products(name, price_cents))').order('created_at', { ascending: false });
  res.json({
    config: await getDefaultFunnel(),
    pages: ((pages ?? []) as any[]).map((p) => ({ slug: p.slug, title: p.title, active: p.active, product: p.checkout?.product?.name ?? null, price_cents: p.checkout?.price_cents ?? p.checkout?.product?.price_cents ?? null })),
  });
});
adminRouter.put('/funnels/default', async (req, res) => {
  const { saveDefaultFunnel } = await import('../services/funnels.js');
  res.json(await saveDefaultFunnel(req.body));
});
// sequência de upsells (até 3 ofertas depois da compra, para todos os produtos)
adminRouter.get('/funnels/sequence', async (req, res) => {
  const { getFunnelSequence, sequenceStats } = await import('../services/funnels.js');
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  res.json({ config: await getFunnelSequence(), stats: await sequenceStats(days) });
});
adminRouter.put('/funnels/sequence', async (req, res) => {
  const { saveFunnelSequence } = await import('../services/funnels.js');
  res.json(await saveFunnelSequence(req.body));
});
// funil por e-mail (upsell / downsell / última chance depois da compra)
adminRouter.get('/funnels/emails', async (req, res) => {
  const { getFunnelEmails, funnelEmailStats } = await import('../services/funnelEmails.js');
  res.json({ config: await getFunnelEmails(), stats: await funnelEmailStats(Math.min(365, Math.max(1, Number(req.query.days) || 30))) });
});
adminRouter.put('/funnels/emails', async (req, res) => {
  const { saveFunnelEmails } = await import('../services/funnelEmails.js');
  res.json(await saveFunnelEmails(req.body));
});
adminRouter.post('/funnels/emails/test', async (req, res) => {
  const { sendFunnelTest } = await import('../services/funnelEmails.js');
  res.json(await sendFunnelTest(String(req.body?.to ?? ''), String(req.body?.step ?? 'upsell') as any));
});
// cupom de saída em todos os checkouts (um botão)
adminRouter.get('/funnels/exit-offer', async (_req, res) => {
  const { getExitOfferAll } = await import('../services/exitOffer.js');
  res.json(await getExitOfferAll());
});
adminRouter.put('/funnels/exit-offer', async (req, res) => {
  const { saveExitOfferAll } = await import('../services/exitOffer.js');
  const v = await saveExitOfferAll(req.body);
  const { clearCheckoutCache } = await import('../services/orders.js');
  clearCheckoutCache();
  res.json(v);
});
// upsell de cada produto principal (modelo: produto + preço → página de vendas montada pelo sistema)
adminRouter.put('/funnels/:productId/upsell', async (req, res) => {
  const { saveProductUpsell } = await import('../services/funnels.js');
  res.json(await saveProductUpsell(uuid.parse(req.params.productId), req.body));
});
adminRouter.delete('/funnels/:productId/upsell', async (req, res) => {
  const { removeProductUpsell } = await import('../services/funnels.js');
  await removeProductUpsell(uuid.parse(req.params.productId));
  res.status(204).end();
});
adminRouter.get('/funnels/:productId/stats', async (req, res) => {
  const { funnelStats } = await import('../services/funnels.js');
  res.json(await funnelStats(uuid.parse(req.params.productId), Math.min(365, Math.max(1, Number(req.query.days) || 30))));
});
adminRouter.put('/funnels/:productId', async (req, res) => {
  const { saveFunnel } = await import('../services/funnels.js');
  res.json(await saveFunnel(uuid.parse(req.params.productId), req.body));
});

// ---------------------------------------------------------------- área de membros: e-mails com acesso a tudo (só o dono)
adminRouter.get('/club/full-access', async (_req, res) => {
  const { fullAccessEmails } = await import('../services/members.js');
  res.json({ emails: await fullAccessEmails() });
});
adminRouter.put('/club/full-access', async (req, res) => {
  const { setFullAccessEmails } = await import('../services/members.js');
  res.json({ emails: await setFullAccessEmails(req.body?.emails ?? []) });
});

// ---------------------------------------------------------------- Páginas upsell → Lista de e-mail: lista de e-mail (CSV) e resultados do e-mail por UTM
adminRouter.get('/email-list', async (_req, res) => {
  const { emailContactsSummary } = await import('../services/emailContacts.js');
  res.json(await emailContactsSummary());
});
adminRouter.post('/email-list/import', async (req, res) => {
  const { emailImportSchema, importEmailContacts } = await import('../services/emailContacts.js');
  res.json(await importEmailContacts(emailImportSchema.parse(req.body)));
});
adminRouter.delete('/email-list/lists/:name', async (req, res) => {
  const { deleteEmailList } = await import('../services/emailContacts.js');
  await deleteEmailList(String(req.params.name).slice(0, 80));
  res.json({ ok: true });
});
// limite de e-mails de marketing por hora (para não bater no limite do servidor e atrasar o e-mail de acesso)
adminRouter.get('/email-list/limits', async (_req, res) => {
  const { data } = await supabase.from('settings').select('value').eq('key', 'email_limits').maybeSingle();
  res.json({ marketingPerHour: Number((data as any)?.value?.marketingPerHour) || 150 });
});
adminRouter.put('/email-list/limits', async (req, res) => {
  const marketingPerHour = z.number().int().min(10).max(2000).parse(req.body?.marketingPerHour);
  await supabase.from('settings').upsert({ key: 'email_limits', value: { marketingPerHour }, updated_at: new Date().toISOString() });
  res.json({ marketingPerHour });
});
adminRouter.get('/email-list/report', async (_req, res) => {
  const { emailUtmReport } = await import('../services/emailContacts.js');
  res.json(await emailUtmReport());
});
adminRouter.put('/email-list/sending', async (req, res) => {
  const { saveImportedConfig } = await import('../services/clubOffer.js');
  res.json(await saveImportedConfig(req.body));
});

adminRouter.get('/integrations/google', async (_req, res) => {
  const g = googleConfig();
  res.json({ configured: g.configured, masked: g.driveApiKey ? gwMask(g.driveApiKey) : '', savedAt: g.savedAt });
});
adminRouter.put('/integrations/google', async (req, res) => {
  const b = z.object({ driveApiKey: z.string().trim().max(200).regex(/^[A-Za-z0-9_-]*$/, 'Chave inválida: só letras, números, - e _').default('') }).parse(req.body);
  if (b.driveApiKey) {
    const t = await testDriveKey(b.driveApiKey);
    if (!t.ok) throw new HttpError(400, t.message);
  }
  await patchGateways((g) => ({ ...g, google: b.driveApiKey ? { driveApiKey: b.driveApiKey, savedAt: new Date().toISOString() } : undefined }));
  res.json({ ok: true, message: b.driveApiKey ? 'Chave do Google Drive salva e testada' : 'Chave do Google Drive removida' });
});
adminRouter.post('/integrations/google/test', async (req, res) => {
  const key = googleConfig().driveApiKey;
  if (!key) throw new HttpError(400, 'Cadastre a chave primeiro');
  const folder = z.object({ folder: z.string().trim().max(600).optional().nullable() }).parse(req.body ?? {}).folder;
  res.json(await testDriveKey(key, folder || null));
});

adminRouter.get('/integrations/email/smtp', async (_req, res) => {
  await refreshGateways(true);
  const m = mailConfig();
  res.json({ source: m.source, host: m.host, port: m.port, secure: m.secure, user: m.user, from: m.from, fromName: m.fromName, hasPassword: Boolean(m.pass), pass_hint: gwMask(m.pass) });
});
adminRouter.put('/integrations/email/smtp', async (req, res) => {
  const b = z
    .object({
      host: z.string().trim().min(3, 'Informe o servidor SMTP').max(200),
      port: z.number().int().min(1).max(65535),
      secure: z.boolean(),
      user: z.string().trim().min(3, 'Informe o usuário (e-mail)').max(200),
      pass: z.string().max(500).optional(), // vazio = mantém a senha salva
      from: z.string().trim().email('Remetente inválido').max(200).or(z.literal('')).optional(),
      fromName: z.string().trim().max(80).optional(),
    })
    .parse(req.body);
  await refreshGateways(true);
  const cur = mailConfig();
  const pass = b.pass || (cur.source === 'painel' ? cur.pass : '');
  if (!pass) throw new HttpError(400, 'Informe a senha do e-mail');
  // confere antes de salvar: servidor, porta e senha corretos
  try {
    const t = (await import('nodemailer')).default.createTransport({ host: b.host, port: b.port, secure: b.secure, auth: { user: b.user, pass }, connectionTimeout: 10_000 });
    await t.verify();
  } catch (e: any) {
    throw new HttpError(400, `O servidor de e-mail recusou: ${String(e?.message ?? e).slice(0, 200)}. Confira servidor, porta, usuário e senha.`);
  }
  await patchGateways((g) => ({ ...g, smtp: { host: b.host, port: b.port, secure: b.secure, user: b.user, pass, from: b.from || '', fromName: b.fromName || '' } }));
  res.json({ ok: true, message: 'SMTP salvo e testado: a conexão com o servidor de e-mail funcionou' });
});
adminRouter.delete('/integrations/email/smtp', async (_req, res) => {
  await patchGateways((g) => ({ ...g, smtp: undefined }));
  res.json({ ok: true, message: 'SMTP do painel removido: voltou a usar as variáveis SMTP_*' });
});

adminRouter.get('/integrations/email/deliverability', async (_req, res) => res.json(await emailDeliverability()));
adminRouter.post('/integrations/email/test', async (req, res) => {
  const to = z.object({ to: z.string().email() }).parse(req.body).to;
  res.json(await testEmail(to));
});
adminRouter.post('/integrations/efi/register-webhook', async (_req, res) => {
  if (!efi.isConfigured()) throw new HttpError(400, 'Configure a Efí primeiro (Client ID, Client Secret, Chave Pix e certificado)');
  let secret = efiConfig().webhookSecret;
  if (!secret) {
    secret = randomSecret();
    await patchGateways((g) => ({ ...g, efi: { ...g.efi, webhookSecret: secret } }));
  }
  const url = `${env.PUBLIC_URL}/api/webhooks/efi?hmac=${encodeURIComponent(secret)}&ignorar=`;
  await efi.registerWebhook(url);
  res.json({ ok: true, message: 'Webhook registrado na Efí' });
});
adminRouter.get('/integrations/efi/webhook', async (_req, res) => {
  const w = await efi.getWebhook();
  // não devolve o segredo ao navegador
  res.json({ webhookUrl: String(w?.webhookUrl ?? '').replace(/hmac=[^&]+/, 'hmac=***'), criacao: w?.criacao });
});
adminRouter.post('/jobs/run', async (_req, res) => {
  await runJobs();
  res.json({ ok: true });
});

adminRouter.get('/settings', async (_req, res) => res.json(await getSettings()));
adminRouter.put('/settings', async (req, res) => res.json(await saveSettings(req.body)));
