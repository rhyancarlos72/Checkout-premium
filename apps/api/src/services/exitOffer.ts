import crypto from 'node:crypto';
import { z } from 'zod';
import { env } from '../config/env.js';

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
