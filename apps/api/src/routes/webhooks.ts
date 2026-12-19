import crypto from 'node:crypto';
import express, { Router, type Request } from 'express';
import { readEfiNotification } from '../services/efiCard.js';
import { syncCobr, syncRec } from '../services/subscriptions.js';
import { efiConfig, stripeConfig, wooviConfig } from '../services/gateways.js';
import { stripe } from '../providers/index.js';
import { verifyStripeSignature } from '../providers/stripe.js';
import { logger, supabase } from '../lib/core.js';
import { findOrderByCharge, saveStripeDecline, syncOrderWithProvider } from '../services/orders.js';
import { evolutionWebhookSig, handleEvolutionEvent } from '../services/waAudio.js';

export const webhookRouter = Router();

function safeEqual(a: string | undefined, b: string | undefined) {
  if (!a || !b) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

async function log(provider: string, reference: string | null, payload: unknown, status: string, error?: string) {
  await supabase.from('webhook_logs').insert({ provider, reference, payload: payload as any, status, error: error ?? null });
}

/**
 * Woovi: configure no painel Woovi → Webhooks
 *   URL: {PUBLIC_URL}/api/webhooks/woovi   Evento: OPENPIX:CHARGE_COMPLETED
 *   Authorization (opcional): mesmo valor de WOOVI_WEBHOOK_SECRET
 * O status é SEMPRE reconsultado na API da Woovi antes de aprovar.
 */
webhookRouter.post('/woovi', async (req: Request, res) => {
  const body: any = req.body ?? {};
  const wooviSecret = wooviConfig().webhookSecret;
  if (wooviSecret) {
    const provided = (req.get('authorization') ?? req.get('x-webhook-secret') ?? String(req.query.secret ?? '')).replace(/^Bearer\s+/i, '');
    if (!safeEqual(provided, wooviSecret)) {
      await log('woovi', null, { event: body?.event }, 'error', 'segredo inválido');
      return res.status(401).json({ error: 'unauthorized' });
    }
  }
  // Teste de configuração do painel Woovi
  if (body?.evento === 'teste_webhook' || body?.event === 'teste_webhook') return res.json({ ok: true });

  const correlationID: string | undefined = body?.charge?.correlationID ?? body?.pix?.charge?.correlationID;
  res.json({ ok: true }); // responde rápido; processamento segue
  if (!correlationID) return log('woovi', null, { event: body?.event }, 'ignored', 'sem correlationID');
  try {
    const orderId = await findOrderByCharge('woovi', correlationID);
    if (!orderId) return log('woovi', correlationID, { event: body?.event }, 'ignored', 'pedido não encontrado');
    const result = await syncOrderWithProvider(orderId);
    await log('woovi', correlationID, { event: body?.event, status: body?.charge?.status }, 'processed', result);
  } catch (e: any) {
    logger.error({ err: e?.message, correlationID }, 'Webhook Woovi falhou');
    await log('woovi', correlationID, { event: body?.event }, 'error', String(e?.message ?? e));
  }
});

/**
 * Efí: a URL é registrada pelo painel (Integrações → Efí → Registrar webhook)
 *   {PUBLIC_URL}/api/webhooks/efi?hmac=EFI_WEBHOOK_SECRET  (a Efí acrescenta /pix)
 */
async function efiHandler(req: Request, res: any) {
  const efiSecret = efiConfig().webhookSecret;
  if (efiSecret && !safeEqual(String(req.query.hmac ?? ''), efiSecret)) {
    await log('efi', null, null, 'error', 'hmac inválido');
    return res.status(401).json({ error: 'unauthorized' });
  }
  const pixList: any[] = Array.isArray(req.body?.pix) ? req.body.pix : [];
  res.status(200).json({ ok: true });
  for (const pix of pixList) {
    const txid: string | undefined = pix?.txid;
    if (!txid) continue;
    try {
      const orderId = await findOrderByCharge('efi', txid);
      if (!orderId) {
        await log('efi', txid, { endToEndId: pix.endToEndId }, 'ignored', 'pedido não encontrado');
        continue;
      }
      const result = await syncOrderWithProvider(orderId);
      await log('efi', txid, { endToEndId: pix.endToEndId, valor: pix.valor }, 'processed', result);
    } catch (e: any) {
      logger.error({ err: e?.message, txid }, 'Webhook Efí falhou');
      await log('efi', txid, null, 'error', String(e?.message ?? e));
    }
  }
}
/**
 * Pix Automático (Efí): avisos de autorização ({ recs: [...] }) e de mensalidade ({ cobsr: [...] }).
 * Cadastrados com ?hmac=SEGREDO&ignorar= (a Efí acrescentaria /rec e /cobr). Nunca confia no corpo:
 * reconsulta a recorrência/cobrança na própria Efí antes de mudar qualquer coisa.
 */
async function efiAutoHandler(req: Request, res: any) {
  const efiSecret = efiConfig().webhookSecret;
  if (efiSecret && !safeEqual(String(req.query.hmac ?? ''), efiSecret)) {
    await log('efi-auto', null, null, 'error', 'hmac inválido');
    return res.status(401).json({ error: 'unauthorized' });
  }
  res.status(200).json({ ok: true }); // responde já; a reconsulta roda depois
  const body: any = req.body ?? {};
  for (const r of Array.isArray(body.recs) ? body.recs.slice(0, 50) : []) {
    if (typeof r?.idRec !== 'string') continue;
    try {
      const st = await syncRec(r.idRec);
      await log('efi-rec', r.idRec, { status: r.status }, 'processed', st ?? 'sem status');
    } catch (e: any) {
      await log('efi-rec', r.idRec, null, 'error', String(e?.message ?? e));
    }
  }
  for (const c of Array.isArray(body.cobsr) ? body.cobsr.slice(0, 50) : []) {
    if (typeof c?.txid !== 'string') continue;
    try {
      const st = await syncCobr(c.txid);
      await log('efi-cobr', c.txid, { status: c.status, idRec: c.idRec }, 'processed', st ?? 'sem status');
    } catch (e: any) {
      await log('efi-cobr', c.txid, null, 'error', String(e?.message ?? e));
    }
  }
}
// Evolution (WhatsApp): mensagens recebidas → "SAIR / PARAR / CANCELAR" descadastram o número.
// O endereço leva uma assinatura (HMAC) — sem ela, ninguém de fora consegue descadastrar números.
webhookRouter.post('/evolution/:sig', async (req: Request, res) => {
  const given = Buffer.from(String(req.params.sig ?? ''));
  const expected = Buffer.from(evolutionWebhookSig());
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return res.status(401).json({ error: 'unauthorized' });
  res.json({ ok: true }); // responde logo: a Evolution não espera
  await handleEvolutionEvent(req.body).catch((e) => logger.warn({ err: e?.message }, 'Evento da Evolution falhou'));
});

/**
 * Stripe: o webhook é criado sozinho pelo painel (Integrações → Stripe → Configurar webhook).
 * Assinatura conferida com o segredo whsec_ e, mesmo assim, o status é SEMPRE reconsultado na Stripe.
 */
webhookRouter.post('/stripe', async (req: Request, res) => {
  const secret = stripeConfig().webhookSecret;
  const raw: Buffer | undefined = (req as any).rawBody;
  if (!raw || !verifyStripeSignature(raw, req.get('stripe-signature'), secret)) {
    await log('stripe', null, { type: req.body?.type }, 'error', 'assinatura inválida');
    return res.status(400).json({ error: 'assinatura inválida' });
  }
  const ev: any = req.body ?? {};
  res.json({ received: true }); // responde já; a reconsulta roda depois
  const obj = ev?.data?.object ?? {};
  try {
    let orderId: string | null = null;
    let ref: string | null = null;
    if (String(ev.type).startsWith('checkout.session.')) {
      ref = typeof obj.id === 'string' ? obj.id : null;
      orderId = ref ? await findOrderByCharge('stripe', ref) : null;
    } else if (String(ev.type).startsWith('payment_intent.')) {
      // checkout transparente: a cobrança direta é o próprio pedido
      ref = typeof obj.id === 'string' ? obj.id : null;
      orderId = ref ? await findOrderByCharge('stripe', ref) : null;
    } else if (ev.type === 'charge.refunded' || ev.type === 'charge.dispute.created') {
      // estorno/contestação: acha o pedido pelo pagamento (o order_id vai no metadata do pagamento)
      ref = typeof obj.payment_intent === 'string' ? obj.payment_intent : null;
      orderId = ref ? await stripe.orderIdOfPaymentIntent(ref) : null;
    }
    if (!orderId) return log('stripe', ref, { type: ev.type }, 'ignored', 'pedido não encontrado');
    // cartão recusado: guarda o motivo e o tipo do cartão (débito/crédito) no pedido — painel e recuperação usam
    if (ev.type === 'payment_intent.payment_failed') await saveStripeDecline(orderId, obj.last_payment_error).catch(() => undefined);
    const result = await syncOrderWithProvider(orderId);
    await log('stripe', ref, { type: ev.type }, 'processed', result);
  } catch (e: any) {
    logger.error({ err: e?.message, type: ev?.type }, 'Webhook Stripe falhou');
    await log('stripe', obj?.id ?? null, { type: ev?.type }, 'error', String(e?.message ?? e));
  }
});

webhookRouter.post('/efi-auto', efiAutoHandler);
webhookRouter.post('/efi-auto/rec', efiAutoHandler);
webhookRouter.post('/efi-auto/cobr', efiAutoHandler);
webhookRouter.post('/efi', efiHandler);
webhookRouter.post('/efi/pix', efiHandler);

/**
 * Cartão Efí (API de Cobranças): a Efí envia só um token em `notification` (form ou JSON).
 * O status é SEMPRE consultado na Efí com as nossas credenciais (GET /v1/notification/:token),
 * então um POST falso não aprova nada.
 */
webhookRouter.post('/efi-card', express.urlencoded({ extended: false, limit: '10kb' }), async (req: Request, res) => {
  const token = String((req.body as any)?.notification ?? '').trim();
  res.status(200).json({ ok: true });
  if (!/^[\w-]{8,100}$/.test(token)) return log('efi-card', null, null, 'ignored', 'sem token');
  try {
    const n = await readEfiNotification(token);
    if (!n?.chargeId) return log('efi-card', token, null, 'ignored', 'notificação sem cobrança');
    const orderId = await findOrderByCharge('efi', n.chargeId);
    if (!orderId) return log('efi-card', n.chargeId, { status: n.status }, 'ignored', 'pedido não encontrado');
    const result = await syncOrderWithProvider(orderId);
    await log('efi-card', n.chargeId, { status: n.status }, 'processed', result);
  } catch (e: any) {
    logger.error({ err: e?.message }, 'Notificação de cartão Efí falhou');
    await log('efi-card', token, null, 'error', String(e?.message ?? e));
  }
});
