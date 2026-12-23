import { z } from 'zod';
import { env } from '../config/env.js';
import { HttpError, logger, supabase } from '../lib/core.js';
import { ownerOrgId } from '../lib/tenant.js';

/**
 * Funil por e-mail (depois da compra): quem comprou o produto principal e não levou o upsell recebe
 *  1) o UPSELL (ex.: 3 h depois), 2) o DOWNSELL (ex.: 24 h), 3) a ÚLTIMA CHANCE do downsell (ex.: 3 dias).
 * Cada produto usa o upsell e o downsell configurados no Funil de vendas. Para sozinho quando a pessoa compra
 * (upsell ou downsell) ou se descadastra. Envio das 7h às 23h, 1 vez por etapa por pedido.
 */
const KEY = 'funnel_emails';
// estilo de cada etapa: o que mais converte em cada momento (pessoal cai mais na caixa principal; pincel mostra o produto)
const stepSchema = (hours: number, subject: string, text: string, style: 'pessoal' | 'misto' | 'pincel') =>
  z
    .object({
      enabled: z.boolean().default(true),
      hours: z.number().int().min(1).max(24 * 30).default(hours),
      subject: z.string().trim().min(2).max(140).default(subject),
      text: z.string().trim().min(2).max(2000).default(text),
      style: z.enum(['pessoal', 'misto', 'pincel']).default(style),
    })
    .prefault({});
export const funnelEmailsSchema = z.object({
  enabled: z.boolean().default(false),
  /** quem assina (ex.: "Rhyan, da Prime Pay"); vazio = o da Lista de e-mail */
  signature: z.string().trim().max(60).default(''),
  steps: z
    .object({
      upsell: stepSchema(3, '{nome}, separei uma coisa pra você', 'Oi, {nome}! Tudo bem?\n\nVi que você levou o {produto}. Ótima escolha!\n\nQuem leva o {produto} também costuma aproveitar o {oferta}. Por ser cliente, separei um valor especial pra você:', 'misto'),
      downsell: stepSchema(24, '{nome}, consegui uma condição melhor pra você', 'Oi, {nome}!\n\nSei que nem sempre é o momento. Por isso consegui uma condição bem mais em conta, só pra quem já é cliente:', 'pincel'),
      last: stepSchema(72, '{nome}, último dia dessa condição', 'Oi, {nome}!\n\nPassando só pra avisar: essa condição especial termina hoje. Depois volta ao preço normal.', 'misto'),
    })
    .prefault({}),
});
export type FunnelEmails = z.infer<typeof funnelEmailsSchema>;
type StepKey = keyof FunnelEmails['steps'];
const STEPS: StepKey[] = ['upsell', 'downsell', 'last'];

