import { appLink, isAppLink } from './appAccess.js';
import { ensureMemberAccess, membersLink } from './members.js';
import { foreignTotals, isCurrency, toForeign, type Cur } from './currency.js';
import { assertCanSell, isOwnerOrg, orgInfo, orgOfOrder, runAsOrg, withOrderOrg } from '../lib/tenant.js';
import type { CreateChargeInput, CreatedCharge, PixProvider, SplitSpec } from '../providers/types.js';
import { feeFieldsFor } from './fees.js';
import { recordChargeback, recordRefund, recordSale } from './ledger.js';
import { createEfiCardCharge, getEfiCardCharge } from './efiCard.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import { env } from '../config/env.js';
import { HttpError, isValidCnpj, isValidCpf, logger, must, onlyDigits, productCode, storedPhone, supabase } from '../lib/core.js';
import { getProvider, stripe as stripeProvider, type ProviderName } from '../providers/index.js';
import { stripeCurrencyRejected } from '../providers/stripe.js';
import { cardConfig, globalProvider, pixAutoConfig, pixExpiresMinutes, stripeConfig } from './gateways.js';
import { pixQrDataUrl } from '../lib/qr.js';
import { emitInvoice } from './invoices.js';
import { sendDeliveryEmail, type DeliveryItem } from './email.js';
import { foreignMoney, mailLangOf } from './emailText.js';
import { sendWhatsAppApproved } from './whatsapp.js';
import { resolveWaTracking, scheduleUpsell } from './waAudio.js';
import { checkCoupon, computeTotals, type CouponRow, type PriceLine } from './pricing.js';
import { checkExitCode, exitOfferFor, isExitCode } from './exitOffer.js';
import { sendPayTracking, type OrderForTracking, type PayTrackingEvent } from './paytracking.js';
import { addMonths, bumpIsRecurring, bumpMonthlyCents, createSubscriptionForOrder, issueAutoCharge, monthlyCentsOf, onOrderPaid, onRenewalPaid, recurringLines, subscriptionsAvailable } from './subscriptions.js';

const trackingKeys = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id', 'src', 'sck',
  'fbclid', 'fbp', 'fbc', 'gclid', 'ttclid', 'external_id', 'page_url', 'referrer',
  'event_id', 'initiate_checkout_event_id', 'purchase_event_id', 'session_id',
  'pt_xid', 'xcod', 'visitor_id', 'fbclid_at', 'add_payment_info_event_id',
  'offer', // página de vendas de upsell (/oferta/slug) onde a compra aconteceu
  'store', // produto da loja (/loja/p/slug) comprado pelo popup
  'wa', // link do áudio no WhatsApp (/r/TOKEN): de qual áudio veio a venda
] as const;

/** Mensagem do checkout quando o cartão da Efí está fora do ar ou lento: o Pix segue funcionando. */
export const CARD_UNAVAILABLE_MSG = 'O pagamento com cartão está instável agora. Pague com Pix: é aprovado na hora e o acesso chega no seu e-mail.';
/** Efí sem resposta (tempo esgotado) ou com erro do lado dela (5xx → 502 aqui). Recusa do banco NÃO entra aqui. */
export function isEfiCardOutage(e: any) {
  return e?.name === 'AbortError' || /aborted|timeout|fetch failed|ECONNRESET|ETIMEDOUT/i.test(String(e?.message ?? '')) || (e instanceof HttpError && e.status >= 500);
}

export const createOrderSchema = z.object({
  checkout_slug: z.string().regex(/^[a-z0-9-]{3,60}$/),
  customer: z.object({
    name: z.string().trim().min(3, 'Informe seu nome completo').max(120),
    email: z.string().trim().toLowerCase().email('E-mail inválido').max(160),
    phone: z.string().trim().max(30).optional().nullable(),
    document: z.string().trim().max(20).optional().nullable(),
  }),
  bump_ids: z.array(z.string().uuid()).max(10).default([]),
  coupon_code: z.string().trim().toUpperCase().max(40).optional().nullable(),
  tracking: z.record(z.string(), z.unknown()).optional().default({}),
  /** forma de pagamento escolhida no checkout (padrão Pix) */
  /** 'stripe' = cartão internacional (dólar, euro…) na página segura da Stripe */
  payment_method: z.enum(['pix', 'card', 'stripe']).optional().default('pix'),
  /** Stripe: moeda que o comprador escolheu no checkout (o servidor recalcula o valor) e idioma da página */
  currency: z.string().trim().toLowerCase().refine(isCurrency, 'Moeda inválida').optional(), // brl, usd, eur ou moeda local (mxn, ars…)
  lang: z.enum(['pt', 'en', 'es']).optional(),
  /** Stripe: o checkout mostra os campos do cartão na própria página (transparente) */
  embedded: z.boolean().optional(),
  /** Stripe transparente: o checkout montou os campos para guardar o cartão (produto com upsell de 1 clique) */
  save_card: z.boolean().optional(),
  /** cartão Efí: token gerado NO NAVEGADOR pela biblioteca oficial (o número do cartão nunca chega aqui) */
  card: z
    .object({
      payment_token: z.string().trim().min(10).max(200),
      tds_identifier: z.string().trim().min(10).max(100),
      installments: z.number().int().min(1).max(12).default(1),
    })
    .optional()
    .nullable(),
});
export type CreateOrderInput = z.infer<typeof createOrderSchema>;

function sanitizeTracking(raw: Record<string, unknown>) {
  const out: Record<string, string> = {};
  for (const k of trackingKeys) {
    const v = raw[k];
    if (typeof v === 'string' && v.length > 0) out[k] = v.slice(0, 500);
  }
  // fbc/fbp: só aceita formato oficial da Meta (nunca alterar o valor)
  if (out.fbc && !/^fb\.\d+\.\d+\.[A-Za-z0-9_-]+$/.test(out.fbc)) delete out.fbc;
  if (out.fbp && !/^fb\.\d+\.\d+\.\d+$/.test(out.fbp)) delete out.fbp;
  out.purchase_event_id ??= `purchase_${crypto.randomUUID()}`;
  return out;
}

/**
 * Order bumps exibidos no checkout: todo bump ATIVO ligado ao checkout, na ordem definida.
 * O produto adicional pode estar inativo (vendido só como adicional) e bumps antigos podem
 * apontar para o próprio produto principal — nenhum desses casos esconde a oferta.
 * Nome/descrição/imagem vêm do produto adicional quando o bump não define.
 */
export function visibleBumps(rows: any[] | null | undefined) {
  return (rows ?? [])
    .filter((cb) => cb?.bump?.active)
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))
    .map((cb) => ({
      ...cb.bump,
      title: cb.bump.title || cb.bump.product?.name || 'Oferta especial',
      description: cb.bump.description ?? cb.bump.product?.description ?? null,
      image_url: cb.bump.image_url || cb.bump.product?.image_url || null,
    }));
}

// Cache da configuração do checkout. Cada consulta ao Supabase é uma ida e volta pela internet:
// a página abre com o que está em memória e, se estiver "velho", atualiza em segundo plano
// (stale-while-revalidate). Qualquer alteração no painel limpa o cache na hora.
const checkoutCache = new Map<string, { at: number; data: any }>();
const refreshing = new Map<string, Promise<any>>();
const CHECKOUT_FRESH = 60_000; // até 1 min: usa direto
const CHECKOUT_STALE = 10 * 60_000; // até 10 min: usa e atualiza por trás; depois disso espera o banco
export function clearCheckoutCache() {
  checkoutCache.clear();
}

function refreshCheckout(slug: string) {
  let p = refreshing.get(slug);
  if (!p) {
    p = loadCheckoutFresh(slug)
      .then((data) => {
        checkoutCache.set(slug, { at: Date.now(), data });
        if (checkoutCache.size > 500) checkoutCache.delete(checkoutCache.keys().next().value!);
        return data;
      })
      .finally(() => refreshing.delete(slug));
    refreshing.set(slug, p);
  }
  return p;
}

/** Carrega checkout ativo com produto e bumps vinculados (em memória, atualizado em segundo plano). */
export async function loadCheckout(slug: string) {
  const hit = checkoutCache.get(slug);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < CHECKOUT_FRESH) return hit.data;
  if (hit && age < CHECKOUT_STALE) {
    void refreshCheckout(slug).catch(() => {}); // responde já; o próximo visitante pega o novo
    return hit.data;
  }
  return refreshCheckout(slug);
}

/** Plano do Clube à venda agora (banco sem a tabela de planos: null, e vale o preço do produto). */
async function clubPlanOnSale(productId: string): Promise<{ id: string; name: string; price_cents: number } | null> {
  const { data, error } = await supabase.from('club_plans').select('id, name, price_cents').eq('product_id', productId).eq('on_sale', true).maybeSingle();
  return error || !data ? null : (data as any);
}

async function loadCheckoutFresh(slug: string) {
  const checkout = must(
    await supabase
      .from('checkouts')
      .select('*, product:products(*), checkout_bumps(sort, bump:order_bumps(*, product:products(*)))') // produto do bump completo: inclui "assinatura" quando existir
      .eq('slug', slug)
      .eq('active', true)
      .maybeSingle(),
    'Checkout não encontrado',
  ) as any;
  if (!checkout.product?.active) throw new HttpError(404, 'Produto indisponível');
  const bumps = visibleBumps(checkout.checkout_bumps);
  // oferta do Clube: order bump automático em todos os checkouts da Prime (só com o Pix Automático ligado)
  try {
    const { clubBumpFor } = await import('./clubOffer.js');
    const cb = await clubBumpFor(checkout, subscriptionsAvailable(await isOwnerOrg(checkout.org_id ?? null)));
    if (cb && !bumps.some((b: any) => b.id === cb.id || b.product_id === cb.product_id)) bumps.push(cb);
  } catch {
    /* sem a oferta: segue com os order bumps de sempre */
  }
  // Clube (área de membros recorrente): o preço é o do plano à venda (fundador, padrão...) e fica travado na assinatura
  const clubPlan = checkout.product.club ? await clubPlanOnSale(checkout.product.id) : null;
  return { ...checkout, bumps, club_plan: clubPlan, price_cents: clubPlan?.price_cents ?? checkout.price_cents ?? checkout.product.price_cents };
}

async function findCoupon(code: string | null | undefined, orgId?: string | null): Promise<CouponRow | null> {
  if (!code) return null;
  // cupom vale só nos checkouts do produtor que o criou
  let q = supabase.from('coupons').select('*').eq('code', code);
  if (orgId) q = q.eq('org_id', orgId);
  const { data } = await q.maybeSingle();
  return (data as CouponRow) ?? null;
}

/**
 * Grava os itens do pedido. Todas as linhas vão com as MESMAS colunas: numa gravação em lote, a coluna que falta
 * numa linha vira NULL (e não o padrão), e "recurring" não aceita NULL. Antes, um pedido com o Clube (mensal)
 * + produtos avulsos perdia todos os itens (e a entrega). Se der erro, tenta de novo e registra no log.
 */
export async function saveOrderItems(rows: Array<Record<string, any> & { recurring?: boolean }>) {
  const anyRecurring = rows.some((r) => r.recurring);
  // sem item mensal: não manda a coluna (funciona mesmo em banco sem ela)
  const clean = rows.map(({ recurring, ...r }) => (anyRecurring ? { ...r, recurring: Boolean(recurring) } : r));
  for (let i = 0; i < 3; i++) {
    const { error } = await supabase.from('order_items').insert(clean);
    if (!error) return;
    logger.error({ err: error.message, order: rows[0]?.order_id, try: i + 1 }, 'Itens do pedido não gravados');
    await new Promise((r) => setTimeout(r, 400 * (i + 1)));
  }
  throw new HttpError(500, 'Não foi possível registrar os itens do pedido. Tente de novo.');
}

/** O gateway caiu (erro 5xx, queda de conexão ou demora), e não recusou os dados da venda. */
function gatewayDown(e: any) {
  return e?.efiStatus >= 500 || e?.efiConnection || /respondeu 5\d\d|Falha de conexão|Timeout|ECONNRESET|ETIMEDOUT|fetch failed/i.test(String(e?.message ?? ''));
}

