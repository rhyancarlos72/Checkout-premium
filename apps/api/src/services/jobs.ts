import { env } from '../config/env.js';
import { logger, sleep, supabase } from '../lib/core.js';
import { RECOVERY_ORDER_SELECT, sendRecoveryForOrder } from './email.js';
import { sendWhatsAppRecoveries } from './whatsapp.js';
import { fulfill, notifyPixExpired, retryFailedTracking, syncOrderWithProvider } from './orders.js';
import { runSubscriptionJobs } from './subscriptions.js';
import { processWaQueue, runUpsellBackfill, scheduleUpsell2 } from './waAudio.js';
import { getSettings } from './settings.js';
import { orgOfOrder, runAsOrg } from '../lib/tenant.js';
import { refreshPendingInvoices, retryClockErrors } from './invoices.js';

/**
 * Jobs de manutenção:
 *  1. Conciliação: consulta no gateway pedidos pendentes recentes (caso um webhook se perca).
 *  2. Pix vencido: continua pendente; webhooks recebem sale.canceled uma vez.
 *  3. Recuperação: e-mail para quem gerou o PIX e não pagou.
 */
export async function reconcilePending() {
  const since = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const { data } = await supabase
    .from('orders')
    .select('id')
    .in('status', ['pending', 'canceled']) // cancelado = Pix substituído que ainda pode ter sido pago
    .not('provider_charge_id', 'is', null)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(30);
  for (const o of data ?? []) {
    try {
      await syncOrderWithProvider(o.id);
    } catch (e: any) {
      logger.warn({ orderId: o.id, err: e?.message }, 'Conciliação falhou');
    }
  }
}

/** Pix vencido NÃO sai de pendente (fica em vendas pendentes); só notifica os webhooks uma vez. */
export async function expireOrders() {
  const now = Date.now();
  const { data } = await supabase
    .from('orders')
    .select('id, checkout_id')
    .eq('status', 'pending')
    .lt('expires_at', new Date(now - 2 * 60 * 1000).toISOString())
    .gt('expires_at', new Date(now - 24 * 60 * 60 * 1000).toISOString())
    .limit(100);
  if (!data?.length) return;
  const { data: done } = await supabase.from('events').select('order_id').eq('type', 'pix_expired').in('order_id', data.map((o) => o.id));
  const notified = new Set((done ?? []).map((e: any) => e.order_id));
  for (const o of data) if (!notified.has(o.id)) await notifyPixExpired(o.id, o.checkout_id);
}

/**
 * Pedidos marcados como "expirado" pela versão antiga voltam para pendente
 * (assim aparecem em vendas pendentes e recebem recuperação), sem precisar rodar SQL.
 */
export async function restoreExpiredToPending() {
  const { data } = await supabase.from('orders').update({ status: 'pending' }).eq('status', 'expired').select('id, checkout_id');
  if (!data?.length) return;
  await supabase.from('events').insert(data.map((o) => ({ order_id: o.id, checkout_id: o.checkout_id, type: 'pix_expired', data: {} })));
  logger.info({ count: data.length }, 'Pedidos expirados voltaram para pendente');
}

export async function sendRecoveries() {
  // cada produtor liga/desliga e define o tempo da própria recuperação; aqui busca a partir do mínimo (5 min)
  const olderThan = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const notBefore = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const { data } = await supabase
    .from('orders')
    .select(RECOVERY_ORDER_SELECT)
    .in('status', ['pending', 'expired'])
    .is('recovery_sent_at', null)
    .lt('created_at', olderThan)
    .gt('created_at', notBefore)
    .limit(20);

  // várias cobranças pendentes da mesma pessoa: um único e-mail, da mais recente
  const latestByCustomer = new Map<string, any>();
  for (const o of (data ?? []) as any[]) if (!latestByCustomer.has(o.customer_id) || latestByCustomer.get(o.customer_id).created_at < o.created_at) latestByCustomer.set(o.customer_id, o);
  for (const o of [...latestByCustomer.values()]) {
    const orgId = await orgOfOrder(o.id);
    const s = await runAsOrg(orgId, () => getSettings());
    if (!s.recovery.enabled || Date.now() - new Date(o.created_at).getTime() < s.recovery.delayMinutes * 60_000) continue;
    // marca antes para nunca enviar duas vezes
    const { data: claimed } = await supabase
      .from('orders')
      .update({ recovery_sent_at: new Date().toISOString() })
      .eq('id', o.id)
      .is('recovery_sent_at', null)
      .select('id');
    if (!claimed?.length || !o.customer || !o.checkout) continue;
    // as outras cobranças pendentes desta pessoa contam como já lembradas (um e-mail por cliente)
    await supabase.from('orders').update({ recovery_sent_at: new Date().toISOString() }).eq('customer_id', o.customer_id).eq('status', 'pending').is('recovery_sent_at', null);

    // não incomoda quem já comprou depois
    const { count } = await supabase
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('customer_id', o.customer_id)
      .eq('status', 'paid')
      .gt('created_at', new Date(Date.now() - 48 * 3600 * 1000).toISOString());
    if ((count ?? 0) > 0) continue;

    await runAsOrg(orgId, () => sendRecoveryForOrder(o)); // e-mail com o nome da loja do produtor
    await sleep(1500); // envio espaçado: rajadas de e-mails idênticos pesam contra a reputação
  }
}

