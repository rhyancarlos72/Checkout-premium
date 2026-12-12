import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { stripeConfig } from '../services/gateways.js';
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
];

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

/** Valor cobrado na moeda escolhida (em centavos dela). BRL = o próprio total; USD/EUR = total ÷ cotação, arredondado para cima. */
export function stripeAmount(totalBrlCents: number, currency: string, rate: number) {
  if (currency === 'brl') return totalBrlCents;
  if (!(rate > 0)) throw new HttpError(400, 'Informe a cotação da moeda na Stripe (Integrações → Stripe)');
  return Math.max(50, Math.ceil(totalBrlCents / rate)); // mínimo da Stripe: 0,50 na moeda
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
    const cfg = stripeConfig();
    if (!input.returnUrl) throw new HttpError(500, 'Stripe: endereço de volta do pedido ausente');
    const amount = stripeAmount(input.amountCents, cfg.currency, cfg.rate);
    // a Stripe aceita validade de 30 min a 24 h
    const expiresSec = Math.min(86_000, Math.max(1_860, input.expiresInSeconds));
    const meta = { order_id: input.orderId, total_brl_cents: input.amountCents, amount_expected: amount, currency_expected: cfg.currency };
    const s = await this.call<any>('/checkout/sessions', {
      method: 'POST',
      idempotencyKey: `order-${input.orderId}`, // reenviar o mesmo pedido não cria duas cobranças
      form: {
        mode: 'payment',
        locale: 'auto', // página no idioma do cliente
        customer_email: input.customer.email,
        client_reference_id: input.orderId,
        line_items: [{ quantity: 1, price_data: { currency: cfg.currency, unit_amount: amount, product_data: { name: input.description.slice(0, 250) } } }],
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
   * Status completo da cobrança (pago, estornado, contestado…), lido na Stripe.
   * Moeda estrangeira: confere o valor pago contra o esperado e devolve o total em reais do pedido.
   */
  async getStripeCharge(sessionId: string): Promise<{ status: StripeChargeStatus; paidBrlCents?: number; reason?: string }> {
    const s = await this.call<any>(`/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=payment_intent.latest_charge`);
    const ch = s?.payment_intent?.latest_charge;
    if (s?.payment_status === 'paid') {
      if (ch?.disputed) return { status: 'chargeback' };
      if (ch?.refunded) return { status: 'refunded' };
      const expected = Number(s.metadata?.amount_expected);
      const brl = Number(s.metadata?.total_brl_cents);
      // pago na moeda escolhida: o valor tem que bater com o que pedimos (amount_total é o valor ANTES de conversões da Stripe)
      if (String(s.currency) === String(s.metadata?.currency_expected) && Number(s.amount_total) >= expected) return { status: 'paid', paidBrlCents: brl };
      return { status: 'paid', paidBrlCents: String(s.currency) === 'brl' ? Number(s.amount_total) : 0 };
    }
    if (s?.status === 'expired') return { status: 'expired' };
    const lastErr = s?.payment_intent?.last_payment_error?.message;
    return { status: 'pending', reason: lastErr };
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
