import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { orgKey } from '../lib/tenant.js';
import { supabase } from '../lib/core.js';

/**
 * Webhooks de saída configurados no painel (Integrações → Webhooks).
 * Guardados em `settings` (chave "webhooks"), tabela com RLS só para admins; o
 * servidor lê com a service role. Token e segredo NUNCA são devolvidos inteiros ao navegador.
 */
export const WEBHOOK_EVENTS = ['sale.pending', 'sale.approved', 'sale.canceled', 'sale.refunded'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export interface Webhook {
  id: string;
  name: string;
  /** app: libera o acesso num app nosso (vai só o código do pedido, e o app confere aqui) */
  preset: 'paytracking' | 'custom' | 'app';
  /** só vendas com um destes produtos (vazio = todas) */
  product_ids?: string[];
  url: string;
  token: string;
  secret: string;
  events: WebhookEvent[];
  active: boolean;
  created_at: string;
  /** true para o webhook vindo das variáveis PAYTRACKING_* (somente leitura no painel) */
  fromEnv?: boolean;
}

const KEY = 'webhooks';
// cada produtor tem os próprios destinos (PayTracking, pixel, tokens): nada se mistura entre organizações
const cache = new Map<string, { items: Webhook[]; at: number }>();

export async function listWebhooks(): Promise<Webhook[]> {
  const key = await orgKey(KEY);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 15_000) return hit.items;
  const { data } = await supabase.from('settings').select('value').eq('key', key).maybeSingle();
  const items = (((data as any)?.value?.items ?? []) as Webhook[]).filter((w) => w && w.id && w.url);
  cache.set(key, { items, at: Date.now() });
  return items;
}

export async function saveWebhooks(items: Webhook[]) {
  const { error } = await supabase.from('settings').upsert({ key: await orgKey(KEY), value: { items }, updated_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
  cache.clear();
}

export const newWebhookId = () => crypto.randomUUID();

/** Webhook legado das variáveis de ambiente (continua funcionando como alternativa). */
export function envWebhook(): Webhook | null {
  if (!env.PAYTRACKING_URL || !env.PAYTRACKING_TOKEN) return null;
  return {
    id: 'env',
    name: 'PayTracking (variáveis de ambiente)',
    preset: 'paytracking',
    url: env.PAYTRACKING_URL,
    token: env.PAYTRACKING_TOKEN,
    secret: env.PAYTRACKING_SECRET ?? '',
    events: [...WEBHOOK_EVENTS],
    active: true,
    created_at: '',
    fromEnv: true,
  };
}

/** Todos os destinos (painel + env), sem duplicar a mesma URL+token. */
export async function allWebhooks(): Promise<Webhook[]> {
  const items = await listWebhooks();
  // o PayTracking das variáveis de ambiente é da Prime: nunca recebe vendas de produtores
  const e = (await orgKey(KEY)) === KEY ? envWebhook() : null;
  if (e && !items.some((w) => w.url === e.url && w.token === e.token)) return [...items, e];
  return items;
}

export async function targetsFor(event: string) {
  // chargeback conta como reembolso para o app (tira o acesso)
  return (await allWebhooks()).filter((w) => w.active && ((w.events as string[]).includes(event) || (w.preset === 'app' && event === 'sale.chargeback' && w.events.includes('sale.refunded'))));
}

export const mask = (v: string) => (v ? `••••${v.slice(-4)}` : '');