/**
 * Gera o Pix no gateway escolhido e, se ele estiver fora do ar, no outro (Efí ↔ Woovi), sem o cliente perceber.
 * Só troca em venda sem split (o split de produtor só existe no gateway dele) e só no Pix.
 * O pedido passa a apontar para o gateway que gerou o Pix (a confirmação do pagamento vem de lá).
 */
async function chargeWithFallback(provider: PixProvider, input: CreateChargeInput): Promise<CreatedCharge> {
  try {
    return await provider.createCharge(input);
  } catch (e: any) {
    const otherName = provider.name === 'efi' ? 'woovi' : 'efi';
    if (input.split || (input.method && input.method !== 'pix') || !gatewayDown(e)) throw e;
    let other: PixProvider;
    try {
      other = getProvider(otherName as ProviderName);
    } catch {
      throw e; // o outro gateway não está configurado
    }
    logger.error({ orderId: input.orderId, from: provider.name, to: otherName, err: e?.message }, 'Gateway fora do ar: Pix gerado no outro gateway');
    const charge = await other.createCharge(input);
    await supabase.from('orders').update({ provider: otherName }).eq('id', input.orderId);
    void supabase.from('integration_logs').insert({ integration: 'pix', order_id: input.orderId, event: 'gateway_fallback', ok: true, message: `${provider.name} fora (${String(e?.message ?? '').slice(0, 200)}): Pix gerado na ${otherName}` }).then(() => {}, () => {});
    return charge;
  }
}

/** Opções internas (só o servidor define, nunca vêm do navegador). */
export interface QuoteOptions {
  /** preço do produto principal no lugar do preço do checkout (ex.: oferta adicional da área de membros) */
  mainPriceCents?: number;
}

export async function quote(slug: string, bumpIds: string[], couponCode?: string | null, opts: QuoteOptions = {}) {
  const checkout = await loadCheckout(slug);
  const lines: PriceLine[] = [
    {
      kind: 'main',
      name: checkout.product.name,
      price_cents: opts.mainPriceCents ?? checkout.price_cents,
      product_id: checkout.product.id,
      // Clube: o produto principal é a mensalidade (o acesso vale enquanto a assinatura estiver em dia)
      ...(checkout.product.club ? { recurring: true, monthly_cents: checkout.price_cents } : {}),
    },
  ];
  // assinatura mensal só vale com o Pix Automático ligado e em vendas da Prime; senão o bump é compra única
  const subsOn = checkout.bumps.some(bumpIsRecurring) && subscriptionsAvailable(await isOwnerOrg(checkout.org_id ?? null));
  for (const id of new Set(bumpIds)) {
    const b = checkout.bumps.find((x: any) => x.id === id);
    if (!b) throw new HttpError(400, 'Oferta adicional inválida');
    lines.push({ kind: 'bump', name: b.title, price_cents: b.price_cents, product_id: b.product_id, bump_id: b.id, ...(subsOn && bumpIsRecurring(b) ? { recurring: true, monthly_cents: bumpMonthlyCents(b) } : {}) });
  }
  const subtotal = lines.reduce((s, l) => s + l.price_cents, 0);
  let coupon: CouponRow | null = null;
  let discount = 0;
  let couponError: string | null = null;
  const exitOffer = isExitCode(couponCode) ? await exitOfferFor(checkout as any) : null;
  if (couponCode && isExitCode(couponCode)) {
    // cupom de saída (popup): código assinado, só deste checkout e dentro do prazo
    const c = exitOffer ? checkExitCode(couponCode, checkout.id) : ({ ok: false, reason: 'Cupom inválido' } as const);
    if (c.ok) {
      discount = Math.min(subtotal - 1, Math.round((subtotal * exitOffer!.percent) / 100));
      coupon = { id: null, code: couponCode.toUpperCase(), type: 'percent', value: exitOffer!.percent } as any;
    } else couponError = c.reason;
    return { checkout, lines, coupon, couponError, exit: Boolean(coupon), ...computeTotals(lines, discount) };
  }
  if (couponCode) {
    coupon = await findCoupon(couponCode, checkout.org_id ?? null);
    const c = checkCoupon(coupon, checkout.id, subtotal);
    if (c.ok) discount = c.discountCents;
    else {
      couponError = c.reason;
      coupon = null;
    }
  }
  return { checkout, lines, coupon, couponError, exit: false, ...computeTotals(lines, discount) };
}

/** Usos do cupom = pagos + Pix ainda válidos (das últimas 24 h). Bateu o limite: recusa. */
async function assertCouponAvailable(coupon: CouponRow) {
  const { count } = await supabase
    .from('orders')
    .select('id', { count: 'exact', head: true })
    .eq('coupon_id', coupon.id)
    .eq('status', 'pending')
    .gt('expires_at', new Date().toISOString())
    .gte('created_at', new Date(Date.now() - 24 * 3600_000).toISOString());
  if ((coupon.used_count ?? 0) + (count ?? 0) >= (coupon.max_uses ?? Infinity)) throw new HttpError(400, 'Cupom esgotado');
}

async function upsertCustomer(c: CreateOrderInput['customer']) {
  const row = { email: c.email, name: c.name, phone: storedPhone(c.phone), document: onlyDigits(c.document) || null };
  return must(await supabase.from('customers').upsert(row, { onConflict: 'email' }).select('id').single()) as { id: string };
}

