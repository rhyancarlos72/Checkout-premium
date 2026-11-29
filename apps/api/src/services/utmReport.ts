import { supabase } from '../lib/core.js';

/**
 * Relatório de origens (UTMs): para cada origem (utm_source / utm_medium / utm_campaign), quantas pessoas visitaram
 * (checkout, loja ou página de oferta), quantos Pix foram gerados, quantos pagaram, o faturamento e a conversão
 * (pagos ÷ visitantes). As visitas vêm dos eventos de visita (com a UTM gravada); as vendas, do pedido.
 */
type Row = { source: string; medium: string; campaign: string; visitors: number; orders: number; paid: number; revenue_cents: number; conversion: number };
const NONE = '(sem UTM)';
const keyOf = (t: any) => [String(t?.utm_source || NONE), String(t?.utm_medium || ''), String(t?.utm_campaign || '')].map((s) => s.trim().slice(0, 100)) as [string, string, string];

/** Lê tudo em páginas de 1.000 (o banco devolve no máximo 1.000 linhas por consulta). */
async function allPages(make: () => any, max = 200) {
  const out: any[] = [];
  for (let page = 0; page < max; page++) {
    const { data } = await make().order('created_at', { ascending: true }).range(page * 1000, page * 1000 + 999);
    out.push(...((data ?? []) as any[]));
    if (!data || data.length < 1000) break;
  }
  return out;
}

export async function utmReport(from: Date, to: Date) {
  const range = (q: any) => q.gte('created_at', from.toISOString()).lt('created_at', to.toISOString());
  const [views, ords] = await Promise.all([
    allPages(() => range(supabase.from('events').select('session_id, data, created_at').in('type', ['page_view', 'offer_view', 'store_view']))),
    allPages(() => range(supabase.from('orders').select('status, total_cents, tracking, created_at')), 50),
  ]);
  const rows = new Map<string, Row & { _v: Set<string> }>();
  const rowOf = (t: any) => {
    const [source, medium, campaign] = keyOf(t);
    const k = `${source}|${medium}|${campaign}`;
    if (!rows.has(k)) rows.set(k, { source, medium, campaign, visitors: 0, orders: 0, paid: 0, revenue_cents: 0, conversion: 0, _v: new Set() });
    return rows.get(k)!;
  };
  for (const v of (views ?? []) as any[]) rowOf(v.data)._v.add(v.session_id ?? Math.random().toString());
  for (const o of (ords ?? []) as any[]) {
    const r = rowOf(o.tracking);
    r.orders++;
    if (o.status === 'paid') {
      r.paid++;
      r.revenue_cents += o.total_cents ?? 0;
    }
  }
  const list: Row[] = [...rows.values()].map(({ _v, ...r }) => {
    const visitors = Math.max(_v.size, r.orders); // visitas antigas não tinham UTM: nunca menos visitantes que pedidos
    return { ...r, visitors, conversion: visitors ? Math.round((r.paid / visitors) * 1000) / 10 : 0 };
  });
  list.sort((a, b) => Number(a.source === NONE) - Number(b.source === NONE) || b.revenue_cents - a.revenue_cents || b.visitors - a.visitors);
  const total = list.reduce((s, r) => ({ visitors: s.visitors + r.visitors, orders: s.orders + r.orders, paid: s.paid + r.paid, revenue_cents: s.revenue_cents + r.revenue_cents }), { visitors: 0, orders: 0, paid: 0, revenue_cents: 0 });
  return { rows: list.slice(0, 100), total: { ...total, conversion: total.visitors ? Math.round((total.paid / total.visitors) * 1000) / 10 : 0 } };
}
