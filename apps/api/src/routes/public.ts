import { appOrder } from '../services/appAccess.js';
import { stripeConfig } from '../services/gateways.js';
import crypto from 'node:crypto';
import express, { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { countryFromIp, geoTrackingFromIp } from '../services/geoip.js';
import { landingPrices } from '../services/landingPrices.js';
import { thumbHandler } from '../services/thumbs.js';
import { bumpIsRecurring, bumpMonthlyCents, subscriptionsAvailable } from '../services/subscriptions.js';
import { storeBuy, storeHome, storeProduct } from '../services/store.js';
import { clientIp, geoFromHeaders, HttpError, isForeignPhone, must, productCode, supabase } from '../lib/core.js';
import { cardOptionFor, stripeOptionFor, createOrder, createOrderSchema, createUpsellOrder, renewOrder, upsellOfferFor, deliveryItems, loadCheckout, quote, syncOrderWithProvider } from '../services/orders.js';
import { getSettings } from '../services/settings.js';
import { isOwnerOrg, ownerOrgId, runAsOrg } from '../lib/tenant.js';
import { readTrackToken, unsubscribe, unsubscribeSig } from '../services/email.js';
import { exitCode, exitOfferFor } from '../services/exitOffer.js';
import { readChannelToken } from '../services/clubOffer.js';
import { buyOffer, loadOffer, offerDiscount, offerPrefill, publicOffer } from '../services/offers.js';
import { stripeMajor } from '../providers/stripe.js';

/** Cupom da última chamada (ULTIMA-…): vale só pelo link do WhatsApp, nunca digitado no checkout. */
const linkOnlyCoupon = (code?: string | null) => /^(ULTIMA|CLUBE)-/i.test(code ?? ''); // cupons que só valem pelo link do canal

export const publicRouter = Router();

// Limites antiabuso por COMPRADOR, não só por IP: no Brasil muitas operadoras de celular colocam
// milhares de clientes atrás do mesmo IP (CGNAT) e um limite só por IP bloquearia vendas reais.
const ipOf = (req: any) => ipKeyGenerator(clientIp(req) ?? req.ip ?? '0.0.0.0');
const rl = (windowMs: number, limit: number, key: (req: any) => string, message?: string) =>
  rateLimit({ windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: key, ...(message ? { message: { error: message } } : {}) });
const MSG = 'Muitas tentativas. Aguarde alguns minutos.';
const orderLimiter = rl(10 * 60 * 1000, 6, (req) => `${ipOf(req)}|${String(req.body?.customer?.email ?? '').trim().toLowerCase()}`, MSG); // mesmo comprador
const orderIpLimiter = rl(10 * 60 * 1000, 150, ipOf, MSG); // teto alto por IP (CGNAT)
const tokenLimiter = rl(10 * 60 * 1000, 10, (req) => `t|${req.params.token}`, MSG); // renovar/upsell por pedido
const quoteLimiter = rl(60 * 1000, 30, (req) => `${ipOf(req)}|${req.params.slug}|${String(req.headers['user-agent'] ?? '').slice(0, 60)}`);
const pollLimiter = rl(60 * 1000, 40, (req) => `${ipOf(req)}|${req.params.token}`); // consulta do status do Pix, por pedido
const eventLimiter = rl(60 * 1000, 300, ipOf);

// Marca do sistema (logo + nome) para a tela de login e o painel — só dados públicos
// Descadastro de e-mails de recuperação (link no rodapé + List-Unsubscribe de 1 clique)
const unsubHandler = async (req: any, res: any) => {
  const e = String(req.query.e ?? '').trim().toLowerCase();
  const sig = String(req.query.s ?? '');
  const valid = e.length > 3 && e.length < 200 && sig.length === 32 && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(unsubscribeSig(e)));
  if (valid) await unsubscribe(e);
  if (req.method === 'POST') return res.status(valid ? 200 : 400).end();
  res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>E-mails</title><body style="font-family:system-ui,sans-serif;max-width:480px;margin:60px auto;padding:0 16px;color:#111;text-align:center"><h1 style="font-size:20px">${valid ? 'Pronto, você não receberá mais esses e-mails.' : 'Link inválido.'}</h1><p style="color:#555">${valid ? 'Os e-mails de acesso a compras pagas continuam chegando normalmente.' : 'Use o link do rodapé do e-mail.'}</p></body>`);
};
publicRouter.get('/unsubscribe', unsubHandler);
publicRouter.post('/unsubscribe', unsubHandler);

// rastreio do e-mail: abertura (imagem de 1 pixel) e clique (grava e redireciona). Falha no banco não atrapalha o cliente.
/** Caminho e UTMs do link clicado (para os resultados do e-mail por campanha). */
const clickData = (url: string) => {
  const u = new URL(url);
  return { path: u.pathname.slice(0, 200), medium: (u.searchParams.get('utm_medium') ?? '').slice(0, 60), campaign: (u.searchParams.get('utm_campaign') ?? '').slice(0, 60) };
};
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const trackLimiter = rl(60 * 1000, 120, ipOf);
const openLimiter = rl(60 * 1000, 3000, ipOf); // o Gmail abre as imagens pelos servidores dele (muitas aberturas no mesmo IP)
publicRouter.get('/e/o/:token', openLimiter, async (req, res) => {
  const ref = readTrackToken('o', String(req.params.token));
  if (ref) await supabase.from('events').insert({ type: 'email_open', session_id: ref.slice(0, 64), data: {} }).then(() => {}, () => {});
  res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, max-age=0' }).send(GIF);
});
publicRouter.get('/e/c/:token', trackLimiter, async (req, res) => {
  const url = String(req.query.u ?? '');
  const ref = readTrackToken('c', String(req.params.token), url);
  const safe = ref && /^https?:\/\//i.test(url) ? url : '/';
  // redireciona na hora; o clique é gravado depois (o cliente não espera o banco)
  res.redirect(302, safe);
  if (ref && safe !== '/') void supabase.from('events').insert({ type: 'email_click', session_id: ref.slice(0, 64), data: clickData(safe) }).then(() => {}, () => {});
});

// miniaturas das imagens do Storage (order bumps, produto): WebP pequeno, cache de 1 ano
publicRouter.get('/img', thumbHandler);

publicRouter.get('/brand', async (_req, res) => {
  const { brand } = await getSettings();
  res.set('Cache-Control', 'no-cache');
  res.json(brand);
});

/** Dados públicos do checkout (também embutidos no HTML da página para abrir sem esperar a API). */
export async function publicCheckoutData(slug: string) {
  // checkout e organização proprietária em paralelo (menos idas e voltas ao banco na primeira visita)
  const [c] = await Promise.all([loadCheckout(slug), ownerOrgId().catch(() => null)]);
  const s = await runAsOrg(c.org_id ?? null, () => getSettings()); // nome/CNPJ da loja do produtor dono do checkout
  const subsOn = c.bumps.some(bumpIsRecurring) && subscriptionsAvailable(await isOwnerOrg(c.org_id ?? null));
  return {
    id: c.id,
    slug: c.slug,
    name: c.name,
    price_cents: c.price_cents,
    theme: c.theme,
    fields: c.fields,
    tracking: { metaPixelId: c.tracking?.metaPixelId ?? null },
    product: { name: c.product.name, number: c.product.number ?? null, description: c.product.description, image_url: c.product.image_url },
    // internacional: o checkout abre no idioma do comprador (pt/en/es)
    international: Boolean(c.product.international),
    bumps: c.bumps.map((b: any) => ({
      id: b.id,
      title: b.title,
      description: b.description,
      price_cents: b.price_cents,
      compare_at_cents: b.compare_at_cents,
      image_url: b.image_url,
      // preços fixos em dólar/euro (produto internacional); vazio = converte pela cotação
      prices: { usd: b.price_usd_cents ?? null, eur: b.price_eur_cents ?? null },
      // textos em espanhol/inglês (o checkout escolhe pelo idioma do comprador)
      i18n: b.i18n ?? null,
      // assinatura mensal (Pix Automático): só aparece como assinatura quando está ligada em Integrações
      ...(subsOn && bumpIsRecurring(b) ? { recurring: true, monthly_cents: bumpMonthlyCents(b) } : {}),
    })),
    store: { name: s.store.name, supportEmail: s.store.supportEmail, document: s.store.document },
    // formas de pagamento além do Pix (cartão só quando liberado pelo Super Admin para este produtor)
    // Clube: mensalidade só no Pix. stripe = opção "Internacional" (cartão em dólar/euro na página da Stripe)
    payment: { card: c.product.club ? null : await cardOptionFor(c.org_id ?? null), stripe: c.product.club ? null : await stripeOptionFor(c.org_id ?? null, c.product) },
    // Clube (área de membros recorrente): mensalidade, plano à venda e se o débito é automático (Pix Automático)
    club: c.product.club ? { monthly_cents: c.price_cents, plan: c.club_plan?.name ?? null, auto: subscriptionsAvailable(await isOwnerOrg(c.org_id ?? null)) } : null,
    // cupom de saída (popup quando a pessoa tenta sair): só os textos e a %; o código é gerado na hora pelo popup
    exit_offer: await (async () => {
      const x = await exitOfferFor(c as any);
      return x ? { percent: x.percent, title: x.title, text: x.text, minutes: x.minutes } : null;
    })(),
  };
}

/** Página de vendas de upsell (/oferta/:slug): textos, vídeo e o checkout que cobra (preço, Clube, Pixel). */
export async function publicOfferData(slug: string) {
  const p = await loadOffer(slug);
  return { ...publicOffer(p), checkout: await publicCheckoutData(p.checkout.slug) };
}
publicRouter.get('/offers/:slug', async (req, res) => {
  res.set('Cache-Control', 'no-store, max-age=0');
  res.json(await publicOfferData(String(req.params.slug)));
});
/** Já preenchido: veio do link do áudio (?wa=) ou de um pedido pago (?o=). */
publicRouter.get('/offers/:slug/prefill', pollLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const q = { wa: req.query.wa, o: req.query.o, co: req.query.co };
  const [customer, discount] = await Promise.all([offerPrefill(q), offerDiscount(q, String(req.params.slug))]);
  res.json({ customer, discount });
});

/**
 * Checkout já preenchido para quem veio do e-mail da lista (?ct=código assinado).
 * Só aceita código de contato da lista e devolve só nome, e-mail e WhatsApp.
 */
publicRouter.get('/checkouts/:slug/prefill', pollLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const tok = readChannelToken(req.query.ct);
  if (!tok?.contact) return res.json({ customer: null });
  const { data } = await supabase.from('email_contacts').select('name, email, phone').eq('id', tok.customerId).maybeSingle();
  const c = data as { name: string | null; email: string | null; phone: string | null } | null;
  if (!c?.email) return res.json({ customer: null });
  res.json({ customer: { name: c.name ?? '', email: c.email, phone: isForeignPhone(c.phone) ? String(c.phone) : (c.phone ?? '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '') } });
});

/** Compra a um toque (quem veio de um pedido pago ou do link do áudio): Pix com os dados do cadastro. */
publicRouter.post('/offers/:slug/buy', orderIpLimiter, orderLimiter, async (req, res) => {
  const body = z
    .object({
      o: z.string().max(64).optional(),
      wa: z.string().max(64).optional(),
      co: z.string().max(120).optional(), // link assinado da oferta do Clube (e-mail / área de membros)
      document: z.string().max(20).optional(),
      tracking: z.record(z.string(), z.unknown()).optional(),
      customer: createOrderSchema.shape.customer.optional(),
    })
    .parse(req.body ?? {});
  const ip = clientIp(req as any);
  res.status(201).json(await buyOffer(String(req.params.slug), body, { ip, userAgent: req.get('user-agent') ?? null, geo: { ...geoTrackingFromIp(ip), ...geoFromHeaders(req.headers as any) } }));
});

/**
 * Preços para a página de vendas (outro site): moeda do país do visitante pelo IP, mesma conta do checkout.
 * GET /api/public/precios?c=9366987,9359068 (&pais=MX só para testar). Dados públicos: libera para qualquer site.
 */
publicRouter.get('/precios', async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  const slugs = String(req.query.c ?? '').split(',').map((s) => s.trim()).filter((s) => /^[\w-]{1,40}$/.test(s)).slice(0, 5);
  const test = String(req.query.pais ?? '').toUpperCase();
  const country = /^[A-Z]{2}$/.test(test) ? test : countryFromIp(clientIp(req as any));
  const data = slugs.length ? await landingPrices(slugs, country) : null;
  // cache só no navegador do visitante (cada país tem a sua moeda)
  res.set('Cache-Control', 'private, max-age=300');
  if (!data) return res.status(404).json({ error: 'Sem preço internacional' });
  res.json(data);
});

publicRouter.get('/checkouts/:slug', async (req, res) => {
  const data = await publicCheckoutData(String(req.params.slug));
  // Sem cache: alterações no painel (bumps, preço, visual) aparecem na hora,
  // inclusive atrás do cache da hospedagem (LiteSpeed/Hostinger)
  res.set('Cache-Control', 'no-store, max-age=0');
  res.json(data);
});

publicRouter.post('/checkouts/:slug/quote', quoteLimiter, async (req, res) => {
  const body = z
    .object({ bump_ids: z.array(z.string().uuid()).max(10).default([]), coupon_code: z.string().trim().toUpperCase().max(40).optional().nullable() })
    .parse(req.body);
  const q = await quote(String(req.params.slug), body.bump_ids, linkOnlyCoupon(body.coupon_code) ? null : body.coupon_code);
  res.json({
    subtotal_cents: q.subtotalCents,
    discount_cents: q.discountCents,
    total_cents: q.totalCents,
    coupon: q.coupon ? { code: q.coupon.code } : null,
    coupon_error: q.couponError,
  });
});

publicRouter.post('/orders', orderIpLimiter, orderLimiter, async (req, res) => {
  const input = createOrderSchema.parse(req.body);
  if (linkOnlyCoupon(input.coupon_code)) throw new HttpError(400, 'Cupom inválido');
  const ip = clientIp(req as any);
  // cidade/estado: cabeçalhos da CDN quando houver; senão, pela base de IP do próprio servidor
  const result = await createOrder(input, { ip, userAgent: req.get('user-agent') ?? null, geo: { ...geoTrackingFromIp(ip), ...geoFromHeaders(req.headers as any) } });
  res.status(201).json(result);
});

// ------------------------------------------------------------------ loja (/loja)
publicRouter.get('/store', async (_req, res) => {
  res.set('Cache-Control', 'public, max-age=60').json(await storeHome());
});
publicRouter.get('/store/p/:slug', async (req, res) => {
  res.set('Cache-Control', 'public, max-age=60').json(await storeProduct(String(req.params.slug)));
});
// compra pelo popup da loja: mesmos limites do checkout (por comprador e por IP)
const storeBuySchema = z.object({
  customer: z.object({
    name: z.string().trim().min(3, 'Informe seu nome completo').max(120),
    email: z.string().trim().toLowerCase().email('E-mail inválido').max(160),
    phone: z.string().trim().min(10, 'Informe seu WhatsApp com DDD').max(30),
  }),
  tracking: z.record(z.string(), z.unknown()).optional(),
});
publicRouter.post('/store/p/:slug/buy', orderIpLimiter, orderLimiter, async (req, res) => {
  const b = storeBuySchema.parse(req.body);
  const ip = clientIp(req as any);
  res.status(201).json(await storeBuy(String(req.params.slug), b, { ip, userAgent: req.get('user-agent') ?? null, geo: { ...geoTrackingFromIp(ip), ...geoFromHeaders(req.headers as any) } }));
});

const tokenSchema = z.string().regex(/^[a-f0-9]{48}$/);

async function subscriptionSummary(subId: string, recId: string | null) {
  const { data } = await supabase.from('subscriptions').select('price_cents, items, status, paid_until, rec_status').eq('id', subId).maybeSingle();
  const sub: any = data;
  if (!sub) return null;
  return { names: ((sub.items ?? []) as any[]).map((i) => i.name), monthly_cents: sub.price_cents, auto: Boolean(recId), authorized: sub.rec_status === 'APROVADA', paid_until: sub.paid_until ?? null };
}

/** Dados públicos do pedido (também embutidos no HTML da página do Pix). */
export async function publicOrder(token: string) {
  const o: any = must(
    await supabase
      .from('orders')
      .select('*, customer:customers(name, email, phone), checkout:checkouts(slug, name, theme, tracking, product:products(international)), items:order_items(kind, name, price_cents, product_id, product:products(number, image_url))')
      .eq('public_token', token)
      .maybeSingle(),
    'Pedido não encontrado',
  );
  return {
    number: o.number,
    status: o.status,
    total_cents: o.total_cents,
    subtotal_cents: o.subtotal_cents,
    discount_cents: o.discount_cents,
    pix_code: o.status === 'pending' ? o.pix_code : null,
    pix_qr_image: o.status === 'pending' ? o.pix_qr_image : null,
    payment_method: o.payment_method ?? 'pix',
    card_url: o.status === 'pending' ? (o.card_checkout_url ?? null) : null,
    expires_at: o.expires_at,
    paid_at: o.paid_at,
    created_at: o.created_at,
    // o principal leva a foto: a página do Pix mostra o que a pessoa está comprando
    items: o.items.map((i: any) => ({ kind: i.kind, name: i.name, price_cents: i.price_cents, ...(i.kind === 'main' ? { image: i.product?.image_url ? String(i.product.image_url).split('#')[0] : null } : {}) })),
    external_id: o.tracking?.external_id || o.tracking?.pt_xid || o.customer_id || null,
    content_ids: o.items.map((i: any) => productCode(i.product?.number)).filter(Boolean),
    customer: o.customer,
    checkout: o.checkout ? { slug: o.checkout.slug, name: o.checkout.name, theme: o.checkout.theme, metaPixelId: o.checkout.tracking?.metaPixelId ?? null, international: Boolean(o.checkout.product?.international) } : null,
    // pedido pela Stripe em US$/€: a página do pedido mostra o valor na moeda cobrada (mesma conta do servidor)
    // moeda e valores que o comprador viu (US$/€/R$); pedido antigo sem isso: em reais
    intl: o.provider === 'stripe' ? (o.fx ?? { currency: 'brl', lang: null, subtotal: o.subtotal_cents, discount: o.discount_cents, total: o.total_cents, lines: (o.items ?? []).map((i: any) => ({ name: i.name, cents: i.price_cents })) }) : null,
    // moeda e valor que a Stripe cobrou de fato (o Pixel do navegador manda o mesmo que o servidor)
    paid: o.provider === 'stripe' && o.status === 'paid' && /^[A-Z]{3}$/.test(String(o.tracking?.paid_currency ?? '')) && Number(o.tracking?.paid_amount_minor) > 0
      ? { currency: String(o.tracking.paid_currency), value: stripeMajor(Number(o.tracking.paid_amount_minor), String(o.tracking.paid_currency)) }
      : null,
    purchase_event_id: o.tracking?.purchase_event_id ?? null,
    // venda vinda do áudio no WhatsApp (vai junto no Purchase do Pixel)
    content_category: o.tracking?.content_category ?? null,
    audio_id: o.tracking?.wa_audio_id ?? null,
    delivery: o.status === 'paid' ? await deliveryItems(o.id) : [],
    // quem recebe o pagamento (dá segurança a quem vai pagar)
    store: await runAsOrg(o.org_id ?? null, () => getSettings()).then((st) => ({ name: st.store.pixReceiver || (st.store.name && st.store.name !== 'Minha Loja' ? st.store.name : null), document: st.store.document || null, supportEmail: st.store.supportEmail || null, supportWhatsapp: st.store.supportWhatsapp || null })).catch(() => null),
    // internacional (Stripe): só o upsell de 1 clique no mesmo cartão (no idioma e na moeda do comprador)
    upsell: o.status === 'paid' ? await upsellOfferFor(o).catch(() => null) : null,
    is_upsell: Boolean(o.tracking?.upsell_of),
    // assinatura mensal: a página explica a autorização do Pix Automático no app do banco
    subscription: o.subscription_id ? await subscriptionSummary(o.subscription_id, o.rec_id) : null,
    _id: o.id,
  };
}

/** O app (ex.: Gerador de Etiquetas) confere aqui se o pedido está pago antes de liberar o acesso. */
const appLimiter = rl(60 * 1000, 300, ipOf);
publicRouter.get('/app-access/:token', appLimiter, async (req, res) => {
  const o = await appOrder(tokenSchema.parse(String(req.params.token)));
  if (!o) throw new HttpError(404, 'Pedido não encontrado');
  res.set('Cache-Control', 'no-store');
  res.json(o);
});

publicRouter.get('/orders/:token', pollLimiter, async (req, res) => {
  const { _id, ...o } = await publicOrder(tokenSchema.parse(String(req.params.token)));
  res.set('Cache-Control', 'no-store');
  res.json(o);
});

/** Botão "Já paguei": força consulta ao gateway. */
/** Upsell aceito no popup: gera o Pix do produto oferecido, sem preencher nada. */
publicRouter.post('/orders/:token/upsell', tokenLimiter, async (req, res) => {
  const token = tokenSchema.parse(String(req.params.token));
  const r = await createUpsellOrder(token);
  const { _id, ...o } = await publicOrder(r.token);
  // internacional: client_secret só quando o banco pede confirmação (3DS) — o navegador abre a janela do banco
  res.json({ token: r.token, order: o, ...(r.status ? { status: r.status } : {}), ...(r.client_secret ? { client_secret: r.client_secret, pk: stripeConfig().publishableKey || null } : {}) });
});
publicRouter.post('/orders/:token/upsell/decline', pollLimiter, async (req, res) => {
  const token = tokenSchema.parse(String(req.params.token));
  const { data } = await supabase.from('orders').select('id, checkout_id, tracking').eq('public_token', token).maybeSingle();
  // sequência de upsells ("seq-0/1/2"): guarda a recusa no pedido original; a página mostra a próxima oferta
  const seq = String(req.body?.offer_id ?? '').match(/^seq-([0-2])$/);
  if (seq && data) {
    const rootId = (data as any).tracking?.upsell_of ?? (data as any).id;
    await supabase.from('events').insert({ order_id: rootId, checkout_id: (data as any).checkout_id, type: 'seq_declined', data: { step: Number(seq[1]) } });
    return res.status(204).end();
  }
  // recusou o downsell (id "down-…") ou o upsell; depois do upsell recusado, a página mostra o downsell (se houver)
  const isDown = /^down-/.test(String(req.body?.offer_id ?? ''));
  if (data) await supabase.from('events').insert({ order_id: (data as any).id, checkout_id: (data as any).checkout_id, type: isDown ? 'downsell_declined' : 'upsell_declined', data: {} });
  res.status(204).end();
});

/** Volta da verificação 3DS do banco (cartão Efí): o banco pode voltar com POST; leva para a página do pedido. */
const tdsReturn = (req: any, res: any) => {
  const token = String(req.params.token ?? '');
  if (!/^[a-f0-9]{48}$/.test(token)) return res.redirect(303, '/');
  res.redirect(303, `/pedido/${token}`);
};
publicRouter.get('/orders/:token/3ds-return', tdsReturn);
publicRouter.post('/orders/:token/3ds-return', express.urlencoded({ extended: false, limit: '20kb' }), tdsReturn);

/** Pix vencido: gera um novo Pix para a mesma compra, sem preencher nada. */
publicRouter.post('/orders/:token/renew', tokenLimiter, async (req, res) => {
  const token = tokenSchema.parse(String(req.params.token));
  const r = await renewOrder(token);
  const { _id, ...o } = await publicOrder(r.token);
  res.json({ token: r.token, renewed: r.renewed, order: o });
});

publicRouter.post('/orders/:token/refresh', pollLimiter, async (req, res) => {
  const token = tokenSchema.parse(String(req.params.token));
  const { data } = await supabase.from('orders').select('id, status').eq('public_token', token).maybeSingle();
  if (!data) throw new HttpError(404, 'Pedido não encontrado');
  if (data.status === 'pending') await syncOrderWithProvider(data.id);
  const { _id, ...o } = await publicOrder(token);
  res.json(o);
});

// cupom de saída: o popup pede o código na hora em que a pessoa aceita (vale só neste checkout, por X minutos)
publicRouter.post('/checkouts/:slug/exit-offer', quoteLimiter, async (req, res) => {
  const c = await loadCheckout(String(req.params.slug));
  const x = await exitOfferFor(c as any);
  if (!x) throw new HttpError(404, 'Oferta indisponível');
  const { code, expires_at } = exitCode(c.id, x.minutes);
  await supabase.from('events').insert({ checkout_id: c.id, type: 'exit_offer_accepted', data: { percent: x.percent } }).then(() => {}, () => {});
  res.json({ code, expires_at, percent: x.percent });
});

const eventSchema = z.object({
  checkout_slug: z.string().regex(/^[a-z0-9-]{3,60}$/),
  type: z.enum([
    'page_view', 'initiate_checkout', 'add_bump', 'remove_bump', 'coupon_applied', 'pix_copied', 'payment_page_view', 'offer_view', 'offer_click', 'exit_offer_shown',
    // cartão internacional (Stripe): onde a pessoa trava — sem nenhum dado do cartão, só a etapa e o código do erro
    'card_view', 'card_started', 'card_complete', 'pay_click', 'pay_error', 'wallet_click', 'wallet_view', 'card_load_error',
  ]),
  session_id: z.string().max(64).optional(),
  data: z.record(z.string(), z.unknown()).optional().default({}),
});

/** Checkout internacional: nome + e-mail de quem começou a preencher (para o lembrete se sair sem pagar). */
publicRouter.post('/checkouts/:slug/lead', eventLimiter, async (req, res) => {
  const { saveIntlLead } = await import('../services/leadRecovery.js');
  await saveIntlLead(String(req.params.slug), req.body).catch(() => false);
  res.status(204).end();
});

publicRouter.post('/events', eventLimiter, async (req, res) => {
  const e = eventSchema.parse(req.body);
  // id do checkout vem da memória (sem consultar o banco a cada evento)
  const c = await loadCheckout(e.checkout_slug).catch(() => null);
  if (c) {
    const data = JSON.stringify(e.data).length <= 2000 ? e.data : {};
    await supabase.from('events').insert({ checkout_id: c.id, type: e.type, session_id: e.session_id ?? null, data });
  }
  res.status(204).end();
});
