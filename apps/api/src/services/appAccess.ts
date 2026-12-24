import { supabase } from '../lib/core.js';

/**
 * Produto entregue num app nosso (ex.: Gerador de Etiquetas): o link de acesso do produto leva o código do pedido
 * ("https://app/acesso.php?p={pedido}"), então cada comprador recebe um link só dele.
 * O app recebe o aviso da venda (webhook "app") e SEMPRE confere aqui se o pedido está pago: não há senha para vazar.
 */
export const ORDER_TAG = '{pedido}';
export const isAppLink = (url?: string | null) => String(url ?? '').includes(ORDER_TAG);
export const appLink = (url: string, token: string) => url.split(ORDER_TAG).join(encodeURIComponent(token));

/** Dados do pedido para o app (só pedidos com produto entregue por app; os outros "não existem"). */
export async function appOrder(token: string) {
  const { data } = await supabase
    .from('orders')
    .select('id, status, paid_at, customer:customers(name, email), items:order_items(product:products(number, delivery_type, delivery_url))')
    .eq('public_token', token)
    .maybeSingle();
  const o: any = data;
  const products = ((o?.items ?? []) as any[]).map((i) => i.product).filter((p) => p?.delivery_type === 'link' && isAppLink(p.delivery_url));
  if (!o || !products.length) return null;
  return {
    order_id: o.id as string,
    status: o.status as string,
    paid_at: (o.paid_at ?? null) as string | null,
    products: products.map((p) => p.number as number),
    name: (o.customer?.name ?? '') as string,
    email: String(o.customer?.email ?? '').trim().toLowerCase(),
  };
}
