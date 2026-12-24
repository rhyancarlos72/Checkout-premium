import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { stripeConfig } from '../services/gateways.js';
import { stripeUnits } from '../services/currency.js';
import { fetchWithTimeout, HttpError, logger } from '../lib/core.js';
import type { ChargeInfo, CreateChargeInput, CreatedCharge, PixProvider } from './types.js';

/**
 * Stripe — cartão internacional (https://docs.stripe.com/api).
 * O cliente paga numa página segura da Stripe (Checkout Session): o cartão nunca passa pelo nosso servidor.
 * Não precisa cadastrar produto/preço na Stripe: cada pedido leva nome e valor (price_data).
 * A confirmação SEMPRE é consultada na Stripe com a nossa chave (o webhook só avisa que mudou algo).
 */

/** Eventos que a Stripe avisa no nosso webhook (criado sozinho pelo painel). */
export const STRIPE_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
  'charge.refunded',
  'charge.dispute.created',
  // checkout transparente (cobrança direta, sem a página da Stripe)
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
];

/** Idioma das telas da Stripe = idioma escolhido no checkout (nunca o "automático", que podia abrir em português). */
export const stripeLocale = (lang?: string | null) => (lang === 'en' ? 'en' : lang === 'es' ? 'es' : lang === 'pt' ? 'pt-BR' : 'auto');

