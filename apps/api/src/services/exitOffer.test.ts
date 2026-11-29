import { describe, expect, it } from 'vitest';
process.env.PUBLIC_URL = 'https://checkout.loja.com';
process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-test-key-test-key';
process.env.NODE_ENV = 'test';
const { exitCode, checkExitCode, isExitCode, readExitOffer } = await import('./exitOffer.js');

describe('cupom de saída', () => {
  it('o código do popup vale no checkout certo, dentro do prazo', () => {
    const now = Date.now();
    const { code } = exitCode('ck-1', 15, now);
    expect(isExitCode(code)).toBe(true);
    expect(checkExitCode(code, 'ck-1', now)).toEqual({ ok: true });
    expect(checkExitCode(code.toLowerCase(), 'ck-1', now)).toEqual({ ok: true });
  });
  it('não vale em outro checkout, depois do prazo nem inventado', () => {
    const now = Date.now();
    const { code } = exitCode('ck-1', 15, now);
    expect(checkExitCode(code, 'ck-2', now).ok).toBe(false);
    expect(checkExitCode(code, 'ck-1', now + 16 * 60_000)).toEqual({ ok: false, reason: 'O cupom expirou' });
    expect(checkExitCode('SAIDA-ZZZZZZ-ABCDEF1234', 'ck-1', now).ok).toBe(false);
    expect(checkExitCode('SAIDA10', 'ck-1', now).ok).toBe(false);
  });
  it('só vale com a oferta ligada', () => {
    expect(readExitOffer(null)).toBeNull();
    expect(readExitOffer({ enabled: false, percent: 10 })).toBeNull();
    expect(readExitOffer({ enabled: true, percent: 15 })).toMatchObject({ percent: 15, minutes: 15 });
    expect(readExitOffer({ enabled: true, percent: 95 })).toBeNull(); // acima do limite
  });
});
