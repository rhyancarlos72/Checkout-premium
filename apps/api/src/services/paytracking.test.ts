import { describe, expect, it, vi } from 'vitest';
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }));
process.env.PUBLIC_URL = 'https://example.com';
process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-test-key-test-key';
process.env.NODE_ENV = 'test';
const { productCode } = await import('../lib/core.js');
const { buildPayload } = await import('./paytracking.js');
const { clientIp, geoFromHeaders, phoneE164BR } = await import('../lib/core.js');

const order = {
  id: 'o1',
  number: 5,
  provider: 'efi',
  total_cents: 2990,
  created_at: new Date().toISOString(),
  ip: null,
  user_agent: null,
  tracking: { fbclid: 'AbC123', fbclid_at: '1700000000000', fbp: 'fb.1.1700000000000.123456789', utm_source: 'FB', src: 'x', initiate_checkout_event_id: 'ic_1', add_payment_info_event_id: 'api_1', purchase_event_id: 'purchase_1', geo_city: 'Fortaleza', geo_state: 'CE', geo_zip: '60000000', geo_country: 'BR' } as Record<string, any>,
  checkout_slug: '8939361',
  customer_id: 'cust-1',
  customer: { name: 'Maria Souza', email: ' M@X.com ', phone: '(11) 98888-7777', document: null },
  items: [
    { kind: 'main', name: 'Pack', price_cents: 1999, product_id: 'uuid-main', bump_id: null, product: { number: 1002 } },
    { kind: 'bump', name: 'Extra', price_cents: 991, product_id: 'uuid-bump', bump_id: 'b1', product: { number: 1003 } },
  ],
};

describe('PayTracking: ID do produto casa com o pixel', () => {
  it('envia o ID de 7 dígitos do painel como product_id', () => {
    const p = buildPayload(order, 'sale.approved');
    expect(p.product_id).toBe(productCode(1002));
    expect(p.product_id).toMatch(/^\d{7}$/);
    expect(p.product_uuid).toBe('uuid-main');
    expect(p.product_ids).toEqual([productCode(1002), productCode(1003)]);
    expect(p.products[1].id).toBe(productCode(1003));
  });
});

describe('taxa de correspondência (dados enviados)', () => {
  it('telefone com 55, e-mail normalizado, external_id estável, fbc pelo horário do clique', () => {
    const p = buildPayload(order, 'sale.approved');
    expect(p.customer.phone).toBe('5511988887777');
    expect(p.customer.email).toBe('m@x.com');
    expect(p.customer.external_id).toBe('cust-1');
    expect(p.tracking.fbc).toBe('fb.1.1700000000000.AbC123');
    expect(p.tracking.fbp).toBe('fb.1.1700000000000.123456789');
    expect(p.content_ids).toHaveLength(2);
    expect(p.num_items).toBe(2);
    expect(p.tracking.src).toBe('x');
  });
  it('phoneE164BR e IP real atrás de proxy', () => {
    expect(phoneE164BR('11 98888-7777')).toBe('5511988887777');
    expect(phoneE164BR('5511988887777')).toBe('5511988887777');
    expect(phoneE164BR('123')).toBeNull();
    expect(clientIp({ ip: '10.0.0.5', headers: { 'x-forwarded-for': '10.0.0.2, 187.10.20.30, 172.16.0.1' } })).toBe('187.10.20.30');
    expect(clientIp({ ip: '10.0.0.5', headers: { 'cf-connecting-ip': '2804:14c::1' } })).toBe('2804:14c::1');
    expect(clientIp({ ip: '::ffff:189.1.2.3', headers: {} })).toBe('189.1.2.3');
  });
});

describe('deduplicação e localização', () => {
  it('leva os IDs de todos os eventos, cidade/estado/CEP e action_source', () => {
    const p = buildPayload(order, 'sale.approved');
    expect(p.tracking.event_id).toBe('purchase_1');
    expect(p.tracking.initiate_checkout_event_id).toBe('ic_1');
    expect(p.tracking.add_payment_info_event_id).toBe('api_1');
    expect(buildPayload(order, 'sale.pending').tracking.event_id).toBe('ic_1');
    expect(p.customer.city).toBe('Fortaleza');
    expect(p.customer.state).toBe('CE');
    expect(p.customer.zip).toBe('60000000');
    expect(p.action_source).toBe('website');
  });
  it('lê a localização dos cabeçalhos da CDN', () => {
    expect(geoFromHeaders({ 'cf-ipcity': 'S%C3%A3o%20Paulo', 'cf-region-code': 'SP', 'cf-postal-code': '01000-000', 'cf-ipcountry': 'br' })).toEqual({ geo_city: 'São Paulo', geo_state: 'SP', geo_zip: '01000000', geo_country: 'BR' });
    expect(geoFromHeaders({})).toEqual({});
  });
});