/** Converte { a: { b: 1 }, c: [x] } no formato de formulário da Stripe: a[b]=1&c[0]=x */
export function stripeForm(obj: Record<string, unknown>, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (typeof item === 'object' && item !== null ? stripeForm(item as Record<string, unknown>, `${key}[${i}]`, out) : out.append(`${key}[${i}]`, String(item))));
    else if (typeof v === 'object') stripeForm(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

/** Valor cobrado: o que o comprador viu no checkout (US$/€/R$) ou o total em reais. Mínimo da Stripe: 0,50 na moeda. */
export function stripeAmount(totalBrlCents: number, foreign?: { currency: string; amountCents: number }) {
  const currency = foreign?.currency ?? 'brl';
  const amount = foreign ? foreign.amountCents : totalBrlCents;
  if (!(amount > 0)) throw new HttpError(400, 'Valor inválido para a Stripe');
  // peso chileno/guarani: a Stripe recebe sem centavos (unidades inteiras)
  return { currency, amount: Math.max(currency === 'brl' ? 1 : stripeUnits(currency, 50), stripeUnits(currency, amount)) };
}

/**
 * Confere a assinatura do webhook (cabeçalho Stripe-Signature: t=...,v1=...).
 * HMAC-SHA256 de `${t}.${corpo cru}` com o segredo whsec_…; recusa avisos com mais de 5 minutos.
 */
export function verifyStripeSignature(rawBody: Buffer | string, header: string | undefined, secret: string, nowSec = Math.floor(Date.now() / 1000)) {
  if (!header || !secret) return false;
  const parts = header.split(',').map((p) => p.split('='));
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '');
  if (!Number.isFinite(t) || !sigs.length || Math.abs(nowSec - t) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8')}`).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

export type StripeChargeStatus = 'pending' | 'paid' | 'expired' | 'failed' | 'refunded' | 'chargeback' | 'unknown';

/**
 * País de quem pagou, dito pela própria Stripe: endereço de cobrança (quando a carteira/cartão informa)
 * ou o país do banco que emitiu o cartão. Mais confiável que o IP para a venda aprovada.
 */
export function chargeCountry(ch: any): string | null {
  const c = ch?.billing_details?.address?.country || ch?.payment_method_details?.card?.country || null;
  return typeof c === 'string' && /^[A-Za-z]{2}$/.test(c) ? c.toUpperCase() : null;
}
/**
 * Moedas sem casas decimais (e as de 3 casas) na API da Stripe. ISK/HUF/TWD/UGX aparecem na API com 2 casas
 * (regra da própria Stripe), por isso não entram aqui.
 */
const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const THREE_DECIMAL = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);
export const stripeExponent = (currency: string) => (ZERO_DECIMAL.has(currency.toUpperCase()) ? 0 : THREE_DECIMAL.has(currency.toUpperCase()) ? 3 : 2);
/** Valor da Stripe (menor unidade) → número na moeda (ex.: 913 USD → 9.13; 1500 JPY → 1500). */
export const stripeMajor = (amountMinor: number, currency: string) => Number((amountMinor / 10 ** stripeExponent(currency)).toFixed(stripeExponent(currency)));

/**
 * O que a Stripe cobrou de fato: moeda e valor da cobrança (a moeda em que o cliente pagou — inclusive quando a
 * Stripe converte para a moeda local dele). Sem a cobrança expandida, usa o próprio PaymentIntent/sessão.
 */
export function stripePaidMoney(ch: any, fallback: { currency?: unknown; amount?: unknown }): { currency: string; amountMinor: number } | null {
  const cur = String(ch?.currency ?? fallback.currency ?? '').toUpperCase();
  const amt = Number(ch?.amount_captured || ch?.amount || fallback.amount || 0);
  return /^[A-Z]{3}$/.test(cur) && amt > 0 ? { currency: cur, amountMinor: Math.round(amt) } : null;
}

/**
 * A Stripe recusou a MOEDA (conta sem essa moeda, moeda não aceita ou valor pequeno demais nela)?
 * Aí o pedido é refeito em dólar na hora (services/orders.ts), em vez de o comprador ficar sem pagar.
 */
export function stripeCurrencyRejected(e: unknown): boolean {
  const m = String((e as any)?.message ?? '');
  return /Stripe respondeu 400/.test(m) && /currenc|amount must convert|amount_too_small|too small|minimum/i.test(m);
}

type StripeChargeResult = {
  status: StripeChargeStatus; paidBrlCents?: number; reason?: string; country?: string | null;
  /** moeda e valor que o cliente pagou (vai para a PayTracking/Meta) */
  paid?: { currency: string; amountMinor: number } | null;
};

export class StripeProvider implements PixProvider {
  readonly name = 'stripe' as const;

  isConfigured() {
    return stripeConfig().configured;
  }

  async call<T = any>(path: string, init: { method?: string; form?: Record<string, unknown>; idempotencyKey?: string; key?: string } = {}): Promise<T> {
    const key = init.key ?? stripeConfig().secretKey;
    if (!key) throw new HttpError(503, 'Stripe não configurada');
    const res = await fetchWithTimeout(`${env.STRIPE_API_URL}${path}`, {
      method: init.method ?? 'GET',
      timeoutMs: 20000,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(init.form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(init.idempotencyKey ? { 'Idempotency-Key': init.idempotencyKey } : {}),
      },
      ...(init.form ? { body: stripeForm(init.form).toString() } : {}),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = json?.error?.message ?? `erro ${res.status}`;
      logger.warn({ status: res.status, path, code: json?.error?.code }, 'Stripe API error');
      if (res.status === 401) throw new HttpError(400, 'Chave da Stripe inválida. Confira a chave secreta (sk_live_… ou sk_test_…).');
      throw new HttpError(502, `Stripe respondeu ${res.status}: ${msg}`);
    }
    return json as T;
  }

  /** Cria a página de pagamento da Stripe para o pedido. */
  async createCharge(input: CreateChargeInput): Promise<CreatedCharge> {
    if (!input.returnUrl) throw new HttpError(500, 'Stripe: endereço de volta do pedido ausente');
    const { currency, amount } = stripeAmount(input.amountCents, input.foreign);
    if (input.embedded) return this.createPaymentIntent(input, currency, amount);
    // a Stripe aceita validade de 30 min a 24 h
    const expiresSec = Math.min(86_000, Math.max(1_860, input.expiresInSeconds));
    const meta = { order_id: input.orderId, total_brl_cents: input.amountCents, amount_expected: amount, currency_expected: currency };
    const s = await this.call<any>('/checkout/sessions', {
      method: 'POST',
      idempotencyKey: `order-${input.orderId}-${currency}`, // reenviar o mesmo pedido não cria duas cobranças (moeda junto: a troca para dólar é outra cobrança)
      form: {
        mode: 'payment',
        locale: stripeLocale(input.lang), // página no mesmo idioma do checkout
        customer_email: input.customer.email,
        client_reference_id: input.orderId,
        line_items: [{ quantity: 1, price_data: { currency, unit_amount: amount, product_data: { name: input.description.slice(0, 250) } } }],
        // formas de pagamento: as ligadas no painel da Stripe (Configurações → Formas de pagamento).
        // As versões novas da API não aceitam mais escolher aqui (payment_method_types).
        expires_at: Math.floor(Date.now() / 1000) + expiresSec,
        success_url: input.returnUrl,
        cancel_url: input.returnUrl,
        metadata: meta,
        payment_intent_data: { metadata: meta, description: input.description.slice(0, 250) },
      },
    });
    if (!s?.id || !s?.url) throw new HttpError(502, 'A Stripe não retornou a página de pagamento');
    return { chargeId: s.id, pixCode: '', qrImage: null, expiresAt: new Date((s.expires_at ?? Math.floor(Date.now() / 1000) + expiresSec) * 1000), cardUrl: s.url };
  }

  /**
   * Checkout transparente: cobrança direta (PaymentIntent). O navegador confirma o cartão com o client_secret
   * nos campos da própria Stripe (o número do cartão nunca passa pelo nosso servidor).
   */
  private async createPaymentIntent(input: CreateChargeInput, currency: string, amount: number): Promise<CreatedCharge> {
    const meta = { order_id: input.orderId, total_brl_cents: input.amountCents, amount_expected: amount, currency_expected: currency };
    // produto com upsell: o cartão fica guardado na Stripe (num "cliente" dela) para o upsell de 1 clique.
    // O navegador monta os campos com o mesmo setupFutureUsage (senão a Stripe recusa a confirmação).
    const customer = input.saveCard
      ? (await this.call<any>('/customers', { method: 'POST', idempotencyKey: `cust-${input.orderId}`, form: { email: input.customer.email, name: input.customer.name || undefined, metadata: { order_id: input.orderId } } }))?.id
      : null;
    const pi = await this.call<any>('/payment_intents', {
      method: 'POST',
      idempotencyKey: `order-${input.orderId}-pi-${currency}${customer ? '-save' : ''}`, // reenviar o mesmo pedido não cria duas cobranças
      form: {
        amount,
        currency,
        ...(customer ? { customer, setup_future_usage: 'on_session' } : {}),
        // formas de pagamento ligadas no painel da Stripe (cartão, Apple Pay, Google Pay…); sem boleto/transferência que redireciona
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        receipt_email: input.customer.email,
        description: input.description.slice(0, 250),
        metadata: meta,
      },
    });
    if (!pi?.id || !pi?.client_secret) throw new HttpError(502, 'A Stripe não criou a cobrança');
    // a cobrança direta não vence sozinha: o pedido fica aberto por 24 h (o comprador pode tentar outro cartão)
    return { chargeId: pi.id, pixCode: '', qrImage: null, expiresAt: new Date(Date.now() + 24 * 3600_000), cardUrl: null, clientSecret: pi.client_secret };
  }

  /**
   * Status completo da cobrança (pago, estornado, contestado…), lido na Stripe.
   * Moeda estrangeira: confere o valor pago contra o esperado e devolve o total em reais do pedido.
   */
  async getStripeCharge(sessionId: string): Promise<StripeChargeResult> {
    if (sessionId.startsWith('pi_')) return this.getPaymentIntentCharge(sessionId);
    const s = await this.call<any>(`/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=payment_intent.latest_charge`);
    const ch = s?.payment_intent?.latest_charge;
    if (s?.payment_status === 'paid') {
      if (ch?.disputed) return { status: 'chargeback' };
      if (ch?.refunded) return { status: 'refunded' };
      const expected = Number(s.metadata?.amount_expected);
      const brl = Number(s.metadata?.total_brl_cents);
      const paid = stripePaidMoney(ch, { currency: s.currency, amount: s.amount_total });
      // pago na moeda escolhida: o valor tem que bater com o que pedimos
      if (String(s.currency) === String(s.metadata?.currency_expected) && Number(s.amount_total) >= expected) return { status: 'paid', paidBrlCents: brl, country: chargeCountry(ch), paid };
      // preço local da Stripe (Adaptive Pricing): a sessão fica na moeda do cliente e o valor original vem em currency_conversion
      const conv = s.currency_conversion;
      if (conv && String(conv.source_currency) === String(s.metadata?.currency_expected) && Number(conv.amount_total) >= expected) return { status: 'paid', paidBrlCents: brl, country: chargeCountry(ch), paid };
      return { status: 'paid', paidBrlCents: String(s.currency) === 'brl' ? Number(s.amount_total) : 0, country: chargeCountry(ch), paid };
    }
    if (s?.status === 'expired') return { status: 'expired' };
    const lastErr = s?.payment_intent?.last_payment_error?.message;
    return { status: 'pending', reason: lastErr };
  }

  /** Checkout transparente: status lido direto na cobrança (PaymentIntent). */
  private async getPaymentIntentCharge(id: string): Promise<StripeChargeResult> {
    const pi = await this.call<any>(`/payment_intents/${encodeURIComponent(id)}?expand[]=latest_charge`);
    const ch = pi?.latest_charge;
    if (pi?.status === 'succeeded') {
      if (ch?.disputed) return { status: 'chargeback' };
      if (ch?.refunded) return { status: 'refunded' };
      const expected = Number(pi.metadata?.amount_expected);
      const paid = stripePaidMoney(ch, { currency: pi.currency, amount: pi.amount_received });
      // valor e moeda têm que bater com o que pedimos; senão não aprova
      if (String(pi.currency) === String(pi.metadata?.currency_expected) && Number(pi.amount_received) >= expected) return { status: 'paid', paidBrlCents: Number(pi.metadata?.total_brl_cents), country: chargeCountry(ch), paid };
      return { status: 'paid', paidBrlCents: String(pi.currency) === 'brl' ? Number(pi.amount_received) : 0, country: chargeCountry(ch), paid };
    }
    if (pi?.status === 'canceled') return { status: 'expired' };
    return { status: 'pending', reason: pi?.last_payment_error?.message };
  }

  /**
   * Upsell de 1 clique: cobra o adicional no MESMO cartão da compra principal (guardado na Stripe).
   * O cliente está na página (on-session): se o banco pedir confirmação (3DS), devolve requires_action
   * e o navegador abre a janela do banco com o client_secret. Cartão recusado: erro 402 da Stripe.
   */
  async chargeSavedCard(input: { orderId: string; rootChargeId: string; amountCents: number; foreign: { currency: string; amountCents: number }; description: string; email: string }) {
    const root = await this.call<any>(`/payment_intents/${encodeURIComponent(input.rootChargeId)}`);
    const pm = typeof root?.payment_method === 'string' ? root.payment_method : root?.payment_method?.id;
    const customer = typeof root?.customer === 'string' ? root.customer : root?.customer?.id;
    if (!pm || !customer) throw new HttpError(400, 'Cartão da compra não ficou guardado');
    const { currency, amount } = stripeAmount(input.amountCents, input.foreign);
    const meta = { order_id: input.orderId, total_brl_cents: input.amountCents, amount_expected: amount, currency_expected: currency, upsell: '1' };
    const pi = await this.call<any>('/payment_intents', {
      method: 'POST',
      idempotencyKey: `upsell-${input.orderId}`, // clique repetido no mesmo pedido de upsell: uma cobrança só
      form: {
        amount,
        currency,
        customer,
        payment_method: pm,
        confirm: true,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        receipt_email: input.email || undefined,
        description: input.description.slice(0, 250),
        metadata: meta,
      },
    });
    if (!pi?.id) throw new HttpError(502, 'A Stripe não criou a cobrança');
    return { id: String(pi.id), status: String(pi.status ?? ''), clientSecret: (pi.client_secret as string) ?? null };
  }

  /** Estorno total na Stripe (POST /v1/refunds). Idempotency-Key por pedido: nunca estorna duas vezes. */
  async refund(chargeId: string, orderId: string) {
    let pi = chargeId;
    if (!pi.startsWith('pi_')) {
      const s = await this.call<any>(`/checkout/sessions/${encodeURIComponent(chargeId)}`);
      pi = typeof s?.payment_intent === 'string' ? s.payment_intent : s?.payment_intent?.id;
    }
    if (!pi) throw new HttpError(400, 'A Stripe não encontrou o pagamento desta venda');
    const r = await this.call<any>('/refunds', { method: 'POST', form: { payment_intent: pi, reason: 'requested_by_customer', metadata: { order_id: orderId } }, idempotencyKey: `refund-${orderId}` });
    if (r?.status === 'failed' || r?.status === 'canceled') throw new HttpError(400, `A Stripe não fez o estorno (${r.status})`);
    return { id: String(r?.id ?? ''), status: String(r?.status ?? 'pending') };
  }

  async getCharge(chargeId: string): Promise<ChargeInfo> {
    const c = await this.getStripeCharge(chargeId);
    const status = c.status === 'paid' || c.status === 'expired' || c.status === 'pending' || c.status === 'refunded' ? c.status : 'unknown';
    return { chargeId, status, paidAmountCents: c.paidBrlCents };
  }

  /** Pedido de um PaymentIntent (estorno/contestação chegam pela cobrança, não pela sessão). */
  async orderIdOfPaymentIntent(paymentIntentId: string): Promise<string | null> {
    const pi = await this.call<any>(`/payment_intents/${encodeURIComponent(paymentIntentId)}`);
    return typeof pi?.metadata?.order_id === 'string' ? pi.metadata.order_id : null;
  }

  /** Confere a chave e lê o resumo da conta (país, moeda padrão, nome). */
  async readAccount(key?: string) {
    const a = await this.call<any>('/account', { key });
    return {
      id: String(a?.id ?? ''),
      country: String(a?.country ?? ''),
      currency: String(a?.default_currency ?? ''),
      name: String(a?.settings?.dashboard?.display_name || a?.business_profile?.name || ''),
      chargesEnabled: Boolean(a?.charges_enabled),
    };
  }

  /**
   * Apple Pay e Google Pay: cadastra o domínio do checkout na Stripe (a Apple exige o domínio registrado).
   * Já cadastrado: pede para a Stripe conferir de novo. Devolve o status de cada carteira ('active' = aparece).
   */
  async registerWalletDomain() {
    const domain = new URL(env.PUBLIC_URL).hostname;
    const list = await this.call<any>(`/payment_method_domains?domain_name=${encodeURIComponent(domain)}&limit=10`);
    const found = ((list?.data ?? []) as any[]).find((d) => d?.domain_name === domain);
    const d = found
      ? await this.call<any>(`/payment_method_domains/${encodeURIComponent(found.id)}/validate`, { method: 'POST', form: {} })
      : await this.call<any>('/payment_method_domains', { method: 'POST', form: { domain_name: domain, enabled: true } });
    const status = (w: any) => String(w?.status ?? 'inactive');
    const reason = (w: any) => (w?.status_details?.error_message ? String(w.status_details.error_message) : null);
    return {
      domain,
      applePay: status(d?.apple_pay),
      googlePay: status(d?.google_pay),
      error: d?.enabled === false ? 'domínio desligado na Stripe' : reason(d?.apple_pay),
    };
  }

  /**
   * Cria (ou recria) o webhook na Stripe apontando para o nosso servidor e devolve o segredo whsec_.
   * Apaga antes os webhooks antigos com o mesmo endereço (a Stripe só mostra o segredo na criação).
   */
  async registerWebhook() {
    const url = `${env.PUBLIC_URL}/api/webhooks/stripe`;
    const list = await this.call<any>('/webhook_endpoints?limit=100');
    for (const w of (list?.data ?? []) as any[]) if (w?.url === url) await this.call(`/webhook_endpoints/${encodeURIComponent(w.id)}`, { method: 'DELETE' });
    const w = await this.call<any>('/webhook_endpoints', { method: 'POST', form: { url, enabled_events: STRIPE_EVENTS, description: 'Checkout próprio: confirmação de pagamentos' } });
    if (!w?.secret) throw new HttpError(502, 'A Stripe não devolveu o segredo do webhook');
    return { id: String(w.id), secret: String(w.secret), url };
  }
}