/** Gera o pedido + Pix com as configurações do produtor dono do checkout (PayTracking, loja, taxas). */
export async function createOrder(input: CreateOrderInput, meta: { ip: string | null; userAgent: string | null; geo?: Record<string, string> }, opts: QuoteOptions = {}) {
  const ck = await loadCheckout(input.checkout_slug);
  return runAsOrg(ck.org_id ?? null, () => createOrderImpl(input, meta, opts));
}
async function createOrderImpl(input: CreateOrderInput, meta: { ip: string | null; userAgent: string | null; geo?: Record<string, string> }, opts: QuoteOptions) {
  const q = await quote(input.checkout_slug, input.bump_ids, input.coupon_code, opts);
  if (q.couponError) throw new HttpError(400, q.couponError);
  const { checkout } = q;

  const fields = checkout.fields ?? {};
  const doc = onlyDigits(input.customer.document);
  // CPF não é pedido no checkout; se vier (API), só é usado quando válido
  // cliente internacional (Stripe): telefone de fora não segue o formato brasileiro, então não é obrigatório
  if (fields.phone && input.payment_method !== 'stripe' && onlyDigits(input.customer.phone).length < 10) throw new HttpError(400, 'Telefone inválido');

  // produtor só vende com conta ativa e recebimento (split) liberado; a Prime vende sempre
  await assertCanSell(checkout.org_id);
  const method = input.payment_method ?? 'pix';
  const card = method === 'card' ? await cardAllowed(checkout.org_id) : null;
  // Stripe: só produtos da Prime (a conta Stripe é da Prime; não recebe em nome de produtores)
  const intl = method === 'stripe' ? await stripeAllowed(checkout.org_id, checkout.product) : null;
  // valor na moeda do comprador (US$/€/R$), recalculado aqui com a cotação e os preços fixos — nunca vem pronto do navegador
  const cur: Cur = input.currency ?? 'brl';
  const fxTotals = intl ? orderFx(checkout, q.lines, q.discountCents, cur) : null;
  if (intl && !fxTotals) throw new HttpError(400, 'Moeda indisponível no momento. Escolha outra moeda.');
  // lines = cada item com o valor na moeda (a página do pedido mostra igual ao checkout)
  // cartão guardado na Stripe (upsell de 1 clique): só no cartão digitado aqui, quando o checkout pediu
  const saveCard = Boolean(intl && input.embedded && intl.publishableKey && input.save_card);
  let fx = fxTotals ? { currency: cur, lang: input.lang ?? null, ...(saveCard ? { save_card: true } : {}), subtotal: fxTotals.subtotal, discount: fxTotals.discount, total: fxTotals.total, lines: q.lines.map((l, i) => ({ name: bumpName(checkout, l, input.lang), cents: fxTotals.items[i], kind: l.kind, bump_id: l.bump_id ?? null })) } : null;
  if (card && onlyDigits(input.customer.document).length !== 11 && onlyDigits(input.customer.document).length !== 14) throw new HttpError(400, 'Informe um CPF válido para pagar com cartão');
  if (card?.provider === 'efi') {
    if (!input.card) throw new HttpError(400, 'Dados do cartão incompletos. Preencha o cartão novamente.');
    if (onlyDigits(input.customer.document).length !== 11) throw new HttpError(400, 'Informe o CPF do titular do cartão');
  }
  // assinatura mensal (Pix Automático): só no Pix, sempre pela Efí, com CPF (exigência do Banco Central)
  const subLines = recurringLines(q.lines);
  const ownerSale = await isOwnerOrg(checkout.org_id); // em memória: venda da Prime não consulta produtor nem split
  // Pix Automático (débito mensal sozinho) só com ele ligado em Integrações; sem ele, o Clube renova pelo link todo mês
  const autoCharge = subLines.length > 0 && subscriptionsAvailable(ownerSale);
  if (subLines.length) {
    if (card || intl) throw new HttpError(400, 'A assinatura mensal é paga só no Pix. Escolha Pix ou desmarque a assinatura.');
    if (autoCharge && !isValidCpf(doc) && !isValidCnpj(doc)) throw new HttpError(400, 'Informe seu CPF para a assinatura mensal (Pix Automático)');
  }
  // gateway: assinatura com Pix Automático → Efí; cartão → o do cartão (Super Admin); Pix → o do produtor, senão o global, senão o do checkout
  const providerName = (autoCharge ? 'efi' : intl ? 'stripe' : card ? card.provider : ((ownerSale ? null : (await orgInfo(checkout.org_id))?.pix_provider) ?? globalProvider() ?? checkout.provider)) as ProviderName;
  // cartão Efí usa a API de Cobranças (sem certificado/chave Pix): não exige o Pix da Efí configurado
  const provider = card?.provider === 'efi' ? null : getProvider(providerName);
  const customer = await upsertCustomer(input.customer);

  // Sem cobrança duplicada: a mesma pessoa, no mesmo checkout, com o MESMO valor (e itens)
  // e um Pix ainda válido recebe de volta esse Pix. Valor diferente = cobrança nova (a anterior continua).
  const reuse = method === 'pix' ? await findReusablePix(checkout.id, customer.id, q) : null;
  if (reuse) return reuse;
  // cupom com limite de usos: conta também os Pix ainda abertos (sem isso, 100 Pix gerados juntos passariam no limite)
  if (q.coupon && q.coupon.max_uses != null) await assertCouponAvailable(q.coupon);

  // geo vem só do servidor (cabeçalhos da CDN), nunca do navegador
  const tracking: Record<string, string> = { ...sanitizeTracking(input.tracking), ...(meta.geo ?? {}) };
  if ((q as any).exit) tracking.exit_offer = '1'; // venda salva pelo cupom de saída (relatório)
  const waLink = await resolveWaTracking(tracking).catch(() => null); // veio do link do áudio? grava de qual

  const order = must(
    await supabase
      .from('orders')
      .insert({
        checkout_id: checkout.id,
        customer_id: customer.id,
        provider: providerName,
        subtotal_cents: q.subtotalCents,
        discount_cents: q.discountCents,
        total_cents: q.totalCents,
        coupon_id: q.coupon?.id ?? null,
        tracking,
        ip: meta.ip,
        user_agent: meta.userAgent?.slice(0, 400) ?? null,
        // comissão da plataforma calculada no servidor e congelada no pedido (R$ 0,00 para a Prime)
        ...(await feeFieldsFor(checkout.org_id ?? null, q.lines, q.totalCents)),
        ...(card || intl ? { payment_method: 'card' } : {}),
        ...(fx ? { fx } : {}),
      })
      .select('id, number, public_token, created_at')
      .single(),
  ) as { id: string; number: number; public_token: string; created_at: string };

  if (waLink) void supabase.from('orders').update({ audio_id: waLink.audio_id, wa_link_token: waLink.token }).eq('id', order.id).then(() => {}); // sem a coluna (SQL não rodado): fica só no tracking

  // itens gravados em paralelo com a geração do Pix (não precisa esperar um pelo outro)
  const itemsSaved = saveOrderItems(q.lines.map(({ monthly_cents: _m, ...l }) => ({ ...l, order_id: order.id })));
  itemsSaved.catch(() => {}); // o erro aparece no Promise.all abaixo; aqui só evita derrubar o processo

  try {
    // ---------------- cartão Efí (API de Cobranças): resposta na hora (aprovado / recusado / verificação do banco)
    if (card?.provider === 'efi') {
      const cc = input.card!;
      const cpf = onlyDigits(input.customer.document);
      const sp = ownerSale ? null : await splitFor(order.id);
      const r = await createEfiCardCharge({
        orderId: order.id,
        publicToken: order.public_token,
        description: `Pedido #${order.number} - ${checkout.product.name}`,
        totalCents: q.totalCents,
        installments: Math.min(cc.installments, card.maxInstallments),
        paymentToken: cc.payment_token,
        tdsIdentifier: cc.tds_identifier,
        customer: { name: input.customer.name, cpf, email: input.customer.email, phone: input.customer.phone },
        // produtor com cartão liberado: a parte dele vai direto para a conta Efí dele (payee_code)
        repasse: sp ? { payeeCode: String((await orgInfo(checkout.org_id))?.recipient?.payee_code ?? ''), fixedCents: sp.producerCents } : null,
      }).catch((e: any) => {
        // Efí fora do ar ou lenta (erro 5xx ou sem resposta em 20 s): não é recusa do banco → oferece o Pix
        if (isEfiCardOutage(e)) throw new HttpError(503, CARD_UNAVAILABLE_MSG, 'card_unavailable', `Cartão Efí indisponível: ${String(e?.message ?? e).slice(0, 200)}`);
        throw e;
      });
      await Promise.all([
        itemsSaved,
        supabase.from('orders').update({ provider_charge_id: r.chargeId, expires_at: new Date(Date.now() + 30 * 60_000).toISOString() }).eq('id', order.id),
        sp ? saveSplit(order.id, { gateway: 'efi', card: true, producerCents: sp.producerCents, platformCents: sp.platformCents }) : null,
      ]);
      void supabase.from('events').insert({ checkout_id: checkout.id, order_id: order.id, type: 'card_attempt', session_id: tracking.session_id ?? null, data: { status: r.raw } }).then(() => {});
      if (r.status === 'refused' || r.status === 'canceled') {
        await supabase.from('orders').update({ status: 'failed', error: `Cartão recusado${r.refusal ? `: ${r.refusal}` : ''}` }).eq('id', order.id);
        throw new HttpError(402, `Pagamento não aprovado${r.refusal ? `: ${r.refusal}` : ''}. Confira os dados do cartão, use outro cartão ou pague com Pix.`);
      }
      void dispatchTracking(order.id, 'sale.pending');
      const status = r.status === 'paid' ? ((await syncOrderWithProvider(order.id)) === 'paid' ? 'paid' : 'pending') : 'pending';
      return {
        token: order.public_token,
        order: {
          number: order.number,
          status,
          total_cents: q.totalCents,
          subtotal_cents: q.subtotalCents,
          discount_cents: q.discountCents,
          pix_code: null,
          pix_qr_image: null,
          payment_method: 'card',
          card_url: null,
          // verificação 3DS: o navegador envia o cliente para a tela do banco e ele volta para a página do pedido
          tds_challenge: r.challenge ?? null,
          expires_at: null,
          paid_at: null,
          created_at: new Date().toISOString(),
          items: q.lines.map((l) => ({ kind: l.kind, name: l.name, price_cents: l.price_cents, ...(l.kind === 'main' ? { image: checkout.product.image_url ? String(checkout.product.image_url).split('#')[0] : null } : {}) })),
          content_ids: [productCode(checkout.product.number)].filter(Boolean),
          external_id: tracking.external_id || tracking.pt_xid || customer.id,
          customer: { name: input.customer.name, email: input.customer.email, phone: storedPhone(input.customer.phone) },
          checkout: { slug: checkout.slug, name: checkout.name, theme: checkout.theme, metaPixelId: checkout.tracking?.metaPixelId ?? null },
          purchase_event_id: (tracking as any).purchase_event_id ?? null,
          delivery: [],
        },
      };
    }

    const charge = autoCharge
      ? // 1 QR Code: paga o pedido agora e autoriza a mensalidade no app do banco (Jornada 3 do Pix Automático)
        await issueAutoCharge({
          orderId: order.id,
          orderNumber: order.number,
          totalCents: q.totalCents,
          description: `Pedido #${order.number} - ${checkout.product.name}`,
          customer: { name: input.customer.name, email: input.customer.email, phone: input.customer.phone, document: doc },
          monthlyCents: monthlyCentsOf(q.lines),
          items: subLines,
          firstDue: addMonths(Date.now(), 1),
        })
      : await (async () => {
          const split = ownerSale ? null : await splitFor(order.id); // venda de produtor: a parte dele vai direto para o recebedor dele
          const chargeInput = (): CreateChargeInput => ({
          orderId: order.id,
          amountCents: q.totalCents,
          description: `Pedido #${order.number} - ${checkout.product.name}`,
          expiresInSeconds: pixExpiresMinutes() * 60, // validade real definida em Integrações (padrão 2 h)
          customer: { name: input.customer.name, email: input.customer.email, phone: input.customer.phone, document: doc || null },
          method: intl ? 'card' : (method as 'pix' | 'card'),
          cardInstallments: card?.maxInstallments,
          // Stripe: depois de pagar (ou desistir) o cliente volta para a página do pedido
          // transparente só com a chave publicável salva (senão, página da Stripe como antes)
          ...(intl ? { returnUrl: `${env.PUBLIC_URL}/pedido/${order.public_token}`, foreign: { currency: fx!.currency, amountCents: fx!.total }, lang: input.lang ?? null, embedded: Boolean(input.embedded && intl.publishableKey), saveCard } : {}),
          split,
        });
          try {
            return await chargeWithFallback(provider!, chargeInput());
          } catch (e) {
            // Stripe recusou a moeda local (peso mexicano…): refaz o mesmo pedido em dólar e o comprador segue pagando
            if (!intl || !fx || fx.currency === 'usd' || !stripeCurrencyRejected(e)) throw e;
            const usd = orderFx(checkout, q.lines, q.discountCents, 'usd');
            if (!usd) throw e;
            const from = fx.currency;
            fx = { ...fx, currency: 'usd', subtotal: usd.subtotal, discount: usd.discount, total: usd.total, lines: fx.lines.map((l, i) => ({ ...l, cents: usd.items[i] })) };
            await supabase.from('orders').update({ fx }).eq('id', order.id);
            logger.warn({ orderId: order.id, from, err: (e as Error)?.message }, 'Stripe recusou a moeda: pedido refeito em dólar');
            void supabase.from('integration_logs').insert({ integration: 'stripe', order_id: order.id, event: 'currency_fallback', ok: true, message: `Stripe recusou ${from.toUpperCase()} (${String((e as Error)?.message ?? '').slice(0, 200)}): cobrado em USD` }).then(() => {}, () => {});
            return await chargeWithFallback(provider!, chargeInput());
          }
        })();
    if (subLines.length) await createSubscriptionForOrder({ orderId: order.id, orgId: checkout.org_id ?? null, customerId: customer.id, lines: q.lines, recId: (charge as any).recId ?? null, plan: checkout.club_plan ?? null });
    // QR Code gerado aqui mesmo a partir do copia e cola: sai na hora, sem baixar imagem do gateway
    const qrImage = charge.pixCode ? ((await pixQrDataUrl(charge.pixCode)) ?? charge.qrImage) : null;
    const expiresAt = charge.expiresAt.toISOString();
    await Promise.all([
      itemsSaved,
      supabase
        .from('orders')
        .update({ provider_charge_id: charge.chargeId, pix_code: charge.pixCode || null, pix_qr_image: qrImage, expires_at: expiresAt, ...(charge.cardUrl ? { card_checkout_url: charge.cardUrl } : {}) })
        .eq('id', order.id),
      saveSplit(order.id, charge.splitInfo),
    ]);

    // MESMO valor (mesmo ticket) da mesma pessoa neste checkout: a cobrança anterior (ex.: Pix vencido)
    // é substituída por esta, para ficar só uma no painel. Valores diferentes ficam como estão.
    void supabase
      .from('orders')
      .update({ status: 'canceled', error: `Substituído pelo pedido ${productCode(order.number)}` })
      .eq('checkout_id', checkout.id)
      .eq('customer_id', customer.id)
      .eq('status', 'pending')
      .eq('total_cents', q.totalCents)
      .neq('id', order.id)
      .lt('created_at', order.created_at) // só as anteriores: dois envios simultâneos não se cancelam
      .then(() => {});
    void supabase.from('events').insert({ checkout_id: checkout.id, order_id: order.id, type: 'pix_generated', session_id: tracking.session_id ?? null, data: { total_cents: q.totalCents } }).then(() => {});
    // Rastreamento sem bloquear a resposta ao comprador
    void dispatchTracking(order.id, 'sale.pending');

    // a página do Pix abre já com estes dados (sem esperar outra consulta)
    return {
      token: order.public_token,
      order: {
        number: order.number,
        status: 'pending',
        total_cents: q.totalCents,
        subtotal_cents: q.subtotalCents,
        discount_cents: q.discountCents,
        pix_code: charge.pixCode || null,
        pix_qr_image: qrImage,
        payment_method: intl ? 'card' : method,
        intl: fx, // mesmo formato da página do pedido (GET /orders/:token)
        // Stripe transparente: o navegador confirma o cartão com isto (só quem criou o pedido recebe)
        stripe_client_secret: charge.clientSecret ?? null,
        card_url: charge.cardUrl ?? null,
        expires_at: expiresAt,
        paid_at: null,
        created_at: new Date().toISOString(),
        items: q.lines.map((l) => ({ kind: l.kind, name: l.name, price_cents: l.price_cents, ...(l.kind === 'main' ? { image: checkout.product.image_url ? String(checkout.product.image_url).split('#')[0] : null } : {}) })),
        content_ids: [productCode(checkout.product.number)].filter(Boolean),
        external_id: tracking.external_id || tracking.pt_xid || customer.id,
        customer: { name: input.customer.name, email: input.customer.email, phone: storedPhone(input.customer.phone) },
        checkout: { slug: checkout.slug, name: checkout.name, theme: checkout.theme, metaPixelId: checkout.tracking?.metaPixelId ?? null, international: Boolean(checkout.product?.international) },
        purchase_event_id: (tracking as any).purchase_event_id ?? null,
        delivery: [],
      },
    };
  } catch (e: any) {
    await supabase.from('orders').update({ status: 'failed', error: String(e?.detail ?? e?.message ?? e).slice(0, 500) }).eq('id', order.id);
    logger.error({ orderId: order.id, err: e?.detail ?? e?.message }, card ? 'Falha no pagamento com cartão' : 'Falha ao gerar PIX');
    throw e instanceof HttpError ? e : new HttpError(502, 'Não foi possível gerar o PIX. Tente novamente.');
  }
}

export async function loadOrderForTracking(orderId: string): Promise<OrderForTracking | null> {
  const { data } = await supabase
    .from('orders')
    .select('*, checkout:checkouts(slug), customer:customers(name, email, phone, document), items:order_items(kind, name, price_cents, product_id, bump_id, product:products(number))')
    .eq('id', orderId)
    .maybeSingle();
  if (!data) return null;
  const d: any = data;
  return { ...d, checkout_slug: d.checkout?.slug ?? null };
}

