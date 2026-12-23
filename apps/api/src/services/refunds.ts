import { HttpError, logger, supabase } from '../lib/core.js';
import { isOwnerOrg } from '../lib/tenant.js';
import { efi, stripe, woovi } from '../providers/index.js';
import { getEfiCardCharge, refundEfiCardCharge } from './efiCard.js';
import { recordRefund } from './ledger.js';
import { dispatchTracking } from './orders.js';

/**
 * Reembolso pela plataforma: devolve o dinheiro no gateway da venda (Efí Pix, Efí cartão, Woovi, Stripe)
 * e só então marca o pedido como reembolsado. Se o gateway recusar, o pedido não muda.
 * - Valor total da venda (sem reembolso parcial por enquanto).
 * - Id da devolução fixo por pedido: clique repetido nunca devolve duas vezes.
 * - Vendas de produtores (com split) ficam de fora: o dinheiro já foi dividido entre duas contas.
 */
const running = new Set<string>(); // trava contra dois cliques ao mesmo tempo

/** Id da devolução: o id do pedido sem traços (32 letras/números, aceito por Efí e Woovi). */
export const refundIdFor = (orderId: string) => orderId.replace(/-/g, '');

export async function refundOrder(orderId: string, opts: { reason?: string | null } = {}) {
  if (running.has(orderId)) throw new HttpError(409, 'Este reembolso já está sendo feito. Aguarde alguns segundos.');
  running.add(orderId);
  try {
    const { data } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle();
    const o: any = data;
    if (!o) throw new HttpError(404, 'Pedido não encontrado');
    // marcado como reembolsado sem devolver no gateway (botão antigo "Marcar reembolso"): ainda pode devolver agora
    let markedOnly = false;
    if (o.status === 'refunded') {
      const { data: done } = await supabase.from('events').select('id').eq('order_id', o.id).eq('type', 'refund').limit(1);
      if (done?.length) throw new HttpError(400, 'O dinheiro desta venda já foi devolvido pela plataforma');
      markedOnly = true;
    } else if (o.status !== 'paid') throw new HttpError(400, 'Só pedidos pagos podem ser reembolsados');
    if (!o.provider_charge_id) throw new HttpError(400, 'Este pedido não tem cobrança no gateway. Use "Só marcar como reembolsado".');
    // venda com repasse: split_info com dados (venda comum da Prime vem com {} e split_status "none")
    const hasSplit = Boolean(o.split_info && Object.keys(o.split_info).length) || (o.split_status && o.split_status !== 'none');
    if (!(await isOwnerOrg(o.org_id)) || hasSplit) throw new HttpError(400, 'Venda com repasse para produtor: faça a devolução no painel do gateway e use "Só marcar como reembolsado".');

    const reason = (opts.reason ?? '').trim().slice(0, 140) || null;
    const refundId = refundIdFor(o.id);
    let r: { id: string; status: string };
    const card = o.payment_method === 'card';

    // só marcado: pode já ter sido devolvido à mão no painel do gateway → confere antes (nunca devolve duas vezes)
    if (markedOnly && (await alreadyRefundedAtGateway(o, card))) {
      await supabase.from('events').insert({ order_id: o.id, checkout_id: o.checkout_id, type: 'refund', data: { gateway: o.provider, method: card ? 'card' : 'pix', status: 'devolvido_por_fora', after_mark: true, cents: o.total_cents } });
      throw new HttpError(400, 'Esta venda já foi devolvida no painel do gateway. Nada foi enviado de novo.');
    }
    if (o.provider === 'stripe') r = await stripe.refund(o.provider_charge_id, o.id);
    else if (o.provider === 'efi' && card) r = await refundEfiCardCharge(o.provider_charge_id);
    else if (o.provider === 'efi') r = await efi.refundPix(o.provider_charge_id, refundId);
    else if (o.provider === 'woovi' && !card) r = await woovi.refundCharge(o.provider_charge_id, refundId, reason ?? undefined);
    else throw new HttpError(400, 'Reembolso automático indisponível para este pagamento. Faça no painel do gateway e use "Só marcar como reembolsado".');

    // gateway aceitou: marca (só se ainda estiver pago — o webhook do gateway pode ter chegado antes)
    const { data: upd } = markedOnly ? { data: [] } : await supabase.from('orders').update({ status: 'refunded' }).eq('id', o.id).eq('status', 'paid').select('id');
    await supabase.from('events').insert({ order_id: o.id, checkout_id: o.checkout_id, type: 'refund', data: { gateway: o.provider, method: card ? 'card' : 'pix', ref: r.id, status: r.status, reason, cents: o.total_cents, ...(markedOnly ? { after_mark: true } : {}) } });
    if (upd?.length) {
      await recordRefund(o.id); // livro-razão (idempotente)
      void dispatchTracking(o.id, 'sale.refunded');
    }
    logger.info({ orderId: o.id, gateway: o.provider, status: r.status }, 'Reembolso feito no gateway');
    return { ok: true, gateway: o.provider as string, status: r.status, ref: r.id };
  } finally {
    running.delete(orderId);
  }
}

/** O gateway diz que esta venda já foi devolvida (feito à mão no painel dele)? Woovi: a própria API recusa devolver de novo. */
async function alreadyRefundedAtGateway(o: any, card: boolean): Promise<boolean> {
  if (o.provider === 'stripe') return (await stripe.getStripeCharge(o.provider_charge_id)).status === 'refunded';
  if (o.provider === 'efi' && card) return (await getEfiCardCharge(o.provider_charge_id)).status === 'refunded';
  if (o.provider === 'efi') return (await efi.getCharge(o.provider_charge_id)).status === 'refunded';
  return false;
}