describe('código curto do pedido', () => {
  it('é curto, ida e volta funciona e assinatura falsa é recusada', async () => {
    const { shortOrderCode, parseShortOrderCode } = await import('../lib/core.js');
    for (const n of [1001, 1234, 99999, 5_000_000]) {
      const c = shortOrderCode(n);
      expect(c.length).toBeLessThanOrEqual(9);
      expect(parseShortOrderCode(c)).toBe(n);
    }
    const c = shortOrderCode(1001);
    expect(parseShortOrderCode('zzzzz' + c.slice(5))).toBeNull();
    expect(parseShortOrderCode('abc')).toBeNull();
  });
});

describe('venda internacional: moeda real e país do comprador', () => {
  const intl = {
    ...order,
    provider: 'stripe',
    total_cents: 4990 + 991,
    tracking: { ...order.tracking, geo_city: undefined, geo_state: undefined, geo_zip: undefined, geo_country: 'ES' },
    customer: { name: 'Ana García', email: 'ana@x.es', phone: null, document: null },
    items: [
      { kind: 'bump', name: 'Bônus', price_cents: 991, product_id: 'uuid-bump', bump_id: 'b1', product: { number: 1003 } },
      { kind: 'main', name: 'Pack', price_cents: 4990, product_id: 'uuid-main', bump_id: null, product: { number: 1002 } },
    ],
    fx: { currency: 'eur', lang: 'es', total: 1027, lines: [{ name: 'Pack', cents: 849, kind: 'main', bump_id: null }, { name: 'Bono', cents: 178, kind: 'bump', bump_id: 'b1' }] },
  };
  it('valor e moeda que a pessoa pagou (€), preço de cada item na mesma moeda, reais em campo extra', () => {
    const p = buildPayload(intl as any, 'sale.approved');
    expect(p).toMatchObject({ value: 10.27, currency: 'EUR', value_brl: 59.81, language: 'es' });
    expect(p.products.map((x: any) => [x.kind, x.price])).toEqual([['bump', 1.78], ['main', 8.49]]);
    expect(p.contents.map((x: any) => x.item_price)).toEqual([1.78, 8.49]);
    expect(p.customer).toMatchObject({ country: 'ES', city: null, state: null, phone: null });
  });
  it('telefone estrangeiro (+34…/+1…) vai completo, sem o 55 do Brasil', () => {
    const withPhone = (phone: string) => buildPayload({ ...intl, customer: { ...intl.customer, phone } } as any, 'sale.approved').customer.phone;
    expect(withPhone('+34612345678')).toBe('34612345678');
    expect(withPhone('+12125551234')).toBe('12125551234'); // 11 dígitos, mas é dos EUA: nada de 55
    expect(phoneE164BR('+123')).toBeNull();
  });
  it('venda aprovada: país da Stripe (cobrança/cartão) vale mais que o IP', () => {
    const paid = { ...intl, tracking: { ...intl.tracking, geo_country: 'FR', pay_country: 'ES' } };
    expect(buildPayload(paid as any, 'sale.approved').customer.country).toBe('ES');
  });
  it('sem país pelo IP: usa o idioma/moeda escolhidos (es + € = ES); nunca "BR" numa venda de fora', () => {
    const noGeo = { ...intl, tracking: { fbp: 'x' } };
    expect(buildPayload(noGeo as any, 'sale.approved').customer.country).toBe('ES');
    expect(buildPayload({ ...noGeo, fx: { ...intl.fx, lang: 'en', currency: 'usd' } } as any, 'sale.approved').customer.country).toBe('US');
    expect(buildPayload({ ...noGeo, fx: { ...intl.fx, lang: 'es', currency: 'usd' } } as any, 'sale.approved').customer.country).toBeNull();
  });
  it('pedido antigo sem kind nas linhas: preço proporcional; Pix continua em reais e BR', () => {
    const old = { ...intl, fx: { currency: 'usd', lang: 'en', total: 1100, lines: [{ name: 'Pack', cents: 913 }, { name: 'Bonus', cents: 187 }] } };
    const p = buildPayload(old as any, 'sale.approved');
    expect(p.currency).toBe('USD');
    expect(p.value).toBe(11);
    expect(p.products.map((x: any) => x.price)).toEqual([1.82, 9.18]);
    const pix = buildPayload({ ...order, tracking: {} } as any, 'sale.approved');
    expect(pix).toMatchObject({ value: 29.9, currency: 'BRL', value_brl: 29.9, language: 'pt' });
    expect(pix.customer.country).toBe('BR');
  });
});