export async function dispatchTracking(orderId: string, event: PayTrackingEvent) {
  return withOrderOrg(orderId, () => dispatchTrackingImpl(orderId, event));
}
async function dispatchTrackingImpl(orderId: string, event: PayTrackingEvent) {
  try {
    const o = await loadOrderForTracking(orderId);
    if (o) await sendPayTracking(o, event);
  } catch (e) {
    logger.error({ err: e, orderId }, 'dispatchTracking falhou');
  }
}

/**
 * Envio recusado (ex.: PayTracking respondeu 403/5xx por alguns minutos): tenta de novo sozinho, só no
 * destino que falhou, com intervalos crescentes (5, 15, 45 min, ~2 h, ~7 h) até 6 tentativas, por até 7 dias
 * (prazo da Meta para eventos). Erros de configuração/dados (400, 404, 422) não são repetidos.
 */
const RETRY_MAX_FAILS = 6;
const RETRY_WINDOW_MS = 7 * 86400_000;
const NO_RETRY_STATUS = new Set([400, 404, 422]);
export const retryDelayMs = (fails: number) => 5 * 60_000 * 3 ** Math.max(0, fails - 1);

export async function retryFailedTracking(now = Date.now()) {
  const since = new Date(now - RETRY_WINDOW_MS).toISOString();
  const { data: failed } = await supabase.from('integration_logs').select('order_id, integration, event, http_status, created_at').eq('ok', false).gte('created_at', since).order('created_at', { ascending: true }).limit(1000);
  const fails = ((failed ?? []) as any[]).filter((l) => l.order_id && String(l.integration).startsWith('webhook:'));
  if (!fails.length) return 0;
  const orderIds = [...new Set(fails.map((l) => l.order_id))];
  const [{ data: oks }, { data: orders }] = await Promise.all([
    supabase.from('integration_logs').select('order_id, integration, event, created_at').eq('ok', true).in('order_id', orderIds),
    supabase.from('orders').select('id, status').in('id', orderIds),
  ]);
  const okKeys = new Set(((oks ?? []) as any[]).map((l) => `${l.order_id}|${l.integration}|${l.event}`));
  const statusOf = new Map(((orders ?? []) as any[]).map((o) => [o.id, o.status]));
  // agrupa por pedido + destino + evento
  const groups = new Map<string, { orderId: string; webhookId: string; event: PayTrackingEvent; count: number; last: number; lastStatus: number }>();
  for (const l of fails) {
    const key = `${l.order_id}|${l.integration}|${l.event}`;
    const g = groups.get(key) ?? { orderId: l.order_id, webhookId: String(l.integration).slice('webhook:'.length), event: l.event, count: 0, last: 0, lastStatus: 0 };
    g.count++;
    g.last = Math.max(g.last, new Date(l.created_at).getTime());
    g.lastStatus = Number(l.http_status ?? 0);
    groups.set(key, g);
  }
  let sent = 0;
  for (const [key, g] of groups) {
    if (okKeys.has(key)) continue; // já foi entregue depois
    if (g.count >= RETRY_MAX_FAILS || NO_RETRY_STATUS.has(g.lastStatus)) continue;
    if (now - g.last < retryDelayMs(g.count)) continue;
    const st = statusOf.get(g.orderId);
    if (!st) continue; // pedido excluído
    if (g.event === 'sale.pending' && st !== 'pending') continue; // não "volta" uma venda já paga/cancelada para pendente
    if (g.event === 'sale.approved' && st !== 'paid') continue; // reembolsado/estornado depois: vale o evento novo
    await withOrderOrg(g.orderId, async () => {
      const o = await loadOrderForTracking(g.orderId);
      if (o) await sendPayTracking(o, g.event, { onlyWebhookId: g.webhookId, attempt: g.count });
    });
    sent++;
    if (sent >= 30) break; // no máximo 30 por rodada
  }
  return sent;
}

/** Links de entrega (arquivos privados viram URL assinada de 7 dias). */
export async function deliveryItems(orderId: string): Promise<DeliveryItem[]> {
  const [{ data }, { data: ord }] = await Promise.all([
    supabase
      .from('order_items')
      .select('name, kind, product:products(image_url, delivery_type, delivery_url, delivery_note, members_enabled)')
      .eq('order_id', orderId)
      .order('kind', { ascending: false }), // "main" antes de "bump"
    supabase.from('orders').select('public_token').eq('id', orderId).maybeSingle(),
  ]);
  const items: DeliveryItem[] = [];
  for (const it of (data ?? []) as any[]) {
    const p = it.product;
    let url: string | null = null;
    // produto com área de membros: o acesso é a própria área (entra direto, sem senha, pelo link do pedido)
    if (p?.members_enabled && (ord as any)?.public_token) {
      items.push({ name: it.name, url: membersLink((ord as any).public_token), note: p?.delivery_note ?? null, image: p?.image_url ?? null, kind: it.kind });
      continue;
    }
    if (p?.delivery_type === 'link') url = isAppLink(p.delivery_url) ? appLink(p.delivery_url, (ord as any)?.public_token ?? '') : (p.delivery_url ?? null);
    if (p?.delivery_type === 'file' && p.delivery_url) {
      const { data: s } = await supabase.storage.from('deliverables').createSignedUrl(p.delivery_url, 60 * 60 * 24 * 7);
      url = s?.signedUrl ?? null;
    }
    items.push({ name: it.name, url, note: p?.delivery_note ?? null, image: p?.image_url ?? null, kind: it.kind });
  }
  return items;
}

export async function fulfill(orderId: string) {
  return withOrderOrg(orderId, () => fulfillImpl(orderId));
}
async function fulfillImpl(orderId: string) {
  const { data: o } = await supabase
    .from('orders')
    .select('id, number, public_token, total_cents, delivered_at, provider, fx, customer:customers(name, email), checkout:checkouts(theme)')
    .eq('id', orderId)
    .maybeSingle();
  const order: any = o;
  if (!order || order.delivered_at || !order.customer) return;
  // compra internacional: e-mail no idioma do comprador e valor na moeda que ele pagou
  const lang = mailLangOf(order);
  const fx = order.provider === 'stripe' && order.fx?.currency && order.fx.currency !== 'brl' ? order.fx : null;
  const ok = await sendDeliveryEmail({
    lang,
    paidMoney: fx ? foreignMoney(fx.total, fx.currency, lang) : null,
    orderId,
    orderCode: productCode(order.number),
    to: order.customer.email,
    name: order.customer.name ?? '',
    totalCents: order.total_cents,
    items: await deliveryItems(orderId),
    accessUrl: `${env.PUBLIC_URL}/pedido/${order.public_token}`,
    accent: order.checkout?.theme?.primaryColor,
    members: await ensureMemberAccess(orderId).catch(() => null), // login + senha da área de membros
  });
  if (ok) await supabase.from('orders').update({ delivered_at: new Date().toISOString() }).eq('id', orderId);
}

/**
 * Confirma pagamento SEMPRE consultando o gateway (nunca confia só no corpo do webhook).
 * Idempotente: só a primeira chamada efetiva dispara entrega e tracking.
 */
export async function syncOrderWithProvider(orderId: string): Promise<string> {
  return withOrderOrg(orderId, () => syncOrderImpl(orderId));
}
async function syncOrderImpl(orderId: string): Promise<string> {
  const { data } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle(); // '*': inclui payment_method quando existir
  const order: any = data;
  if (!order?.provider_charge_id) return 'not_found';
  const efiCard = order.payment_method === 'card' && order.provider === 'efi';
  const stripeCard = order.provider === 'stripe';
  // cartão (Efí/Stripe): pedido pago ainda é reconsultado para descobrir estorno ou contestação
  if (order.status === 'paid' && !efiCard && !stripeCard) return 'already_paid';

  let info: { status: string; paidAmountCents?: number };
  if (efiCard) {
    // cartão Efí (API de Cobranças): consulta o status direto na Efí — nunca confia só na notificação
    const c = await getEfiCardCharge(order.provider_charge_id);
    if (order.status === 'paid') {
      if (c.status === 'refunded' || c.status === 'chargeback') {
        const { data: changed } = await supabase.from('orders').update({ status: 'refunded', error: c.status === 'chargeback' ? 'Chargeback (contestação no cartão)' : 'Estornado na Efí' }).eq('id', orderId).eq('status', 'paid').select('id');
        if (changed?.length) {
          await (c.status === 'chargeback' ? recordChargeback(orderId) : recordRefund(orderId));
          void dispatchTracking(orderId, c.status === 'chargeback' ? 'sale.chargeback' : 'sale.refunded');
        }
        return c.status;
      }
      return 'already_paid';
    }
    if (c.status === 'refused' || c.status === 'canceled') {
      await supabase.from('orders').update({ status: 'failed', error: `Cartão recusado${c.reason ? `: ${c.reason}` : ''}` }).eq('id', orderId).eq('status', 'pending');
      return 'refused';
    }
    info = { status: c.status, paidAmountCents: c.totalCents };
  } else if (stripeCard) {
    // Stripe: status lido na própria Stripe com a nossa chave (o webhook só avisa)
    const c = await stripeProvider.getStripeCharge(order.provider_charge_id);
    if (order.status === 'paid') {
      if (c.status === 'refunded' || c.status === 'chargeback') {
        const { data: changed } = await supabase.from('orders').update({ status: 'refunded', error: c.status === 'chargeback' ? 'Chargeback (contestação no cartão)' : 'Estornado na Stripe' }).eq('id', orderId).eq('status', 'paid').select('id');
        if (changed?.length) {
          await (c.status === 'chargeback' ? recordChargeback(orderId) : recordRefund(orderId));
          void dispatchTracking(orderId, c.status === 'chargeback' ? 'sale.chargeback' : 'sale.refunded');
        }
        return c.status;
      }
      return 'already_paid';
    }
    // país de quem pagou e moeda/valor que a Stripe cobrou de fato: vão para a PayTracking/Meta na venda aprovada
    if (c.status === 'paid' && (c.country || c.paid)) {
      const { data: cur } = await supabase.from('orders').select('tracking').eq('id', orderId).maybeSingle();
      const extra = { ...(c.country ? { pay_country: c.country } : {}), ...(c.paid ? { paid_currency: c.paid.currency, paid_amount_minor: c.paid.amountMinor } : {}) };
      await supabase.from('orders').update({ tracking: { ...((cur as any)?.tracking ?? {}), ...extra } }).eq('id', orderId);
    }
    info = { status: c.status, paidAmountCents: c.paidBrlCents };
  } else {
    info = await getProvider(order.provider).getCharge(order.provider_charge_id);
  }
  if (info.status === 'paid' && order.status === 'canceled') {
    // o cliente pagou um Pix que o sistema tinha substituído (ainda válido no banco): dinheiro recebido
    // = acesso liberado. Reabre o pedido para a confirmação normal abaixo (entrega, nota, rastreamento).
    await supabase.from('orders').update({ status: 'pending', error: null }).eq('id', orderId).eq('status', 'canceled');
    logger.warn({ orderId }, 'Pix pago em pedido cancelado: pedido reaberto e confirmado');
  }
  if (info.status === 'paid') {
    if (info.paidAmountCents !== undefined && info.paidAmountCents < order.total_cents) {
      logger.warn({ orderId, paid: info.paidAmountCents, expected: order.total_cents }, 'Valor pago menor que o pedido');
      await supabase.from('orders').update({ error: `Valor pago (${info.paidAmountCents}) menor que o total` }).eq('id', orderId);
      return 'amount_mismatch';
    }
    const { data: transitioned, error } = await supabase.rpc('mark_order_paid', { p_order_id: orderId });
    if (error) throw new HttpError(500, error.message);
    if (transitioned) {
      // mensalidade paga pelo link: só financeiro, nota e acesso (não é venda de anúncio: sem PayTracking/WhatsApp de venda)
      const renewal = order.kind === 'renewal';
      await supabase.from('events').insert({ checkout_id: order.checkout_id, order_id: orderId, type: renewal ? 'subscription_renewal' : 'purchase', data: { total_cents: order.total_cents } });
      await onOrderPaid(orderId).catch((e) => logger.error({ err: e?.message, orderId }, 'Assinatura não ativada')); // libera 1 mês de acesso
      await Promise.allSettled([
        recordSale(orderId), // livro-razão: venda + comissão (uma vez por pedido)
        renewal ? onRenewalPaid(orderId) : fulfill(orderId),
        renewal ? null : dispatchTracking(orderId, 'sale.approved'),
        emitInvoice(orderId), // uma nota por venda (produto + order bumps)
        renewal ? null : deliveryItems(orderId).then((items) => sendWhatsAppApproved(orderId, items.map((it, i) => ({ ...it, kind: i === 0 ? 'main' : 'bump' })))),
        renewal ? null : scheduleUpsell(orderId), // upsell por áudio ~2 h depois (só quem não assina e não comprou)
      ]);
      return 'paid';
    }
    return 'already_paid';
  }
  if (info.status === 'expired' && order.status === 'pending') {
    // o pedido CONTINUA pendente no painel (vendas pendentes); só avisa os webhooks uma vez
    await notifyPixExpired(orderId, order.checkout_id);
    return 'expired';
  }
  return info.status;
}