/**
 * Venda paga sem e-mail de entrega (SMTP fora do ar ou limite do servidor): tenta de novo, até 5 vezes no total
 * (3 min depois se foi o limite do servidor; 10 min nos outros erros).
 */
export async function retryDeliveries() {
  const now = Date.now();
  const { data } = await supabase
    .from('orders')
    .select('id')
    .eq('status', 'paid')
    .is('delivered_at', null)
    .lt('paid_at', new Date(now - 3 * 60_000).toISOString())
    .gt('paid_at', new Date(now - 24 * 3600_000).toISOString())
    .limit(10);
  for (const o of data ?? []) {
    const { data: logs } = await supabase.from('integration_logs').select('created_at, message').eq('integration', 'email').eq('order_id', o.id).eq('event', 'delivery');
    const tries = (logs ?? []) as { created_at: string; message?: string | null }[];
    if (tries.length >= 5) continue;
    const lastLog = tries.reduce<(typeof tries)[number] | null>((a, l) => (!a || l.created_at > a.created_at ? l : a), null);
    const last = lastLog ? new Date(lastLog.created_at).getTime() || 0 : 0;
    // limite do servidor de e-mail: tenta de novo em 3 min (o marketing já está em pausa); outros erros: 10 min
    const { isRateLimitError } = await import('./email.js');
    const gap = isRateLimitError(String(lastLog?.message ?? '')) ? 3 * 60_000 : 10 * 60_000;
    if (last && now - last < gap) continue;
    await fulfill(o.id).catch((e) => logger.warn({ orderId: o.id, err: e?.message }, 'Reenvio da entrega falhou'));
  }
}

let running = false;
let runningMkt = false;
/** Momento da última execução dos jobs (exibido no diagnóstico do WhatsApp). */
export let lastJobRunAt: number | null = null;

/**
 * Rotinas rápidas e urgentes (a cada 1 min): conciliação do Pix, recuperação (e-mail + WhatsApp), entrega,
 * Pixel, assinaturas e notas. Ficam SEPARADAS dos e-mails de oferta: antes rodavam na mesma fila e a recuperação
 * esperava a lista/funil terminar de enviar (dezenas de e-mails), atrasando o lembrete do Pix.
 */
export async function runCoreJobs() {
  if (running) return;
  running = true;
  lastJobRunAt = Date.now();
  try {
    await restoreExpiredToPending();
    await reconcilePending();
    await expireOrders();
    await sendRecoveries();
    // checkout internacional: quem preencheu e saiu sem clicar em pagar (1 e-mail no idioma dele)
    await import('./leadRecovery.js').then((m) => m.sendLeadRecoveries()).catch((e) => logger.warn({ err: (e as Error)?.message }, 'Recuperação do checkout internacional falhou'));
    await sendWhatsAppRecoveries();
    await retryDeliveries();
    await retryFailedTracking().catch((e) => logger.warn({ err: (e as Error)?.message }, 'Reenvio de eventos falhou'));
    await runSubscriptionJobs().catch((e) => logger.warn({ err: (e as Error)?.message }, 'Rotina das assinaturas falhou'));
    await refreshPendingInvoices();
    await retryClockErrors(); // nota recusada só pelo relógio do Emissor Nacional: tenta de novo sozinha
  } catch (e) {
    logger.error({ err: e }, 'Jobs falharam');
  } finally {
    running = false;
  }
}

