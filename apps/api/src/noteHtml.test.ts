import { expect, it } from 'vitest';

process.env.PUBLIC_URL = 'https://loja.test';
process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-test-key-test-key';
process.env.NODE_ENV = 'test';

const { noteHtml } = await import('./services/email.js');

it('instruções do e-mail: link clicável, sem pontuação no fim e texto escapado', () => {
  const html = noteHtml('Bônus <b>\nVeja: https://site.com/?a=1&b=2.', '#000');
  expect(html).toContain('href="https://site.com/?a=1&amp;b=2"');
  expect(html).toContain('</a>.');
  expect(html).toContain('&lt;b&gt;<br>Veja');
  expect(noteHtml('Sem link', '#000')).toBe('Sem link');
});
