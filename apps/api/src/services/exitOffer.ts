import crypto from 'node:crypto';
import { z } from 'zod';
import { env } from '../config/env.js';
import { HttpError, supabase } from '../lib/core.js';
import { isOwnerOrg } from '../lib/tenant.js';

/**
 * Cupom de saída do checkout: quando a pessoa tenta sair (botão "voltar" ou mouse indo fechar a aba), aparece um
 * popup com X% OFF. O cupom não fica na tabela de cupons: é um código assinado (SAIDA-<validade>-<assinatura>),
 * gerado só pelo popup e válido só naquele checkout até a hora marcada. Digitar outro código não funciona.
 */
export const exitOfferSchema = z.object({
  enabled: z.boolean().default(false),
  percent: z.number().int().min(1).max(90).default(10),
  title: z.string().trim().max(80).default('Espera! Não vai embora 😢'),
  text: z.string().trim().max(240).default('Temos um cupom especial para você finalizar a compra agora:'),
  minutes: z.number().int().min(1).max(1440).default(15),
});
export type ExitOffer = z.infer<typeof exitOfferSchema>;
export const readExitOffer = (v: unknown): ExitOffer | null => {
  const r = exitOfferSchema.safeParse(v ?? {});
  return r.success && r.data.enabled ? r.data : null;
};

const sig = (checkoutId: string, exp: string) => crypto.createHmac('sha256', env.SUPABASE_SERVICE_ROLE_KEY).update(`exit:${checkoutId}:${exp}`).digest('hex').slice(0, 10).toUpperCase();

/** Gera o código do popup (vale `minutes` minutos, só neste checkout). */
export function exitCode(checkoutId: string, minutes: number, now = Date.now()) {
  const exp = Math.floor((now + minutes * 60_000) / 1000).toString(36).toUpperCase();
  return { code: `SAIDA-${exp}-${sig(checkoutId, exp)}`, expires_at: new Date(parseInt(exp, 36) * 1000).toISOString() };
}
export const isExitCode = (code?: string | null) => /^SAIDA-/i.test(code ?? '');

/** Confere o código: assinatura do checkout e validade. Devolve o motivo quando não vale. */
export function checkExitCode(code: string, checkoutId: string, now = Date.now()): { ok: true } | { ok: false; reason: string } {
  const m = /^SAIDA-([0-9A-Z]{4,10})-([0-9A-F]{10})$/.exec(code.toUpperCase());
  if (!m) return { ok: false, reason: 'Cupom inválido' };
  const good = sig(checkoutId, m[1]);
  if (!crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(good))) return { ok: false, reason: 'Cupom inválido' };
  if (parseInt(m[1], 36) * 1000 < now) return { ok: false, reason: 'O cupom expirou' };
  return { ok: true };
}

// ------------------------------------------------------------------ cupom de saída em TODOS os checkouts
/** Um botão liga o cupom de saída em todos os checkouts (ex.: 10%). Checkout com cupom próprio ligado usa o dele. */
const ALL_KEY = 'exit_offer_all';
let allCache: { at: number; v: ExitOffer } | null = null;
export async function getExitOfferAll(): Promise<ExitOffer> {
  if (allCache && Date.now() - allCache.at < 30_000) return allCache.v;
  const { data } = await supabase.from('settings').select('value').eq('key', ALL_KEY).maybeSingle();
  const r = exitOfferSchema.safeParse((data as any)?.value ?? {});
  const v = r.success ? r.data : exitOfferSchema.parse({});
  allCache = { at: Date.now(), v };
  return v;
}
export async function saveExitOfferAll(input: unknown) {
  const v = exitOfferSchema.parse(input);
  const { error } = await supabase.from('settings').upsert({ key: ALL_KEY, value: v, updated_at: new Date().toISOString() });
  if (error) throw new HttpError(500, error.message);
  allCache = null;
  return v;
}
export const resetExitOfferAllCache = () => (allCache = null);
/** Cupom de saída que vale para o checkout: o próprio (se ligado) ou o de todos os checkouts (se ligado). */
export async function exitOfferFor(checkout: { exit_offer?: unknown; org_id?: string | null; product?: { club?: boolean } | null }) {
  const own = readExitOffer(checkout.exit_offer);
  if (own) return own;
  if (checkout.product?.club) return null; // Clube (mensalidade) fica fora do cupom geral
  // o cupom de "todos os checkouts" é da Prime: nunca dá desconto no produto de outro produtor
  if (!(await isOwnerOrg(checkout.org_id ?? null))) return null;
  const all = await getExitOfferAll().catch(() => null);
  return all?.enabled ? all : null;
}
