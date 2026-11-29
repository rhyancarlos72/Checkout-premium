import { describe, expect, it, vi } from 'vitest';
const sent: any[] = [];
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: async (m: any) => sent.push(m) }) } }));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => {
    const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { value: { store: { name: 'Loja Teste', supportEmail: 'suporte@loja.com', document: '' } } } }), insert: async () => ({}), then: (r: any) => r({ count: 0 }) };
    return { from: () => q };
  },
}));
process.env.PUBLIC_URL = 'https://checkout.loja.com';
process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-test-key-test-key';
process.env.SMTP_HOST = 'smtp.test';
process.env.SMTP_USER = 'vendas@loja.com';
process.env.SMTP_PASS = 'x';
process.env.NODE_ENV = 'test';
const { sendRecoveryEmail, sendDeliveryEmail, unsubscribeSig, buildReturningEmail } = await import('./email.js');
const { baseName } = await import('./store.js');

describe('e-mail de recuperação', () => {
  it('sai com texto, Reply-To, descadastro de 1 clique e assunto pessoal', async () => {
    const ok = await sendRecoveryEmail({ orderId: 'o1', to: 'Maria@x.com', name: 'maria souza', productName: 'Pack Etiquetas', extras: ['Bônus'], totalCents: 1999, url: 'https://checkout.loja.com/checkout?produto_id=1&recover=abc', guaranteeDays: 7 });
    expect(ok).toBe(true);
    const m = sent[0];
    expect(m.subject).toBe('Maria, seu pedido de Pack Etiquetas ficou pendente');
    expect(m.from.name).toBe('Loja Teste');
    expect(m.replyTo).toBe('suporte@loja.com');
    expect(m.text).toContain('Pagar meu Pix: https://checkout.loja.com/checkout');
    expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(m.headers['List-Unsubscribe']).toContain(unsubscribeSig('maria@x.com'));
    expect(m.html).not.toMatch(/URGENTE|GRÁTIS|!!!/);
    if (process.env.EMAIL_PREVIEW) (await import('node:fs')).writeFileSync(process.env.EMAIL_PREVIEW, m.html);
  });
});

describe('e-mail de entrega com área de membros', () => {
  it('traz o site, o e-mail e a senha de acesso do aluno', async () => {
    sent.length = 0;
    await sendDeliveryEmail({ orderId: 'o2', orderCode: '8931442', to: 'lia@x.com', name: 'lia alves', items: [{ name: 'Curso X', url: 'https://checkout.loja.com/membros/entrar?o=abc', note: null, image: null, kind: 'main' } as any], accessUrl: 'https://checkout.loja.com/pedido/abc', members: { loginUrl: 'https://checkout.loja.com/membros/login', email: 'lia@x.com', password: 'Kp7m-x3Qa' } });
    const m = sent[0];
    expect(m.html).toContain('Seus dados de acesso');
    expect(m.html).toContain('Kp7m-x3Qa');
    expect(m.text).toContain('Senha: Kp7m-x3Qa');
    expect(m.text).toContain('Site: https://checkout.loja.com/membros/login');
    if (process.env.EMAIL_PREVIEW_DELIVERY) (await import('node:fs')).writeFileSync(process.env.EMAIL_PREVIEW_DELIVERY, m.html);
  });
});

describe('e-mail de retorno estilo pincel', () => {
  const base = {
    to: 'maria@ex.com', name: 'maria souza', boughtName: 'Kit Sólidos Geométricos', signature: 'Rhyan, da Prime Pay',
    product: { name: 'Kit Sólidos Geométricos', image: 'https://img/kit.webp', url: 'https://loja/p/kit', priceCents: 990, bullets: [] },
    club: { name: 'Clube de Atividades', image: null, url: 'https://loja/oferta/clube', firstCents: 644, monthlyCents: 990, percent: 35, items: ['📚 Mais de 2.500 atividades'], modules: 0 },
    recommended: [{ name: 'Guia inglês com Música', image: 'https://img/g.webp', url: 'https://loja/p/guia', priceCents: 997 }],
  };
  it('é o padrão: pinceladas, foto menor, recomendados, Clube e assinatura', () => {
    const { subject, html } = buildReturningEmail(base as any, 'Loja');
    expect(subject).toBe('Maria, seu Kit Sólidos Geométricos foi atualizado');
    expect(subject).not.toMatch(/%|off/i);
    expect(html).toContain('/email/pincel-amarelo.png');
    expect(html).toContain('max-width:240px');
    expect(html).toContain('Separei esses pra você');
    expect(html).toContain('Guia inglês com Música');
    expect(html).toContain('R$&nbsp;6,44'.replace('&nbsp;', '\u00a0'));
    expect(html).toContain('>Rhyan<');
  });
  it('sem recomendados não mostra a seção', () => {
    const { html } = buildReturningEmail({ ...base, recommended: [] } as any, 'Loja');
    expect(html).not.toContain('Separei esses');
  });
  it('agrupa as versões do mesmo produto', () => {
    expect(baseName('Guia PRF- (PRO)')).toBe('guia prf');
    expect(baseName('Kit Sólidos Geométricos (Completo)')).toBe('kit solidos geometricos');
    expect(baseName('Guia inglês com Música')).toBe('guia ingles com musica');
  });
});
