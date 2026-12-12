import { describe, expect, it, vi } from 'vitest';
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }));
process.env.PUBLIC_URL = 'https://example.com';
process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-test-key-test-key';
process.env.NODE_ENV = 'test';
const { toForeign, foreignTotals, stripeUnits, currencyOfCountry, isCurrency } = await import('./currency.js');

describe('moedas locais', () => {
  const fx = { rates: { usd: 5.4, mxn: 1 / 3.4, clp: 1 / 170, cop: 1 / 750 }, margin: 5 };
  it('dólar continua no centavo; moeda local arredonda para cima no "degrau" (preço redondo)', () => {
    expect(toForeign(1999, 'usd', fx)).toBe(389); // 3,887 → US$ 3,89 (igual a antes)
    expect(toForeign(1999, 'mxn', fx)).toBe(7200); // MX$ 71,36 → MX$ 72
    expect(toForeign(1999, 'clp', fx)).toBe(357000); // CLP 3.568 → CLP 3.570
    expect(toForeign(4990, 'cop', fx)).toBe(3930000); // COP 39.296 → COP 39.300
    expect(toForeign(1999, 'ars', fx)).toBeNull(); // sem cotação
  });
  it('desconto de cupom também fica redondo nas moedas sem centavos', () => {
    const t = foreignTotals([{ brl: 1999 }], 200, 'clp', fx)!;
    expect(t.discount % 1000).toBe(0);
    expect(t.total).toBe(t.subtotal - t.discount);
  });
  it('Stripe recebe peso chileno/guarani sem centavos; o resto em centavos', () => {
    expect(stripeUnits('clp', 357000)).toBe(3570);
    expect(stripeUnits('pyg', 3500000)).toBe(35000);
    expect(stripeUnits('mxn', 7200)).toBe(7200);
  });
  it('país → moeda', () => {
    expect(currencyOfCountry('MX')).toBe('mxn');
    expect(currencyOfCountry('ar')).toBe('ars');
    expect(currencyOfCountry('EC')).toBeNull(); // Equador usa dólar
    expect(isCurrency('mxn')).toBe(true);
    expect(isCurrency('xyz')).toBe(false);
  });
});
