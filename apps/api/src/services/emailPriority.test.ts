import { describe, expect, it, vi } from 'vitest';
// servidor de e-mail simulado: recusa a próxima mensagem com o erro de limite da Hostinger quando `limitNext` > 0
const state = { limitNext: 0, sent: [] as any[], pools: [] as any[] };
vi.mock('nodemailer', () => ({
  default: {
    createTransport: (opts: any) => {
      state.pools.push(opts);
      return {
        sendMail: async (m: any) => {
          if (state.limitNext > 0) {
            state.limitNext--;
            throw new Error('Message failed: 451 4.7.1 Ratelimit "hostinger_out_ratelimit" exceeded');
          }
          state.sent.push(m);
        },
      };
    },
  },
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => {
    const q: any = { select: () => q, eq: () => q, gte: () => q, order: () => q, limit: async () => ({ data: [] }), maybeSingle: async () => ({ data: { value: { store: { name: 'Loja Teste', supportEmail: 'suporte@loja.com', document: '' } } } }), insert: async () => ({}), then: (r: any) => r({ count: 0 }) };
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
const { sendDeliveryEmail, sendReturningEmail, marketingCooldown } = await import('./email.js');

describe('prioridade do e-mail de entrega', () => {
  it('entrega que bate no limite tenta de novo na hora e o marketing entra em pausa', async () => {
    state.limitNext = 1;
    const ok = await sendDeliveryEmail({ orderId: 'o1', orderCode: '123', to: 'ana@x.com', name: 'Ana', items: [{ name: 'Curso', url: 'https://checkout.loja.com/a', note: null, image: null, kind: 'main' } as any], accessUrl: 'https://checkout.loja.com/pedido/a' });
    expect(ok).toBe(true);
    expect(state.sent).toHaveLength(1);
    expect(marketingCooldown()).not.toBeNull();
    // com a pausa ativa, o e-mail de marketing nem sai (volta para a fila de quem chamou)
    const mail = { to: 'bia@x.com', name: 'Bia', lastProduct: 'Kit', productName: 'Clube', url: 'https://checkout.loja.com/oferta/clube' } as any;
    expect(await sendReturningEmail(mail, 'imp-1').catch(() => false)).toBe(false);
    expect(state.sent).toHaveLength(1);
  });

  it('entrega e marketing usam conexões separadas (a entrega não espera na fila do marketing)', () => {
    // a 1ª conexão criada foi a da entrega; o marketing nem chegou a abrir conexão (estava em pausa)
    expect(state.pools[0].maxConnections).toBe(2);
  });
});