describe('moeda cobrada pela Stripe (qualquer moeda)', () => {
  const base = {
    ...order,
    provider: 'stripe',
    total_cents: 4990 + 991,
    items: [
      { kind: 'main', name: 'Pack', price_cents: 4990, product_id: 'uuid-main', bump_id: null, product: { number: 1002 } },
      { kind: 'bump', name: 'Bônus', price_cents: 991, product_id: 'uuid-bump', bump_id: 'b1', product: { number: 1003 } },
    ],
    fx: { currency: 'usd', lang: 'es', total: 1100, lines: [{ name: 'Pack', cents: 917, kind: 'main', bump_id: null }, { name: 'Bono', cents: 183, kind: 'bump', bump_id: 'b1' }] },
  };
  it('Stripe cobrou em pesos mexicanos (preço local): Purchase vai em MXN com o valor cobrado', () => {
    const p = buildPayload({ ...base, tracking: { ...order.tracking, paid_currency: 'MXN', paid_amount_minor: 18950 } } as any, 'sale.approved');
    expect(p).toMatchObject({ value: 189.5, currency: 'MXN', value_brl: 59.81, language: 'es' });
    expect(p.products.map((x: any) => x.price)).toEqual([158.1, 31.4]);
  });
  it('moeda sem centavos (CLP/JPY) e com 3 casas (KWD) na escala certa', () => {
    expect(buildPayload({ ...base, tracking: { paid_currency: 'CLP', paid_amount_minor: 9900 } } as any, 'sale.approved')).toMatchObject({ value: 9900, currency: 'CLP' });
    expect(buildPayload({ ...base, tracking: { paid_currency: 'KWD', paid_amount_minor: 3150 } } as any, 'sale.approved')).toMatchObject({ value: 3.15, currency: 'KWD' });
  });
  it('mesma moeda escolhida: mantém as linhas; valor diferente do calculado vale o cobrado', () => {
    const same = buildPayload({ ...base, tracking: { paid_currency: 'USD', paid_amount_minor: 1100 } } as any, 'sale.approved');
    expect(same).toMatchObject({ value: 11, currency: 'USD' });
    expect(same.products.map((x: any) => x.price)).toEqual([9.17, 1.83]);
    expect(buildPayload({ ...base, tracking: { paid_currency: 'USD', paid_amount_minor: 1150 } } as any, 'sale.approved')).toMatchObject({ value: 11.5, currency: 'USD' });
  });
  it('checkout em peso chileno (moeda local): fx em "centavos", Stripe sem centavos → mesmo valor, linhas mantidas', () => {
    const clp = { ...base, fx: { currency: 'clp', lang: 'es', total: 1_000_000, lines: [{ name: 'Pack', cents: 840_000, kind: 'main', bump_id: null }, { name: 'Bono', cents: 160_000, kind: 'bump', bump_id: 'b1' }] } };
    const p = buildPayload({ ...clp, tracking: { paid_currency: 'CLP', paid_amount_minor: 10_000 } } as any, 'sale.approved');
    expect(p).toMatchObject({ value: 10000, currency: 'CLP' });
    expect(p.products.map((x: any) => x.price)).toEqual([8400, 1600]);
  });
  it('sem o dado da Stripe (pedido antigo) continua na moeda escolhida; Pix nunca usa esse campo', () => {
    expect(buildPayload({ ...base, tracking: {} } as any, 'sale.approved')).toMatchObject({ value: 11, currency: 'USD' });
    expect(buildPayload({ ...order, tracking: { paid_currency: 'MXN', paid_amount_minor: 100 } } as any, 'sale.approved')).toMatchObject({ value: 29.9, currency: 'BRL' });
  });
});
