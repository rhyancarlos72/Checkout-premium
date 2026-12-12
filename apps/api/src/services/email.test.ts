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
const { sendRecoveryEmail, sendDeliveryEmail, sendRecoveryForOrder, unsubscribeSig, buildReturningEmail } = await import('./email.js');
const { foreignMoney, mailLangOf } = await import('./emailText.js');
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

describe('e-mails no idioma do comprador (compra internacional)', () => {
  it('idioma: só a compra da Stripe muda; o resto continua em português', () => {
    expect(mailLangOf({ provider: 'efi', fx: { lang: 'es' } })).toBe('pt');
    expect(mailLangOf({ provider: 'stripe', fx: { lang: 'es' } })).toBe('es');
    expect(mailLangOf({ provider: 'stripe', fx: { lang: 'en' } })).toBe('en');
    expect(mailLangOf({ provider: 'stripe', fx: null })).toBe('en');
    expect(foreignMoney(364, 'usd', 'en')).toBe('US$3.64');
    expect(foreignMoney(338, 'eur', 'es')).toMatch(/^3,38\s€$/);
  });

  it('entrega em espanhol, com o valor em euro e sem falar em Pix', async () => {
    sent.length = 0;
    await sendDeliveryEmail({ orderId: 'o3', orderCode: '9359068', to: 'ana@x.es', name: 'ana garcía', items: [{ name: 'Pack Etiquetas', url: 'https://drive.google.com/x', note: null, image: null, kind: 'main' } as any], accessUrl: 'https://checkout.loja.com/pedido/abc', totalCents: 1990, lang: 'es', paidMoney: foreignMoney(338, 'eur', 'es') });
    const m = sent[0];
    expect(m.subject).toBe('Ana, tu acceso a Pack Etiquetas llegó');
    expect(m.html).toContain('lang="es"');
    expect(m.html).toContain('Acceder a mi producto');
    expect(m.html).toContain('Pago aprobado');
    expect(m.text).toMatch(/3,38\s€ con tarjeta/);
    expect(m.html + m.text).not.toMatch(/Pix|R\$|Acessar/);
  });

  it('português continua igual (Pix e R$)', async () => {
    sent.length = 0;
    await sendDeliveryEmail({ orderId: 'o4', orderCode: '1', to: 'lu@x.com', name: 'lu', items: [{ name: 'Kit', url: 'https://drive.google.com/x', note: null, image: null, kind: 'main' } as any], accessUrl: 'https://checkout.loja.com/pedido/z', totalCents: 1990 });
    expect(sent[0].subject).toBe('Lu, seu acesso a Kit chegou');
    expect(sent[0].html).toContain('Seu Pix foi confirmado');
    expect(sent[0].text).toMatch(/R\$\s?19,90 no Pix/);
  });

  it('recuperação em inglês: valor em dólar e link de volta ao checkout no idioma e moeda do comprador', async () => {
    sent.length = 0;
    const order = {
      id: 'o5', public_token: 'tok', total_cents: 1990, provider: 'stripe',
      fx: { currency: 'usd', lang: 'en', subtotal: 364, discount: 0, total: 412, lines: [{ name: 'School Labels Pack', cents: 364 }, { name: 'Cover Bonus', cents: 48 }] },
      customer: { name: 'john smith', email: 'john@x.com' }, checkout: { slug: '9359068', theme: {} },
      items: [{ kind: 'main', name: 'Pack Etiquetas', product: null }, { kind: 'bump', name: 'Bônus Capas', product: null }],
    };
    expect(await sendRecoveryForOrder(order)).toBe(true);
    const m = sent[0];
    expect(m.subject).toBe('John, your order for School Labels Pack is pending');
    expect(m.html).toContain('US$4.12');
    expect(m.html).toContain('<b>School Labels Pack + Cover Bonus</b>');
    expect(m.text).toContain('Complete my purchase: https://checkout.loja.com/c/9359068?lang=en&moeda=usd&utm_source=recovery&utm_medium=email');
    expect(m.html + m.text).not.toMatch(/Pix|R\$|pedido/);
    expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('recuperação do Pix brasileiro não muda', async () => {
    sent.length = 0;
    const order = { id: 'o6', public_token: 'tok6', total_cents: 1990, provider: 'efi', fx: null, customer: { name: 'bia', email: 'bia@x.com' }, checkout: { slug: '1', theme: {} }, items: [{ kind: 'main', name: 'Kit', product: null }] };
    await sendRecoveryForOrder(order, 2);
    expect(sent[0].subject).toBe('Bia, ainda dá tempo de garantir Kit');
    expect(sent[0].text).toContain('Pagar meu Pix: https://checkout.loja.com/pedido/tok6?utm_source=recovery');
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

describe('rastreio do e-mail (abertura e clique)', () => {
  it('troca os links do site por links rastreados, mantém o descadastro e põe o pixel', async () => {
    const { withTracking, readTrackToken, unsubscribeUrl } = await import('./email.js');
    const unsub = unsubscribeUrl('a@b.com');
    const html = `<body><a href="https://checkout.loja.com/c/kit?utm_source=email&amp;utm_medium=retorno">x</a><a href="https://outro.com/x">y</a><a href="${unsub}">sair</a></body>`;
    const out = withTracking(html, 'imp-123');
    expect(out).toContain('/api/public/e/c/');
    expect(out).toContain('href="https://outro.com/x"'); // site de fora: sem rastreio
    expect(out).toContain(`href="${unsub}"`); // descadastro intacto
    expect(out).toMatch(/\/api\/public\/e\/o\/[^"]+\.gif/);
    // o token só vale para a URL original (ninguém troca o destino)
    const m = /e\/c\/([^?]+)\?u=([^"]+)"/.exec(out)!;
    const url = decodeURIComponent(m[2].replace(/&amp;/g, '&'));
    expect(url).toBe('https://checkout.loja.com/c/kit?utm_source=email&utm_medium=retorno');
    expect(readTrackToken('c', m[1], url)).toBe('imp-123');
    expect(readTrackToken('c', m[1], 'https://golpe.com')).toBeNull();
    const o = /e\/o\/([^"]+)"/.exec(out)![1];
    expect(readTrackToken('o', o)).toBe('imp-123');
    expect(readTrackToken('o', 'lixo.gif')).toBeNull();
  });
});

describe('produto parecido (o comprado não está na loja)', () => {
  it('não diz "versão nova" e muda o assunto', async () => {
    const { buildReturningEmail } = await import('./email.js');
    const base = {
      to: 'a@b.com', name: 'Ana', boughtName: 'Guia PND - Professores', signature: 'Rhyan, da Prime Pay',
      product: { name: 'Guia Pensadores-Pedagogia', image: null, url: 'https://checkout.loja.com/loja/p/x', priceCents: 997, bullets: [], similar: true },
      club: { name: 'Clube', image: null, url: 'https://checkout.loja.com/oferta/clube', firstCents: 644, monthlyCents: 990, percent: 35, items: ['a'], modules: 0 },
    };
    for (const style of ['pincel', 'pessoal', 'visual'] as const) {
      const { subject, html } = buildReturningEmail({ ...base, style } as any, 'Loja');
      if (style !== 'visual') expect(subject).toBe('Ana, separei uma novidade pra você');
      expect(subject).not.toMatch(/atualizado|versão nova/);
      expect(html).not.toMatch(/ganhou uma versão nova|foi atualizado/);
      expect(html).toContain('Guia Pensadores-Pedagogia');
    }
  });
});

describe('nome comprado x nome da loja', () => {
  it('ignora acentos, pontuação, palavras genéricas e a versão', async () => {
    const { productKey } = await import('./clubOffer.js');
    expect(productKey('Pack Sublimação de Canecas Premium')).toBe(productKey('Pack Sublimação Canecas (PRO)'));
    expect(productKey('Guia Pensadores- Pegagogia (Premium)')).toBe(productKey('Guia Pensadores-Pedagogia'));
    expect(productKey('Método Inglês com Música (Plano Premium)')).toBe(productKey('Guia inglês com Música'));
    expect(productKey('Guia PND- Professores')).not.toBe(productKey('Guia Pensadores-Pedagogia'));
  });
});

describe('material dentro do Clube', () => {
  it('só diz que está no Clube quando está', async () => {
    const { buildReturningEmail } = await import('./email.js');
    const base: any = {
      to: 'a@b.com', name: 'Ana', boughtName: 'UNO da Matemática',
      product: { name: 'Atividades de Matemática de 1 a 50', image: null, url: 'https://checkout.loja.com/c/x', priceCents: 690, bullets: [], similar: true, inClub: true },
      club: { name: 'Clube de Atividades', image: null, url: 'https://checkout.loja.com/oferta/clube', firstCents: 644, monthlyCents: 990, percent: 35, items: ['a'], modules: 0 },
    };
    for (const style of ['pincel', 'pessoal', 'visual']) {
      expect(buildReturningEmail({ ...base, style }, 'Loja').html).toMatch(/inclusive o <b>Atividades de Matemática de 1 a 50|Atividades de Matemática de 1 a 50 também está lá|O Atividades de Matemática de 1 a 50 e todos/);
      const off = buildReturningEmail({ ...base, style, product: { ...base.product, inClub: false } }, 'Loja').html;
      expect(off).not.toMatch(/também está (dentro|lá)|inclusive o|Matemática de 1 a 50 e todos/);
    }
  });
  it('acha produto parecido pelo assunto', async () => {
    const { closestProduct, productKey } = await import('./clubOffer.js');
    const list = [{ name: 'Atividades de Matemática de 1 a 50' }, { name: 'Guia inglês com Música' }, { name: 'Mapas Mentais- Pedagogia' }];
    expect(closestProduct(productKey('UNO da Matemática'), list)?.name).toBe('Atividades de Matemática de 1 a 50');
    expect(closestProduct(productKey('Guia Italiano Com Música (Premium)'), list)?.name).toBe('Guia inglês com Música');
    expect(closestProduct(productKey('Ebook de Eletricista Residencial'), list)).toBeNull();
  });
});