export async function getFunnelEmails(): Promise<FunnelEmails> {
  const { data } = await supabase.from('settings').select('value').eq('key', KEY).maybeSingle();
  const r = funnelEmailsSchema.safeParse((data as any)?.value ?? {});
  return r.success ? r.data : funnelEmailsSchema.parse({});
}
export async function saveFunnelEmails(input: unknown) {
  const v = funnelEmailsSchema.parse(input);
  const { error } = await supabase.from('settings').upsert({ key: KEY, value: v, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(500, error.message);
  return v;
}

const spHour = (now: number) => new Date(now - 3 * 3600_000).getUTCHours();
const utm = (step: StepKey) => `utm_source=email&utm_medium=funil&utm_campaign=${step}`;

/** Oferta da etapa para o pedido: upsell do produto (página ou popup) ou o downsell do funil. */
async function offerFor(step: StepKey, mainProduct: string, token: string) {
  if (step === 'upsell') {
    const { data: up } = await supabase.from('upsells').select('offer_product_id, price_cents, compare_at_cents, active, page:upsell_pages(slug, active), offer:products!upsells_offer_product_id_fkey(name, image_url)').eq('product_id', mainProduct).eq('active', true).maybeSingle();
    const u: any = up;
    if (!u) return null;
    const page = u.page?.active && u.page?.slug ? u.page.slug : null;
    return {
      productId: u.offer_product_id as string,
      name: u.offer?.name ?? 'Oferta especial',
      image: u.offer?.image_url ? String(u.offer.image_url).split('#')[0] : null,
      priceCents: u.price_cents as number,
      compareCents: (u.compare_at_cents ?? null) as number | null,
      url: page ? `${env.PUBLIC_URL}/oferta/${page}?o=${token}&${utm(step)}` : `${env.PUBLIC_URL}/pedido/${token}?oferta=upsell&${utm(step)}`,
    };
  }
  const { downsellFor } = await import('./funnels.js');
  const d = await downsellFor(mainProduct);
  if (!d) return null;
  return {
    productId: d.offer_product_id,
    name: d.title || d.product.name,
    image: d.image_url || (d.product.image_url ? String(d.product.image_url).split('#')[0] : null),
    priceCents: d.price_cents,
    compareCents: d.compare_at_cents ?? null,
    url: `${env.PUBLIC_URL}/pedido/${token}?oferta=downsell&${utm(step)}`,
  };
}

/** Rodado pelos jobs: envia as etapas que venceram (até 40 por rodada). */
export async function sendFunnelEmails(now = Date.now()) {
  const cfg = await getFunnelEmails();
  if (!cfg.enabled) return 0;
  const h = spHour(now);
  if (h < 7 || h >= 23) return 0;
  const { sendFunnelEmail, emailConfigured, marketingRoom, marketingCooldown } = await import('./email.js');
  let room = Math.min(40, await marketingRoom(now)); // limite do servidor de e-mail (o de acesso tem prioridade)
  if (room <= 0) return 0;
  const { ownedProductIds } = await import('./members.js');
  let signature = cfg.signature;
  if (!signature) {
    const { getClubOffer } = await import('./clubOffer.js');
    signature = (await getClubOffer().catch(() => null))?.imported.signature ?? '';
  }
  let sent = 0;
  const owner = await ownerOrgId();
  for (const step of STEPS) {
    const st = cfg.steps[step];
    if (!st.enabled) continue;
    // pedidos pagos entre (agora − horas − 2 dias) e (agora − horas): quem passou do tempo e ainda não recebeu
    const to = new Date(now - st.hours * 3600_000).toISOString();
    const from = new Date(now - (st.hours + 48) * 3600_000).toISOString();
    const { data: ords } = await supabase
      .from('orders')
      .select('id, public_token, customer_id, checkout_id, org_id, provider, tracking, customer:customers(name, email), items:order_items(kind, product_id, name)')
      .eq('status', 'paid')
      .gte('paid_at', from)
      .lt('paid_at', to)
      .order('paid_at', { ascending: true })
      .limit(300);
    // só clientes da Prime: o funil oferece produtos da Prime, nunca para clientes de produtores
    const list = ((ords ?? []) as any[]).filter((o) => !o.tracking?.upsell_of && o.customer?.email && o.provider !== 'stripe' && (!owner || !o.org_id || o.org_id === owner)); // compra internacional: o funil é em português e no Pix
    if (!list.length) continue;
    const { data: done } = await supabase.from('events').select('order_id, data').eq('type', 'funnel_email').in('order_id', list.map((o) => o.id));
    const already = new Set(((done ?? []) as any[]).filter((e) => e.data?.step === step).map((e) => e.order_id));
    for (const o of list) {
      if (room <= 0) return sent;
      if (already.has(o.id)) continue;
      const main = (o.items ?? []).find((i: any) => i.kind === 'main');
      if (!main?.product_id) continue;
      // marca antes de enviar: nunca 2 vezes a mesma etapa para o mesmo pedido
      const mark = (data: Record<string, unknown>) => supabase.from('events').insert({ order_id: o.id, checkout_id: o.checkout_id, type: 'funnel_email', data: { step, ...data } });
      // já levou o upsell/downsell deste pedido: o funil para
      const { data: child } = await supabase.from('orders').select('id').eq('tracking->>upsell_of', o.id).eq('status', 'paid').limit(1);
      if (child?.length) {
        await mark({ skipped: 'comprou' });
        continue;
      }
      const offer = await offerFor(step, main.product_id, o.public_token).catch(() => null);
      if (!offer || (o.customer_id && (await ownedProductIds(o.customer_id)).has(offer.productId))) {
        await mark({ skipped: offer ? 'ja_tem' : 'sem_oferta' });
        continue;
      }
      // downsell pelo link: a página do pedido mostra o downsell (como se tivesse recusado o upsell)
      if (step !== 'upsell') {
        const { data: dec } = await supabase.from('events').select('id').eq('order_id', o.id).eq('type', 'upsell_declined').limit(1);
        if (!dec?.length) await supabase.from('events').insert({ order_id: o.id, checkout_id: o.checkout_id, type: 'upsell_declined', data: { by: 'funil_email' } });
      }
      await mark({});
      const ok = await sendFunnelEmail(
        { to: o.customer.email, name: o.customer.name ?? '', boughtName: main.name, step, subject: st.subject, text: st.text, style: st.style, offer, signature: signature || undefined },
        o.id,
        `fun-${step}-${o.id}`,
      ).catch((e) => (logger.warn({ err: e?.message }, 'Funil por e-mail: envio falhou'), false));
      if (!ok && emailConfigured()) {
        // falhou no envio: tira a marca e tenta de novo (limite do servidor sempre volta; outras falhas, até 3 vezes)
        const limited = Boolean(marketingCooldown());
        if (!limited) await supabase.from('events').insert({ order_id: o.id, checkout_id: o.checkout_id, type: 'funnel_email_fail', data: { step } });
        const { data: fl } = limited ? { data: [] as any[] } : await supabase.from('events').select('data').eq('order_id', o.id).eq('type', 'funnel_email_fail');
        if (((fl ?? []) as any[]).filter((x) => x.data?.step === step).length < 3) await supabase.from('events').delete().eq('order_id', o.id).eq('type', 'funnel_email').eq('data->>step', step);
        if (limited) return sent; // bateu no limite: para (volta em 1 hora)
      }
      sent++;
      room--;
    }
  }
  return sent;
}

/** Números de cada etapa (últimos `days` dias): enviados e quem clicou. */
export async function funnelEmailStats(days = 30) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const out: Record<string, { sent: number; clicked: number }> = {};
  for (const step of STEPS) {
    const { data: ev } = await supabase.from('events').select('data').eq('type', 'funnel_email').gte('created_at', since).limit(50000);
    const sent = ((ev ?? []) as any[]).filter((e) => e.data?.step === step && !e.data?.skipped).length;
    const { data: cl } = await supabase.from('events').select('session_id').eq('type', 'email_click').like('session_id', `fun-${step}-%`).gte('created_at', since).limit(50000);
    out[step] = { sent, clicked: new Set(((cl ?? []) as any[]).map((c) => c.session_id)).size };
  }
  return out;
}

/** Teste: monta a etapa com o pedido pago mais recente que tenha oferta e manda só para o e-mail informado. */
export async function sendFunnelTest(to: string, step: StepKey) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return { ok: false, message: 'Informe um e-mail válido' };
  if (!STEPS.includes(step)) return { ok: false, message: 'Etapa inválida' };
  const cfg = await getFunnelEmails();
  const { data: ords } = await supabase.from('orders').select('id, public_token, tracking, customer:customers(name), items:order_items(kind, product_id, name)').eq('status', 'paid').order('paid_at', { ascending: false }).limit(50);
  for (const o of (ords ?? []) as any[]) {
    if (o.tracking?.upsell_of) continue;
    const main = (o.items ?? []).find((i: any) => i.kind === 'main');
    if (!main?.product_id) continue;
    const offer = await offerFor(step, main.product_id, 'teste').catch(() => null);
    if (!offer) continue;
    const { sendFunnelEmail } = await import('./email.js');
    const st = cfg.steps[step];
    const ok = await sendFunnelEmail({ to, name: o.customer?.name ?? 'Cliente', boughtName: main.name, step, subject: st.subject, text: st.text, style: st.style, offer, signature: cfg.signature || undefined }, o.id, `fun-test-${Date.now()}`);
    return { ok, message: ok ? `Teste enviado para ${to} (exemplo: quem comprou ${main.name})` : 'Não foi possível enviar: confira o e-mail em Integrações' };
  }
  return { ok: false, message: step === 'upsell' ? 'Nenhum produto vendido recentemente tem upsell configurado' : 'Nenhum produto vendido recentemente tem downsell configurado' };
}
