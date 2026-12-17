import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
process.env.PUBLIC_URL = 'https://loja.test';
process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-test-key-test-key';
process.env.NODE_ENV = 'test';

// banco simulado: configurações da loja, um produto e a data das configurações
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { updated_at: '2026-12-01T10:00:00.000Z' } }) }) }) }) }),
}));
vi.mock('./services/settings.js', () => ({
  getSettings: async () => ({ store: { name: 'Loja Teste', supportEmail: 'ajuda@loja.test', supportWhatsapp: '11988887777', document: '12.345.678/0001-90', address: 'Rua A, 1, São Paulo/SP', sameAs: ['https://instagram.com/lojateste'] } }),
}));
vi.mock('./services/store.js', () => ({
  storeHome: async () => ({ products: [{ slug: 'kit-abc', name: 'Kit ABC', price_cents: 1990, category: 'alfabetizacao' }] }),
  storeLastmods: async () => new Map([['kit-abc', '2026-11-20T08:00:00.000Z']]),
}));

const { mountAgentReady } = await import('./routes/agentReady.js');
let url = '';
let server: any;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  mountAgentReady(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server?.close());
const rpc = (body: unknown) => fetch(`${url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('páginas para agentes', () => {
  it('MCP Server Card publicado com nome, versão, endereço e capacidades', async () => {
    const r = await fetch(`${url}/.well-known/mcp/server-card.json`);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.serverInfo).toMatchObject({ name: 'loja', version: '1.0.0' });
    expect(j.transport).toEqual({ type: 'streamable-http', endpoint: 'https://loja.test/mcp' });
    expect(j.capabilities.tools).toBeTruthy();
  });

  it('servidor MCP: initialize, tools/list e tools/call (só leitura)', async () => {
    const init = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } })).json();
    expect(init.result.protocolVersion).toBe('2025-06-18');
    expect((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    const list = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    expect(list.result.tools.map((t: any) => t.name)).toEqual(['buscar_produtos']);
    const call = await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'buscar_produtos', arguments: { busca: 'abc' } } })).json();
    expect(call.result.structuredContent.produtos).toEqual([{ nome: 'Kit ABC', preco: '19.90', nicho: 'alfabetizacao', url: 'https://loja.test/loja/p/kit-abc' }]);
    const bad = await (await rpc({ jsonrpc: '2.0', id: 4, method: 'resources/list' })).json();
    expect(bad.error.code).toBe(-32601);
    expect((await fetch(`${url}/mcp`)).status).toBe(405);
  });

  it('sitemap com <lastmod> em todas as URLs', async () => {
    const xml = await (await fetch(`${url}/sitemap.xml`)).text();
    const urls = xml.match(/<url>/g)!.length;
    expect(xml.match(/<lastmod>\d{4}-\d\d-\d\dT[^<]+<\/lastmod>/g)!.length).toBe(urls);
    expect(xml).toContain('<loc>https://loja.test/loja/p/kit-abc</loc><lastmod>2026-11-20T08:00:00.000Z</lastmod>');
  });

  it('JSON-LD da empresa com telefone, endereço e sameAs; links de sobre, contato e termos', async () => {
    const html = await (await fetch(`${url}/`)).text();
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)![1]);
    const org = ld['@graph'].find((n: any) => n['@type'] === 'Organization');
    expect(org.telephone).toBe('+5511988887777');
    expect(org.address).toMatchObject({ '@type': 'PostalAddress', streetAddress: 'Rua A, 1, São Paulo/SP', addressCountry: 'BR' });
    expect(org.sameAs).toEqual(['https://instagram.com/lojateste']);
    for (const h of ['/sobre', '/contato', '/termos']) expect(html).toContain(`href="${h}"`);
    const r = await fetch(`${url}/about`, { redirect: 'manual' });
    expect([r.status, r.headers.get('location')]).toEqual([301, '/sobre']);
  });

  it('términos y privacidad en español para la landing internacional', async () => {
    for (const [path, h1] of [['/es/terminos', 'Términos de uso'], ['/es/privacidad', 'Política de privacidad']]) {
      const r = await fetch(`${url}${path}`);
      expect(r.status).toBe(200);
      const html = await r.text();
      expect(html).toContain('<html lang="es">');
      expect(html).toContain(`<h1>${h1}</h1>`);
      expect(html).not.toMatch(/Pix|Termos de uso/);
    }
  });
});