export async function findOrderByCharge(provider: ProviderName, chargeId: string) {
  const { data } = await supabase.from('orders').select('id').eq('provider', provider).eq('provider_charge_id', chargeId).maybeSingle();
  return (data as { id: string } | null)?.id ?? null;
}

export async function resendDelivery(orderId: string) {
  await supabase.from('orders').update({ delivered_at: null }).eq('id', orderId).eq('status', 'paid');
  await fulfill(orderId);
}

/**
 * Pix vencido: o pedido permanece "pendente" (para recuperação e acompanhamento),
 * mas os webhooks (PayTracking etc.) recebem `sale.canceled` uma única vez.
 */
export async function notifyPixExpired(orderId: string, checkoutId: string | null) {
  const { count } = await supabase.from('events').select('id', { count: 'exact', head: true }).eq('order_id', orderId).eq('type', 'pix_expired');
  if (count) return false;
  await supabase.from('events').insert({ order_id: orderId, checkout_id: checkoutId, type: 'pix_expired', data: {} });
  void dispatchTracking(orderId, 'sale.canceled');
  return true;
}

/**
 * Pix vencido → novo Pix com UM toque, sem preencher nada de novo.
 * Gera uma nova cobrança para a mesma compra (mesmos itens, preço e cupom já aplicados);
 * o pedido antigo é encerrado como "cancelado" (substituído) para não duplicar vendas pendentes.
 * Se o Pix atual ainda estiver válido, devolve o mesmo pedido.
 */