/** Ofertas e marketing (a cada 2 min, em paralelo às rotinas urgentes): podem demorar sem atrasar a recuperação. */
export async function runMarketingJobs() {
  if (runningMkt) return;
  runningMkt = true;
  try {
    // WhatsApp: todo número avisa quando a pessoa responde (senão ela não recebe o áudio e o link)
    await import('./waAudio.js').then((m) => m.ensureReplyWebhooks()).catch((e) => logger.warn({ err: (e as Error)?.message }, 'Aviso de respostas do WhatsApp falhou'));
    await scheduleUpsell2().catch((e) => logger.warn({ err: (e as Error)?.message }, 'Última chamada do upsell falhou'));
    await runUpsellBackfill().catch((e) => logger.warn({ err: (e as Error)?.message }, 'Upsell para compradores antigos falhou'));
    // aviso da área de membros para quem já comprou (antes dos importados: clientes primeiro)
    await import('./members.js').then((m) => m.sendMembersWelcomeBatch()).catch((e) => logger.warn({ err: (e as Error)?.message }, 'Aviso da área de membros falhou'));
    // e-mail para os contatos importados (envio gradual)
    await import('./clubOffer.js').then((m) => m.sendImportedEmails()).catch((e) => logger.warn({ err: (e as Error)?.message }, 'E-mail para importados falhou'));
    // sequência da lista: 2º (condição melhor) e 3º (última chance) para quem não comprou
    await import('./clubOffer.js').then((m) => m.sendImportedFollowups()).catch((e) => logger.warn({ err: (e as Error)?.message }, 'Sequência da lista falhou'));
    // oferta do Clube por e-mail (algumas horas depois da compra)
    await import('./clubOffer.js').then((m) => m.sendClubOfferEmails()).catch((e) => logger.warn({ err: (e as Error)?.message }, 'E-mail da oferta do Clube falhou'));
    // funil por e-mail: upsell (3 h), downsell (24 h) e última chance (3 dias) para quem não levou
    await import('./funnelEmails.js').then((m) => m.sendFunnelEmails()).catch((e) => logger.warn({ err: (e as Error)?.message }, 'Funil por e-mail falhou'));
    // cotação do dólar/euro (produtos internacionais): renova 1 vez por dia no Banco Central
    await import('./currency.js').then((m) => m.refreshRatesIfStale()).catch((e) => logger.warn({ err: (e as Error)?.message }, 'Cotação falhou'));
    // Clube automático: puxa produto novo/link novo dos nichos escolhidos (no máximo 1 vez por hora)
    await (async () => {
      const { getClubAuto, syncClubAuto } = await import('./clubAuto.js');
      const c = await getClubAuto();
      if (c.product_id && c.category_ids.length && (!c.last_sync || Date.now() - new Date(c.last_sync.at).getTime() > 3600_000)) await syncClubAuto();
    })().catch((e) => logger.warn({ err: (e as Error)?.message }, 'Clube automático falhou'));
  } catch (e) {
    logger.error({ err: e }, 'Jobs de marketing falharam');
  } finally {
    runningMkt = false;
  }
}

/** Tudo (usado pelo cron externo /api/jobs/run): as urgentes primeiro. */
export async function runJobs() {
  await runCoreJobs();
  await runMarketingJobs();
}

/** Ao ligar o servidor: deixa em memória o que toda visita ao checkout usa (a 1ª visita não espera o banco). */
export async function warmCaches() {
  try {
    (await import('./geoip.js')).warmGeoDb(); // base de cidade/estado por IP (~4 MB) em memória antes da 1ª visita
    const { ownerOrgId } = await import('../lib/tenant.js');
    await ownerOrgId();
    await getSettings();
    const { loadCheckout } = await import('./orders.js');
    const { data } = await supabase.from('checkouts').select('slug').eq('active', true).order('updated_at', { ascending: false }).limit(30);
    await Promise.allSettled(((data ?? []) as any[]).map((c) => loadCheckout(c.slug)));
  } catch (e) {
    logger.warn({ err: (e as Error)?.message }, 'Aquecimento do cache falhou (segue normal)');
  }
}

export function startJobs() {
  if (env.NODE_ENV !== 'test') setTimeout(() => void warmCaches(), 1_000).unref();
  // roda uma vez ao iniciar, mesmo com os jobs desligados
  setTimeout(() => void restoreExpiredToPending().catch(() => {}), 5_000).unref();
  if (!env.JOBS_ENABLED || env.NODE_ENV === 'test') return;
  // urgentes (Pix, recuperação, entrega) a cada 1 min; ofertas/marketing a cada 2 min, em paralelo
  setInterval(() => void runCoreJobs(), 60 * 1000).unref();
  setInterval(() => void runMarketingJobs(), 2 * 60 * 1000).unref();
  // fila dos áudios do WhatsApp: a cada 20 s (o áudio sai ~45 s depois do "posso falar com você?")
  // fila do WhatsApp: a cada 20 s, e também na hora exata do próximo passo (ex.: vídeo 15 s depois do áudio)
  const drainWa = async (): Promise<void> => {
    const wait = await processWaQueue();
    if (wait !== undefined) setTimeout(() => void drainWa(), wait + 300).unref();
  };
  setInterval(() => void drainWa(), 20_000).unref();
  setTimeout(() => void runCoreJobs(), 15_000).unref();
  setTimeout(() => void runMarketingJobs(), 45_000).unref();
  logger.info('Jobs ativos: recuperação/entrega a cada 1 min, ofertas a cada 2 min');
}