export async function renewOrder(token: string): Promise<{ token: string; renewed: boolean }> {
  const { data } = await supabase
    .from('orders')
    .select('*, customer:customers(name, email, phone, document), items:order_items(*)') // '*': inclui assinatura (kind, subscription_id, recurring) quando existir
    .eq('public_token', token)
    .maybeSingle();
  const old: any = data;
  if (!old) throw new HttpError(404, 'Pedido não encontrado');
  if (old.status === 'paid') return { token: old.public_token, renewed: false };
  if (old.status === 'canceled') {
    // link antigo de um Pix já renovado: segue para o pedido mais novo dessa compra
    const { data: next } = await supabase.from('orders').select('public_token').eq('tracking->>renewed_from', old.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (next) return renewOrder((next as any).public_token);
  }
  // Pix que falhou ao gerar (gateway fora do ar): dá para gerar de novo, com os mesmos itens e valor. Cartão recusado não.
  const failedPix = old.status === 'failed' && old.payment_method !== 'card';
  if (old.status !== 'pending' && !failedPix) throw new HttpError(400, 'Este pedido não pode mais ser pago. Faça um novo pedido pelo checkout.');
  if (failedPix) {
    // já foi recuperado antes: segue para o Pix novo dessa compra
    const { data: next } = await supabase.from('orders').select('public_token, status').eq('tracking->>renewed_from', old.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (next && (next as any).status !== 'failed') return renewOrder((next as any).public_token);
    if (!(old.items ?? []).length) throw new HttpError(400, 'Pedido sem itens: faça um novo pedido pelo checkout.');
  }
  if (!failedPix && old.expires_at && new Date(old.expires_at).getTime() > Date.now() + 30_000) return { token: old.public_token, renewed: false };

  const { data: ck } = await supabase.from('checkouts').select('id, slug, name, provider, pix_expires_minutes, theme, tracking, product:products(name, number)').eq('id', old.checkout_id).maybeSingle();
  const checkout: any = ck;
  if (!checkout) throw new HttpError(404, 'Checkout não encontrado');
  const ckOrg = await orgOfOrder(old.id);
  await assertCanSell(ckOrg);
  // pedido com assinatura (Pix Automático): o novo Pix também pede a autorização, sempre pela Efí
  const subItems = ((old.items ?? []) as any[]).filter((i) => i.recurring);
  const withSub = Boolean(old.subscription_id) && subItems.length > 0;
  const provider = getProvider((withSub ? 'efi' : ((await orgInfo(ckOrg))?.pix_provider ?? globalProvider() ?? checkout.provider)) as ProviderName);

  const tracking = { ...(old.tracking ?? {}), renewed_from: old.id };
  const order = must(
    await supabase
      .from('orders')
      .insert({
        checkout_id: old.checkout_id,
        customer_id: old.customer_id,
        provider: provider.name,
        subtotal_cents: old.subtotal_cents,
        discount_cents: old.discount_cents,
        total_cents: old.total_cents,
        coupon_id: old.coupon_id,
        tracking,
        ip: old.ip,
        user_agent: old.user_agent,
        recovery_sent_at: new Date().toISOString(), // a pessoa já voltou: sem novo e-mail de recuperação
        ...(old.kind && old.kind !== 'sale' ? { kind: old.kind } : {}),
        ...(withSub ? { subscription_id: old.subscription_id } : {}),
        ...(await feeFieldsFor(ckOrg, old.items ?? [], old.total_cents)),
      })
      .select('id, number, public_token')
      .single(),
  ) as { id: string; number: number; public_token: string };
  const itemsSaved = saveOrderItems(old.items.map((i: any) => ({ kind: i.kind, name: i.name, price_cents: i.price_cents, product_id: i.product_id, bump_id: i.bump_id, recurring: i.recurring, order_id: order.id })));
  itemsSaved.catch(() => {}); // o erro aparece no Promise.all abaixo; aqui só evita derrubar o processo

  try {
    const description = `Pedido #${order.number} - ${checkout.product?.name ?? checkout.name}`;
    const customer = { name: old.customer?.name ?? '', email: old.customer?.email ?? '', phone: old.customer?.phone ?? null, document: old.customer?.document ?? null };
    let charge: Awaited<ReturnType<typeof provider.createCharge>> & { recId?: string | null };
    if (withSub) {
      const { data: sub } = await supabase.from('subscriptions').select('price_cents, rec_status, origin_order_id').eq('id', old.subscription_id).maybeSingle();
      // a autorização mensal (Pix Automático) exige CPF/CNPJ válido (Banco Central). Sem ele — ex.: compra feita
      // quando o Pix Automático estava desligado — gera o Pix normal e a mensalidade renova pelo link, em vez de falhar.
      const doc = onlyDigits(customer.document);
      const needsAuth = (sub as any)?.rec_status !== 'APROVADA' && pixAutoConfig().enabled && (isValidCpf(doc) || isValidCnpj(doc));
      charge = needsAuth
        ? await issueAutoCharge({ orderId: order.id, orderNumber: order.number, totalCents: old.total_cents, description, customer, monthlyCents: (sub as any)?.price_cents ?? subItems.reduce((n, i) => n + i.price_cents, 0), items: subItems, firstDue: addMonths(Date.now(), 1) })
        : await provider.createCharge({ orderId: order.id, amountCents: old.total_cents, description, expiresInSeconds: pixExpiresMinutes() * 60, customer });
      // a assinatura passa a apontar para o pedido novo (o antigo foi substituído)
      await supabase
        .from('subscriptions')
        .update({ ...((sub as any)?.origin_order_id === old.id ? { origin_order_id: order.id } : { renewal_order_id: order.id }), ...(charge.recId ? { rec_id: charge.recId, rec_status: 'CRIADA' } : {}), updated_at: new Date().toISOString() })
        .eq('id', old.subscription_id);
      if (charge.recId) await supabase.from('orders').update({ rec_id: charge.recId }).eq('id', order.id);
    } else {
      charge = await chargeWithFallback(provider, { orderId: order.id, amountCents: old.total_cents, description, expiresInSeconds: pixExpiresMinutes() * 60, customer, split: await splitFor(order.id) });
    }
    void saveSplit(order.id, charge.splitInfo);
    const qrImage = (await pixQrDataUrl(charge.pixCode)) ?? charge.qrImage;
    const expiresAt = charge.expiresAt.toISOString();
    await Promise.all([
      itemsSaved,
      supabase.from('orders').update({ provider_charge_id: charge.chargeId, pix_code: charge.pixCode, pix_qr_image: qrImage, expires_at: expiresAt }).eq('id', order.id),
      supabase.from('orders').update({ status: 'canceled', error: `${failedPix ? 'Pix gerado de novo' : 'Pix renovado'} no pedido ${productCode(order.number)}` }).eq('id', old.id).in('status', ['pending', 'failed']),
      // a tentativa de recuperação já feita conta para o novo pedido (não reinicia os lembretes);
      // o Pix que falhou nunca chegou ao cliente: os lembretes começam do 1º
      supabase.from('events').insert([
        { checkout_id: old.checkout_id, order_id: order.id, type: 'pix_generated', data: { total_cents: old.total_cents, renewed_from: old.id } },
        ...(failedPix
          ? []
          : [
              { checkout_id: old.checkout_id, order_id: order.id, type: 'wa_recovery', data: { attempt: 'renewed' } },
              { checkout_id: old.checkout_id, order_id: order.id, type: 'wa_recovery', data: { attempt: 'renewed' } },
            ]),
      ]),
    ]);
    return { token: order.public_token, renewed: true };
  } catch (e: any) {
    await supabase.from('orders').update({ status: 'failed', error: String(e?.message ?? e).slice(0, 500) }).eq('id', order.id);
    logger.error({ orderId: order.id, err: e?.message }, 'Falha ao renovar PIX');
    throw e instanceof HttpError ? e : new HttpError(502, 'Não foi possível gerar o novo Pix. Tente novamente.');
  }
}

/** Oferta de upsell para um pedido pago (null se não houver ou se já foi comprada). */
type UpsellOrder = { id: string; status: string; provider?: string | null; fx?: any; tracking?: any; customer_id?: string | null; org_id?: string | null; items: { kind: string; product_id?: string | null }[] };
/** Oferta da página de obrigado: o upsell do produto; sem ele (ou já aproveitado), a oferta do Clube. */
export async function upsellOfferFor(order: UpsellOrder) {
  // pedido de produtor: só as ofertas do próprio produto dele (nada da sequência geral, funil padrão ou Clube da Prime)
  const owner = await isOwnerOrg(order.org_id !== undefined ? order.org_id : await orgOfOrder(order.id));
  // sequência de upsells ligada (todos os produtos): ela decide; undefined = desligada, segue o funil antigo
  const seq = await sequenceOfferFor(order, owner).catch(() => undefined);
  if (seq !== undefined) return seq;
  if (order.provider === 'stripe') return null; // internacional: só a sequência de 1 clique (nada de Pix ou páginas em português)
  // recusou o upsell → downsell (oferta menor) do funil, se houver
  const down = await downsellOfferFor(order).catch(() => null);
  if (down) return down;
  const own = await productUpsellFor(order);
  if (own || order.status !== 'paid' || order.tracking?.upsell_of || !owner) return own;
  const main = order.items.find((i) => i.kind === 'main')?.product_id;
  if (!main) return null;
  // funil padrão: página de vendas do upsell para todo produto sem upsell próprio
  const def = await defaultUpsellOffer(order, main).catch(() => null);
  return def ?? clubThanksOffer(order, main);
}
async function productUpsellFor(order: UpsellOrder) {
  if (order.status !== 'paid' || order.tracking?.upsell_of) return null; // pedido de upsell não oferece outro upsell
  const mainProduct = order.items.find((i) => i.kind === 'main')?.product_id;
  if (!mainProduct) return null;
  const sel = 'id, headline, title, description, image_url, price_cents, compare_at_cents, cta_text, active, offer:products!upsells_offer_product_id_fkey(name, description, image_url)';
  const q = (s: string) => supabase.from('upsells').select(s).eq('product_id', mainProduct).eq('active', true).maybeSingle();
  // com a página de vendas (redirecionamento); sem o SQL novo, só o popup
  let r = await q(`${sel}, page:upsell_pages(slug, active)`);
  if (r.error) r = await q(sel);
  const up: any = r.data;
  if (!up) return null;
  const page = up.page?.active && up.page?.slug ? (up.page.slug as string) : null;
  if (page && order.customer_id) {
    // já comprou pela página de vendas: não oferece de novo
    const { data: bought } = await supabase.from('orders').select('id').eq('customer_id', order.customer_id).eq('status', 'paid').eq('tracking->>offer', page).limit(1);
    if (bought?.length) return null;
  }
  const { data: prev } = await supabase.from('orders').select('public_token, status').eq('tracking->>upsell_of', order.id).in('status', ['pending', 'paid']).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if ((prev as any)?.status === 'paid') return null;
  return {
    id: up.id,
    headline: up.headline || 'Espere! Seu pedido pode ficar ainda melhor',
    title: up.title || up.offer?.name || 'Oferta especial',
    description: up.description ?? up.offer?.description ?? null,
    image_url: up.image_url || up.offer?.image_url || null,
    price_cents: up.price_cents,
    compare_at_cents: up.compare_at_cents ?? null,
    cta_text: up.cta_text || null,
    pending_token: (prev as any)?.public_token ?? null,
    /** página de vendas upsell: a página do pedido redireciona para /oferta/{page_slug}?o={token} */
    page_slug: page,
  };
}

/**
 * Sequência de upsells (Funil de vendas → Sequência): a próxima oferta que a pessoa ainda não comprou nem recusou.
 * Vale também na página do pedido de upsell já pago (a oferta seguinte aparece depois do Pix dele).
 * undefined = sequência desligada (usa o funil antigo); null = acabou a sequência (mostra só o acesso).
 */
async function sequenceOfferFor(order: UpsellOrder, owner = true) {
  // pedido de upsell: a sequência é a do pedido original (raiz)
  let root: any = order;
  if (order.tracking?.upsell_of) {
    if (order.tracking?.seq_step == null || order.status !== 'paid') return null; // upsell antigo (fora da sequência) ou Pix aberto
    const { data } = await supabase.from('orders').select('id, status, customer_id, provider, provider_charge_id, fx, tracking, items:order_items(kind, product_id)').eq('id', order.tracking.upsell_of).maybeSingle();
    root = data;
    if (!root) return null;
  }
  // internacional (Stripe): upsell de 1 clique só se o cartão da compra ficou guardado; sem isso, nada
  const intl = root.provider === 'stripe';
  if (intl && (!root.fx?.save_card || !String(root.provider_charge_id ?? '').startsWith('pi_') || !root.fx?.currency || root.fx.currency === 'brl')) return null;
  const mainProduct = (root.items ?? []).find((i: any) => i.kind === 'main')?.product_id;
  if (!mainProduct) return intl ? null : undefined;
  // internacional: sem Upsell 2/3, vale só o Upsell 1 do produto
  const offers = (await sequenceOffers(mainProduct, owner)) ?? (intl ? await upsellOneOnly(mainProduct) : undefined);
  if (!offers) return intl ? null : undefined; // sem sequência: funil antigo
  if (order.status !== 'paid' || root.status !== 'paid') return null;
  const [{ data: kids }, { data: ev }] = await Promise.all([
    supabase.from('orders').select('public_token, status, tracking').eq('tracking->>upsell_of', root.id).in('status', ['pending', 'paid']),
    supabase.from('events').select('type, data').eq('order_id', root.id).in('type', ['seq_declined', 'upsell_declined']),
  ]);
  const evs = (ev ?? []) as any[];
  const declined = new Set(evs.filter((e) => e.type === 'seq_declined').map((e) => Number(e.data?.step)));
  if (evs.some((e) => e.type === 'upsell_declined')) declined.add(0); // "Não quero, obrigado" da página de vendas (upsell 1)
  const ofStep = (i: number) => ((kids ?? []) as any[]).filter((o) => String(o.tracking?.seq_step) === String(i));
  const { ownedProductIds } = await import('./members.js');
  const owned = root.customer_id ? await ownedProductIds(root.customer_id).catch(() => new Set<string>()) : new Set<string>();
  for (let i = 0; i < offers.length; i++) {
    const o = offers[i];
    if (!o || !o.active || o.offer_product_id === mainProduct) continue;
    const rows = ofStep(i);
    if (declined.has(i) || rows.some((r) => r.status === 'paid')) continue; // já respondeu esta oferta
    if (owned.has(o.offer_product_id)) continue; // já tem o produto (comprou pela página de vendas, antes...): pula
    const { data: p } = await supabase.from('products').select('name, description, image_url, active, international').eq('id', o.offer_product_id).maybeSingle();
    if (!(p as any)?.active) continue;
    if (intl) {
      // nunca oferece produto em português para quem comprou no internacional
      if (!(p as any).international) continue;
      const fx = intlUpsellPrice(o.price_cents, o.compare_at_cents ?? null, root.fx.currency);
      if (!fx) continue; // moeda sem cotação agora
      return {
        id: `seq-${i}`,
        headline: '', // a página escreve no idioma do comprador
        title: (p as any).name,
        description: (p as any).description || null,
        image_url: o.image_url || (p as any).image_url || null,
        price_cents: o.price_cents,
        compare_at_cents: o.compare_at_cents ?? null,
        cta_text: null,
        pending_token: null, // cartão: cada "sim" cobra de novo (o pedido aberto anterior é cancelado)
        page_slug: null,
        offer_product_id: o.offer_product_id,
        root_id: root.id as string,
        step: i,
        intl: { currency: root.fx.currency as string, lang: (root.fx.lang as string | null) ?? null, price: fx.price, compare_at: fx.compare_at, one_click: true },
      };
    }
    return {
      id: `seq-${i}`,
      headline: o.headline || 'Espere! Seu pedido pode ficar ainda melhor',
      title: o.title || (p as any).name,
      description: o.description || (p as any).description || null,
      image_url: o.image_url || (p as any).image_url || null,
      price_cents: o.price_cents,
      compare_at_cents: o.compare_at_cents ?? null,
      cta_text: o.cta_text || null,
      pending_token: rows.find((r) => r.status === 'pending')?.public_token ?? null, // aceitou e não pagou: reabre o mesmo Pix
      page_slug: o.page_slug ?? null, // upsell 1 com página de vendas: redireciona para ela
      offer_product_id: o.offer_product_id,
      root_id: root.id as string,
      step: i,
    };
  }
  return null;
}

/** Upsell 1 do produto como sequência de uma oferta só (internacional sem Upsell 2/3). */
async function upsellOneOnly(mainProduct: string): Promise<SeqOffer[] | undefined> {
  const { data } = await supabase.from('upsells').select('*').eq('product_id', mainProduct).eq('active', true).maybeSingle();
  const u: any = data;
  return u ? [{ active: true, offer_product_id: u.offer_product_id, price_cents: u.price_cents, compare_at_cents: u.compare_at_cents, image_url: u.image_url, page_slug: null }] : undefined;
}
/** Preço do upsell na moeda da compra (mesma cotação e margem do checkout internacional). */
function intlUpsellPrice(brlCents: number, compareBrl: number | null, currency: string) {
  if (!isCurrency(currency)) return null;
  const st = stripeConfig();
  const fx = { rates: st.rates, margin: st.margin };
  const price = toForeign(brlCents, currency, fx);
  if (!price) return null;
  const cmp = compareBrl && compareBrl > brlCents ? toForeign(compareBrl, currency, fx) : null;
  return { price, compare_at: cmp && cmp > price ? cmp : null };
}
/** Produto principal internacional tem upsell que dá para oferecer com 1 clique? (o checkout guarda o cartão) */
export async function intlUpsellReady(mainProduct: string | null | undefined) {
  if (!mainProduct) return false;
  const offers = (await sequenceOffers(mainProduct).catch(() => undefined)) ?? (await upsellOneOnly(mainProduct).catch(() => undefined));
  const ids = (offers ?? []).filter((o) => o?.active && o.offer_product_id !== mainProduct).map((o) => o!.offer_product_id);
  if (!ids.length) return false;
  const { data } = await supabase.from('products').select('id').in('id', ids).eq('active', true).eq('international', true);
  return Boolean(data?.length);
}

type SeqOffer = { active: boolean; offer_product_id: string; price_cents: number; compare_at_cents?: number | null; headline?: string | null; title?: string | null; description?: string | null; image_url?: string | null; cta_text?: string | null; page_slug?: string | null };
/**
 * Ofertas da sequência para o produto principal:
 * 1º) a do produto (Upsell 1 = upsell do produto; Upsell 2 e 3 no card do produto), se tiver Upsell 2 ou 3 ligado;
 * 2º) a sequência geral (Funil de vendas), se estiver ligada; senão undefined (funil antigo).
 */
async function sequenceOffers(mainProduct: string, owner = true): Promise<(SeqOffer | null)[] | undefined> {
  const { productSeqOffers, getFunnelSequence } = await import('./funnels.js');
  const own = await productSeqOffers(mainProduct).catch(() => [null, null]);
  if (own.some((o) => o?.active)) {
    let r = await supabase.from('upsells').select('*, page:upsell_pages(slug, active)').eq('product_id', mainProduct).eq('active', true).maybeSingle();
    if (r.error) r = await supabase.from('upsells').select('*').eq('product_id', mainProduct).eq('active', true).maybeSingle();
    const u: any = r.data;
    const first: SeqOffer | null = u ? { active: true, offer_product_id: u.offer_product_id, price_cents: u.price_cents, compare_at_cents: u.compare_at_cents, headline: u.headline, title: u.title, description: u.description, image_url: u.image_url, cta_text: u.cta_text, page_slug: u.page?.active && u.page?.slug ? u.page.slug : null } : null;
    return [first, ...own];
  }
  if (!owner) return undefined; // sequência geral (produtos da Prime) não vale para produtor
  const cfg = await getFunnelSequence();
  if (cfg.enabled && cfg.offers.some((o) => o.active)) return cfg.offers;
  return undefined;
}

/**
 * Downsell (Funil de vendas): aparece depois que a pessoa recusa o upsell ("Não quero"). Some quando ela recusa
 * o downsell também ou quando já comprou o upsell/downsell deste pedido.
 */
async function downsellOfferFor(order: UpsellOrder) {
  if (order.status !== 'paid' || order.tracking?.upsell_of) return null;
  const mainProduct = order.items.find((i) => i.kind === 'main')?.product_id;
  if (!mainProduct) return null;
  const { data: ev } = await supabase.from('events').select('type').eq('order_id', order.id).in('type', ['upsell_declined', 'downsell_declined']);
  const types = new Set(((ev ?? []) as any[]).map((e) => e.type));
  if (!types.has('upsell_declined') || types.has('downsell_declined')) return null;
  const { downsellFor } = await import('./funnels.js');
  const d = await downsellFor(mainProduct);
  if (!d) return null;
  const { data: prev } = await supabase.from('orders').select('public_token, status, tracking').eq('tracking->>upsell_of', order.id).in('status', ['pending', 'paid']).order('created_at', { ascending: false });
  const rows = (prev ?? []) as any[];
  if (rows.some((o) => o.status === 'paid')) return null; // já levou o upsell ou o downsell
  const pendingDown = rows.find((o) => o.tracking?.downsell === '1');
  return {
    id: `down-${d.funnelId}`,
    headline: d.headline || 'Espera! Tenho uma condição ainda melhor',
    title: d.title || d.product.name,
    description: d.description || d.product.description || null,
    image_url: d.image_url || d.product.image_url || null,
    price_cents: d.price_cents,
    compare_at_cents: d.compare_at_cents ?? null,
    cta_text: d.cta_text || null,
    pending_token: pendingDown?.public_token ?? null,
    page_slug: null,
    offer_product_id: d.offer_product_id as string,
  };
}

/** Funil padrão: depois do Pix pago, vai para a página de vendas escolhida (se a pessoa ainda não tem o produto dela). */
async function defaultUpsellOffer(order: { id: string; customer_id?: string | null }, mainProduct: string) {
  const { getDefaultFunnel } = await import('./funnels.js');
  const def = await getDefaultFunnel();
  if (!def.enabled || !def.upsell_page_slug || !order.customer_id) return null;
  const { data: pg } = await supabase.from('upsell_pages').select('slug, active, title, checkout:checkouts(product_id, price_cents, product:products(name, description, image_url, price_cents, club))').eq('slug', def.upsell_page_slug).maybeSingle();
  const page: any = pg;
  if (!page?.active || !page.checkout?.product_id || page.checkout.product_id === mainProduct) return null;
  // já tem o produto da página (comprou antes ou é assinante): não oferece
  const { ownedProductIds } = await import('./members.js');
  if ((await ownedProductIds(order.customer_id)).has(page.checkout.product_id)) return null;
  const prod = page.checkout.product ?? {};
  return { id: `page-${page.slug}`, headline: 'Oferta especial', title: prod.name ?? page.title, description: prod.description ?? null, image_url: prod.image_url ?? null, price_cents: page.checkout.price_cents ?? prod.price_cents, compare_at_cents: null, cta_text: null, pending_token: null, page_slug: page.slug as string };
}

/** Página de obrigado sem upsell próprio: oferece o Clube (página de vendas com o desconto do canal). */
async function clubThanksOffer(order: { id: string; customer_id?: string | null }, mainProduct: string) {
  try {
    const { getClubOffer, clubProduct, ownsClub } = await import('./clubOffer.js');
    const cfg = await getClubOffer();
    if (!cfg.enabled || !cfg.channels.thanks || !order.customer_id) return null;
    const p = await clubProduct(cfg);
    if (!p || p.id === mainProduct) return null;
    const { data: page } = await supabase.from('upsell_pages').select('slug, active').eq('slug', cfg.page_slug).maybeSingle();
    if (!(page as any)?.active) return null;
    if (await ownsClub(order.customer_id)) return null;
    return { id: `clube-${p.id}`, headline: 'Oferta especial', title: p.name, description: p.description ?? null, image_url: p.image_url ?? null, price_cents: p.monthly_cents, compare_at_cents: null, cta_text: null, pending_token: null, page_slug: cfg.page_slug };
  } catch {
    return null;
  }
}

/**
 * Cliente aceitou o upsell: cria um pedido novo só com o produto oferecido (Pix próprio),
 * com os dados do comprador do pedido original (nada para preencher). Idempotente.
 */
export async function createUpsellOrder(parentToken: string): Promise<{ token: string; client_secret?: string | null; status?: string }> {
  const { data } = await supabase
    .from('orders')
    .select('id, status, provider, provider_charge_id, fx, org_id, checkout_id, customer_id, tracking, ip, user_agent, customer:customers(name, email, phone, document), items:order_items(kind, product_id)')
    .eq('public_token', parentToken)
    .maybeSingle();
  const parent: any = data;
  if (!parent) throw new HttpError(404, 'Pedido não encontrado');
  const offer = await upsellOfferFor(parent);
  if (!offer) throw new HttpError(400, 'Esta oferta não está mais disponível');
  if ((offer as any).intl) return createIntlUpsellOrder(parent, offer as any); // internacional: 1 clique no mesmo cartão
  if (offer.pending_token) return renewOrder(offer.pending_token); // já aceitou antes: reabre (ou renova) o mesmo Pix

  const isDown = String(offer.id).startsWith('down-'); // downsell do funil: o produto vem da oferta
  const isSeq = String(offer.id).startsWith('seq-'); // sequência de upsells: o produto vem da oferta
  const { data: up } = isDown || isSeq ? { data: { offer_product_id: (offer as any).offer_product_id } } : await supabase.from('upsells').select('offer_product_id').eq('id', offer.id).single();
  const { data: ck } = await supabase.from('checkouts').select('id, name, provider, pix_expires_minutes').eq('id', parent.checkout_id).maybeSingle();
  const checkout: any = ck;
  if (!checkout || !up) throw new HttpError(404, 'Oferta indisponível');
  const provider = getProvider((globalProvider() ?? checkout.provider) as ProviderName);
  const { initiate_checkout_event_id: _ic, add_payment_info_event_id: _api, purchase_event_id: _pe, event_id: _e, renewed_from: _r, downsell: _d, seq_step: _s, ...keep } = parent.tracking ?? {};
  // sequência: o pedido novo fica ligado ao pedido original (raiz), com o número da oferta (0, 1 ou 2)
  const tracking: Record<string, unknown> = { ...keep, upsell_of: isSeq ? (offer as any).root_id : parent.id, purchase_event_id: `purchase_${crypto.randomUUID()}`, ...(isDown ? { downsell: '1' } : {}), ...(isSeq ? { seq_step: String((offer as any).step) } : {}) };

  const order = must(
    await supabase
      .from('orders')
      .insert({
        checkout_id: parent.checkout_id,
        customer_id: parent.customer_id,
        provider: provider.name,
        subtotal_cents: offer.price_cents,
        discount_cents: 0,
        total_cents: offer.price_cents,
        tracking,
        ip: parent.ip,
        user_agent: parent.user_agent,
        recovery_sent_at: new Date().toISOString(), // upsell não entra na recuperação por e-mail
        ...(await feeFieldsFor(await orgOfOrder(parent.id), [{ kind: 'main', price_cents: offer.price_cents }], offer.price_cents)),
      })
      .select('id, number, public_token')
      .single(),
  ) as { id: string; number: number; public_token: string };
  const itemsSaved = supabase.from('order_items').insert({ order_id: order.id, kind: 'main', name: offer.title, price_cents: offer.price_cents, product_id: (up as any).offer_product_id });

  try {
    const charge = await chargeWithFallback(provider, {
      orderId: order.id,
      amountCents: offer.price_cents,
      description: `Pedido #${order.number} - ${offer.title}`,
      expiresInSeconds: pixExpiresMinutes() * 60, // validade real definida em Integrações (padrão 2 h)
      customer: { name: parent.customer?.name ?? '', email: parent.customer?.email ?? '', phone: parent.customer?.phone ?? null, document: parent.customer?.document ?? null },
      split: await splitFor(order.id),
    });
    void saveSplit(order.id, charge.splitInfo);
    const qrImage = (await pixQrDataUrl(charge.pixCode)) ?? charge.qrImage;
    await Promise.all([
      itemsSaved,
      supabase.from('orders').update({ provider_charge_id: charge.chargeId, pix_code: charge.pixCode, pix_qr_image: qrImage, expires_at: charge.expiresAt.toISOString() }).eq('id', order.id),
      supabase.from('events').insert([
        { checkout_id: parent.checkout_id, order_id: order.id, type: 'upsell_accepted', data: { upsell_id: offer.id, parent: isSeq ? (offer as any).root_id : parent.id, ...(isDown ? { downsell: true } : {}) } },
        { checkout_id: parent.checkout_id, order_id: order.id, type: 'pix_generated', data: { total_cents: offer.price_cents, upsell_of: isSeq ? (offer as any).root_id : parent.id } },
        // sem lembretes de recuperação por WhatsApp para o upsell (não incomodar quem acabou de comprar)
        { checkout_id: parent.checkout_id, order_id: order.id, type: 'wa_recovery', data: { attempt: 'upsell' } },
        { checkout_id: parent.checkout_id, order_id: order.id, type: 'wa_recovery', data: { attempt: 'upsell' } },
      ]),
    ]);
    void dispatchTracking(order.id, 'sale.pending');
    return { token: order.public_token };
  } catch (e: any) {
    await supabase.from('orders').update({ status: 'failed', error: String(e?.message ?? e).slice(0, 500) }).eq('id', order.id);
    logger.error({ orderId: order.id, err: e?.message }, 'Falha ao gerar Pix do upsell');
    throw e instanceof HttpError ? e : new HttpError(502, 'Não foi possível gerar o Pix agora. Tente novamente.');
  }
}

/** "Sim" em andamento por oferta (raiz + etapa): clique duplo não cobra duas vezes. */
const intlUpsellRunning = new Set<string>();
/** Mensagem de cartão recusado no idioma do comprador (nada foi cobrado). */
const intlDeclined = (lang?: string | null) =>
  lang === 'es' ? 'Tu banco no aprobó este cobro. No se te cobró nada.' : lang === 'en' ? 'Your bank declined this charge. You were not charged.' : 'O banco não aprovou a cobrança. Nada foi cobrado.';

/**
 * Upsell internacional de 1 clique: cria o pedido do adicional e cobra no MESMO cartão da compra principal
 * (guardado na Stripe), na moeda da compra. Aprovado: já fica pago. Banco pediu confirmação (3DS): devolve o
 * client_secret para o navegador abrir a janela do banco. Recusado: pedido falha e a compra principal segue normal.
 */
async function createIntlUpsellOrder(parent: any, offer: { id: string; title: string; price_cents: number; offer_product_id: string; root_id: string; step: number; intl: { currency: string; lang: string | null; price: number } }) {
  const key = `${offer.root_id}:${offer.step}`;
  if (intlUpsellRunning.has(key)) throw new HttpError(409, offer.intl.lang === 'es' ? 'Estamos procesando tu compra…' : offer.intl.lang === 'en' ? 'We are processing your purchase…' : 'Processando sua compra…');
  intlUpsellRunning.add(key);
  try {
    const { data: rootRow } = await supabase.from('orders').select('id, provider_charge_id, fx').eq('id', offer.root_id).maybeSingle();
    const root: any = rootRow;
    if (!root?.provider_charge_id) throw new HttpError(400, 'Esta oferta não está mais disponível');
    // "sim" anterior desta mesma oferta que ficou aberto (ex.: fechou a janela do banco): cancela e cobra de novo
    await supabase.from('orders').update({ status: 'canceled', error: 'Substituído por nova tentativa do upsell' }).eq('tracking->>upsell_of', offer.root_id).eq('tracking->>seq_step', String(offer.step)).eq('status', 'pending');

    const { initiate_checkout_event_id: _ic, add_payment_info_event_id: _api, purchase_event_id: _pe, event_id: _e, renewed_from: _r, downsell: _d, seq_step: _s, ...keep } = parent.tracking ?? {};
    const tracking: Record<string, unknown> = { ...keep, upsell_of: offer.root_id, purchase_event_id: `purchase_${crypto.randomUUID()}`, seq_step: String(offer.step) };
    const fx = { currency: offer.intl.currency, lang: offer.intl.lang, subtotal: offer.intl.price, discount: 0, total: offer.intl.price, lines: [{ name: offer.title, cents: offer.intl.price, kind: 'main', bump_id: null }], one_click: true };
    const order = must(
      await supabase
        .from('orders')
        .insert({
          checkout_id: parent.checkout_id,
          customer_id: parent.customer_id,
          provider: 'stripe',
          payment_method: 'card',
          subtotal_cents: offer.price_cents,
          discount_cents: 0,
          total_cents: offer.price_cents,
          tracking,
          fx,
          ip: parent.ip,
          user_agent: parent.user_agent,
          recovery_sent_at: new Date().toISOString(), // upsell não entra na recuperação
          ...(await feeFieldsFor(await orgOfOrder(offer.root_id), [{ kind: 'main', price_cents: offer.price_cents }], offer.price_cents)),
        })
        .select('id, number, public_token')
        .single(),
    ) as { id: string; number: number; public_token: string };
    await Promise.all([
      supabase.from('order_items').insert({ order_id: order.id, kind: 'main', name: offer.title, price_cents: offer.price_cents, product_id: offer.offer_product_id }),
      supabase.from('events').insert([
        { checkout_id: parent.checkout_id, order_id: order.id, type: 'upsell_accepted', data: { upsell_id: offer.id, parent: offer.root_id, one_click: true } },
        // sem lembretes de recuperação por WhatsApp para o upsell
        { checkout_id: parent.checkout_id, order_id: order.id, type: 'wa_recovery', data: { attempt: 'upsell' } },
        { checkout_id: parent.checkout_id, order_id: order.id, type: 'wa_recovery', data: { attempt: 'upsell' } },
      ]),
    ]);

    let charge: { id: string; status: string; clientSecret: string | null };
    try {
      charge = await stripeProvider.chargeSavedCard({
        orderId: order.id,
        rootChargeId: root.provider_charge_id,
        amountCents: offer.price_cents,
        foreign: { currency: offer.intl.currency, amountCents: offer.intl.price },
        description: `Pedido #${order.number} - ${offer.title}`,
        email: parent.customer?.email ?? '',
      });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      await supabase.from('orders').update({ status: 'failed', error: msg.slice(0, 500) }).eq('id', order.id);
      logger.warn({ orderId: order.id, err: msg }, 'Upsell internacional (1 clique) não cobrado');
      // 402 = o banco recusou o cartão; outro erro = falha da Stripe (também nada cobrado)
      throw new HttpError(402, intlDeclined(offer.intl.lang));
    }
    await supabase.from('orders').update({ provider_charge_id: charge.id, expires_at: new Date(Date.now() + 24 * 3600_000).toISOString() }).eq('id', order.id);
    void dispatchTracking(order.id, 'sale.pending');
    if (charge.status === 'succeeded' || charge.status === 'processing') {
      await syncOrderWithProvider(order.id).catch(() => undefined); // aprovado: libera o acesso agora (o webhook confirma de novo)
      return { token: order.public_token, status: 'paid' };
    }
    if (charge.status === 'requires_action' && charge.clientSecret) return { token: order.public_token, status: 'requires_action', client_secret: charge.clientSecret };
    await supabase.from('orders').update({ status: 'failed', error: `Stripe: ${charge.status}` }).eq('id', order.id);
    throw new HttpError(402, intlDeclined(offer.intl.lang));
  } finally {
    intlUpsellRunning.delete(key);
  }
}

// ------------------------------------------------------------------ split e cartão (marketplace)
/**
 * Divisão da venda no gateway: produtor recebe (total − comissão) direto no recebedor dele; a comissão
 * fica com a Prime. Vendas da Prime não têm split (recebe como sempre).
 */
async function splitFor(orderId: string): Promise<SplitSpec | null> {
  const { data } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle(); // '*': funciona sem as colunas novas
  const o: any = data;
  if (!o?.org_id || (await isOwnerOrg(o.org_id))) return null;
  const org = await orgInfo(o.org_id);
  const r: any = org?.recipient ?? {};
  const fee = Number(o.platform_fee_cents ?? 0);
  const producerCents = o.total_cents - fee;
  if (producerCents <= 0) return null; // comissão = venda inteira: nada a repassar
  return { producerCents, platformCents: fee, recipient: { pixKey: r.pix_key ?? r.pixKey, account: r.account, document: r.document, name: r.name } };
}
async function saveSplit(orderId: string, info: Record<string, unknown> | null | undefined) {
  if (!info) return;
  const { error } = await supabase.from('orders').update({ split_info: info, split_status: 'pending' }).eq('id', orderId);
  if (error) logger.warn({ orderId, err: error.message }, 'Split: não foi possível registrar no pedido (rode o SQL 20261113)');
}

/**
 * Cartão: ligado pelo Super Admin e com gateway pronto. Para produtores, só com split de cartão
 * habilitado (a Woovi não documenta split no cartão): sem isso, o dinheiro de terceiros cairia na conta da Prime.
 */
async function cardAllowed(orgId: string | null | undefined) {
  const cc = cardConfig();
  if (!cc.enabled) throw new HttpError(400, 'Pagamento com cartão indisponível no momento. Use o Pix.');
  if (!(await isOwnerOrg(orgId)) && !(await producerCardReady(orgId, cc.provider))) throw new HttpError(400, 'Pagamento com cartão indisponível para este produto. Use o Pix.');
  return cc;
}

/** Produtor no cartão: só pela Efí (repasse por payee_code, documentado) e com o cartão liberado pelo Super Admin. */
async function producerCardReady(orgId: string | null | undefined, provider: string) {
  const org = await orgInfo(orgId);
  return provider === 'efi' && Boolean(org?.card_split_enabled) && Boolean((org?.recipient as any)?.payee_code);
}

/** Stripe (cartão internacional): ligada em Integrações e só para os produtos da Prime. */
async function stripeAllowed(orgId: string | null | undefined, product: { international?: boolean | null } | null | undefined) {
  const st = stripeConfig();
  if (!product?.international) throw new HttpError(400, 'Pagamento internacional indisponível para este produto. Use o Pix.');
  if (!st.enabled) throw new HttpError(400, 'Pagamento internacional indisponível no momento. Use o Pix.');
  if (!(await isOwnerOrg(orgId))) throw new HttpError(400, 'Pagamento internacional indisponível para este produto. Use o Pix.');
  return st;
}

/** Opção "Internacional" aparece no checkout? Só em produto marcado como internacional (mesma regra do servidor). */
export async function stripeOptionFor(orgId: string | null | undefined, product: { international?: boolean | null } | null | undefined) {
  const st = stripeConfig();
  if (!product?.international || !st.enabled || !(await isOwnerOrg(orgId))) return null;
  // cotação, margem e preços fixos são públicos: o checkout mostra o preço em US$/€ com a mesma conta do servidor
  const p = product as any;
  return {
    rates: st.rates,
    margin: st.margin,
    default: (['usd', 'eur', 'brl'].includes(p.intl_currency) ? p.intl_currency : 'auto') as Cur | 'auto',
    // moedas locais com cotação (o checkout escolhe a do país do comprador pelo IP)
    local: Object.keys(st.rates).filter((c) => c !== 'usd' && c !== 'eur' && Number(st.rates[c]) > 0),
    prices: { usd: p.price_usd_cents ?? null, eur: p.price_eur_cents ?? null },
    // chave publicável (pública por natureza): com ela o cartão é digitado no próprio checkout
    pk: st.publishableKey || null,
    // produto com upsell internacional: os campos guardam o cartão para o upsell de 1 clique
    saveCard: Boolean(st.publishableKey) && (await intlUpsellReady(p.id).catch(() => false)),
  };
}

/** Nome do item no idioma do comprador (order bump traduzido no painel); senão o nome de sempre. */
function bumpName(checkout: any, l: PriceLine, lang?: string | null) {
  if (l.kind !== 'bump' || !lang || lang === 'pt') return l.name;
  const b = checkout.bumps.find((x: any) => x.id === l.bump_id);
  return b?.i18n?.[lang]?.title || l.name;
}

/** Totais do pedido na moeda escolhida (preço fixo do produto/bump quando houver; senão a cotação). */
function orderFx(checkout: any, lines: PriceLine[], discountCents: number, cur: Cur) {
  const st = stripeConfig();
  const key = cur === 'usd' ? 'price_usd_cents' : cur === 'eur' ? 'price_eur_cents' : null;
  const items = lines.map((l) => ({
    brl: l.price_cents,
    fixed: !key ? null : l.kind === 'main' ? checkout.product?.[key] : checkout.bumps.find((b: any) => b.id === l.bump_id)?.[key],
  }));
  return foreignTotals(items, discountCents, cur, { rates: st.rates, margin: st.margin });
}

/** Cartão aparece no checkout? (mesma regra do servidor, sem lançar erro) */
export async function cardOptionFor(orgId: string | null | undefined) {
  const cc = cardConfig();
  if (!cc.enabled) return null;
  if (!(await isOwnerOrg(orgId)) && !(await producerCardReady(orgId, cc.provider))) return null;
  return { maxInstallments: cc.maxInstallments, provider: cc.provider, efi: cc.efi };
}

/** Pix pendente e ainda válido da mesma pessoa para a mesma compra (itens + valor), pronto para reaproveitar. */
async function findReusablePix(checkoutId: string, customerId: string, q: Awaited<ReturnType<typeof quote>>) {
  const since = new Date(Date.now() - 48 * 3600_000).toISOString();
  const { data } = await supabase
    .from('orders')
    .select('id, number, public_token, status, total_cents, subtotal_cents, discount_cents, pix_code, pix_qr_image, expires_at, created_at, tracking, customer:customers(name, email, phone), items:order_items(kind, name, price_cents, product_id, bump_id)')
    .eq('checkout_id', checkoutId)
    .eq('customer_id', customerId)
    .eq('status', 'pending')
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(5);
  const key = (items: { kind: string; product_id?: string | null; bump_id?: string | null }[]) =>
    items.map((i) => `${i.kind}:${i.bump_id ?? i.product_id ?? ''}`).sort().join('|');
  const wanted = key(q.lines);
  const o: any = ((data ?? []) as any[]).find(
    (x) => x.pix_code && x.total_cents === q.totalCents && x.expires_at && new Date(x.expires_at).getTime() > Date.now() + 60_000 && key(x.items ?? []) === wanted,
  );
  if (!o) return null;
  const { checkout } = q;
  return {
    token: o.public_token as string,
    reused: true,
    order: {
      number: o.number,
      status: 'pending',
      total_cents: o.total_cents,
      subtotal_cents: o.subtotal_cents,
      discount_cents: o.discount_cents,
      pix_code: o.pix_code,
      pix_qr_image: o.pix_qr_image,
      expires_at: o.expires_at,
      paid_at: null,
      created_at: o.created_at,
      items: (o.items ?? []).map((l: any) => ({ kind: l.kind, name: l.name, price_cents: l.price_cents })),
      customer: o.customer ? { name: o.customer.name, email: o.customer.email, phone: o.customer.phone } : null,
      checkout: { slug: checkout.slug, name: checkout.name, theme: checkout.theme, metaPixelId: checkout.tracking?.metaPixelId ?? null },
      content_ids: [productCode(checkout.product.number)].filter(Boolean),
      external_id: o.tracking?.external_id || o.tracking?.pt_xid || customerId,
      purchase_event_id: o.tracking?.purchase_event_id ?? null,
      delivery: [],
    },
  };
}

/**
 * Cartão recusado na Stripe: guarda em orders.fx.decline só o motivo do banco, o tipo do cartão
 * (debit/credit/prepaid) e o país do cartão. Nada do número do cartão. Pedido já pago não muda.
 */
export function declineInfo(err: any) {
  const card = err?.payment_method?.card ?? {};
  const clean = (v: unknown) => (typeof v === 'string' && /^[\w-]{1,40}$/.test(v) ? v : null);
  return { code: clean(err?.decline_code) ?? clean(err?.code), funding: clean(card.funding), country: clean(card.country), brand: clean(card.brand), wallet: clean(card.wallet?.type), at: new Date().toISOString() };
}
export async function saveStripeDecline(orderId: string, err: any) {
  if (!err) return;
  const { data: o } = await supabase.from('orders').select('status, fx').eq('id', orderId).maybeSingle();
  if (!o || (o as any).status !== 'pending' || !(o as any).fx) return;
  const fx = (o as any).fx;
  await supabase.from('orders').update({ fx: { ...fx, decline: declineInfo(err), declines: Number(fx.declines ?? 0) + 1 } }).eq('id', orderId).eq('status', 'pending');
}
