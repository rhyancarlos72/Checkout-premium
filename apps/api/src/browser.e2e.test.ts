/**
 * Checkup de ponta a ponta NO NAVEGADOR (Chromium real): o cliente abre o checkout, erra e corrige
 * os dados, marca o order bump, aplica cupom, gera o Pix, paga (Woovi simulada) e vê o acesso.
 * Banco em memória + Woovi/PayTracking falsos. Rode com: BROWSER_E2E=1 npx vitest run src/browser.e2e.test.ts
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createFakeClient, db } from './test/fakeSupabase.js';

vi.mock('@supabase/supabase-js', () => ({ createClient: () => createFakeClient() }));
const RUN = !!process.env.BROWSER_E2E;

const charges = new Map<string, { status: string; value: number }>();
const pt: string[] = [];
const efiCharges = new Map<string, { status: string; body: any; total: number }>();
let efiSeq = 7000;
// Stripe simulada (checkout transparente): cobranças diretas
const intents = new Map<string, { form: URLSearchParams; status: string; amount_received: number }>();
let piSeq = 0;
const fake = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    const json = (s: number, v: unknown) => res.writeHead(s, { 'Content-Type': 'application/json' }).end(JSON.stringify(v));
    if (req.url!.startsWith('/stripe/v1/')) {
      const path = req.url!.slice('/stripe/v1'.length).split('?')[0];
      if (req.method === 'POST' && path === '/payment_intents') {
        const id = `pi_b_${++piSeq}`;
        intents.set(id, { form: new URLSearchParams(b), status: 'requires_payment_method', amount_received: 0 });
        return json(200, { id, client_secret: `${id}_secret_x`, status: 'requires_payment_method' });
      }
      const p = intents.get(path.split('/').pop()!);
      if (req.method === 'GET' && p) {
        const meta = Object.fromEntries([...p.form.entries()].filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v]));
        return json(200, { status: p.status, amount_received: p.amount_received, currency: p.form.get('currency'), metadata: meta, latest_charge: {} });
      }
      return json(404, { error: { message: 'not found' } });
    }
    const body = b ? JSON.parse(b) : null;
    if (req.url === '/cob/v1/authorize') return json(200, { access_token: 'efi-tok', expires_in: 600 });
    if (req.url === '/cob/v1/charge/card' && req.method === 'POST') {
      const id = String(++efiSeq);
      const status = String(body.payment_token).includes('challenge') ? 'waiting' : 'approved';
      efiCharges.set(id, { status, body, total: body.items[0].value });
      return json(200, { charge_id: Number(id), status, total: body.items[0].value, installments: body.installments, ...(status === 'waiting' ? { tds_challenge: { form_data: { action_url: 'https://acs.banco.test/3ds', creq: 'CREQ', threeDSSessionData: 'SESS' } } } : {}) });
    }
    const eg = req.url!.match(/^\/cob\/v1\/charge\/(\d+)$/);
    if (eg) {
      const c = efiCharges.get(eg[1]);
      return c ? json(200, { data: { charge_id: Number(eg[1]), status: c.status, total: c.total } }) : json(404, {});
    }
    const sf = req.url!.match(/^\/woovi\/api\/v1\/charge\/([^/]+)\/card\/smartform$/);
    if (req.method === 'POST' && sf) return json(200, { checkoutUrl: `https://woovi.test/card/${sf[1]}` });
    if (req.method === 'POST' && req.url === '/woovi/api/v1/charge' && body.type === 'CREDIT_CARD') {
      charges.set(body.correlationID, { status: 'ACTIVE', value: body.value, body } as any);
      return json(200, { charge: { correlationID: body.correlationID, expiresDate: new Date(Date.now() + body.expiresIn * 1000).toISOString() } });
    }
    if (req.method === 'POST' && req.url === '/woovi/api/v1/charge') {
      charges.set(body.correlationID, { status: 'ACTIVE', value: body.value });
      return json(200, { charge: { correlationID: body.correlationID, brCode: `00020101021226PIX${body.correlationID.slice(0, 8)}5204000053039865802BR6304ABCD`, expiresDate: new Date(Date.now() + body.expiresIn * 1000).toISOString() } });
    }
    if (req.method === 'GET' && req.url!.startsWith('/woovi/api/v1/charge/')) {
      const c = charges.get(decodeURIComponent(req.url!.split('/').pop()!));
      return c ? json(200, { charge: { status: c.status, value: c.value } }) : json(404, {});
    }
    if (req.url === '/paytracking') {
      pt.push(body?.event);
      return json(200, { ok: true });
    }
    json(404, {});
  });
});

let base = '';
let ext = '';
let server: http.Server;
let browser: any;
const report: string[] = [];
const ok = (msg: string) => report.push(`✅ ${msg}`);

beforeAll(async () => {
  if (!RUN) return;
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  ext = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  Object.assign(process.env, { NODE_ENV: 'test', PUBLIC_URL: 'http://127.0.0.1', SUPABASE_URL: 'https://fake.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test-key-test-key-test-key', SUPABASE_ANON_KEY: 'anon-key-anon-key-anon-key', WOOVI_API_URL: `${ext}/woovi`, STRIPE_API_URL: `${ext}/stripe/v1`, JOBS_ENABLED: 'false' });
  const now = new Date().toISOString();
  db.settings = [
    { key: 'gateways', value: { woovi: { appId: 'APP' }, pixExpiresMinutes: 120 } },
    { key: 'general', value: { store: { name: 'Loja Teste', supportEmail: 'suporte@loja.com', document: '12.345.678/0001-90', pixReceiver: 'Prime Tecnologia' } } },
    { key: 'webhooks', value: { items: [{ id: 'w1', name: 'PayTracking', preset: 'paytracking', url: `${ext}/paytracking`, token: 't', secret: 's', events: ['sale.pending', 'sale.approved'], active: true, created_at: now }] } },
  ];
  db.products = [
    { id: '00000000-0000-4000-8000-000000000001', number: 1001, name: 'Pack Etiquetas Escolares', description: 'Mais de 200 artes editáveis.', price_cents: 1999, active: true, delivery_type: 'link', delivery_url: 'https://drive.google.com/acesso-principal', created_at: now },
    { id: '00000000-0000-4000-8000-000000000002', number: 1002, name: 'Bônus Capas', price_cents: 990, active: true, delivery_type: 'link', delivery_url: 'https://drive.google.com/acesso-bonus', created_at: now },
    { id: '00000000-0000-4000-8000-000000000003', number: 1003, name: 'Kit Convites', price_cents: 2990, active: true, delivery_type: 'link', delivery_url: 'https://drive.google.com/acesso-upsell', created_at: now },
  ];
  db.checkouts = [{ id: '00000000-0000-4000-8000-0000000000c1', product_id: '00000000-0000-4000-8000-000000000001', slug: '8931442', name: 'Checkout', price_cents: 1999, active: true, provider: 'woovi', pix_expires_minutes: 120, theme: { compareAtCents: 4990 }, fields: { phone: true, document: false }, tracking: {}, created_at: now }];
  db.order_bumps = [{ id: '00000000-0000-4000-8000-0000000000b1', product_id: '00000000-0000-4000-8000-000000000002', title: 'Bônus Capas', description: 'Capas prontas.', price_cents: 990, compare_at_cents: 1990, active: true, created_at: now }];
  db.checkout_bumps = [{ checkout_id: '00000000-0000-4000-8000-0000000000c1', bump_id: '00000000-0000-4000-8000-0000000000b1', sort: 0 }];
  db.coupons = [{ id: '00000000-0000-4000-8000-0000000000aa', code: 'DEZ', type: 'percent', value: 10, used_count: 0, min_cents: 0, active: true, created_at: now }];
  db.upsells = [{ id: '00000000-0000-4000-8000-0000000000dd', product_id: '00000000-0000-4000-8000-000000000001', offer_product_id: '00000000-0000-4000-8000-000000000003', title: null, price_cents: 790, compare_at_cents: 2990, active: true, created_at: now }];
  const { createApp } = await import('./app.js');
  const { refreshGateways } = await import('./services/gateways.js');
  await refreshGateways(true);
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { chromium } = createRequire(import.meta.url)('playwright');
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  server?.close();
  fake.close();
  if (report.length) console.log(`\n===== CHECKUP DO CHECKOUT =====\n${report.join('\n')}\n`);
});

/** Vídeo de teste (1080p, 6 s, com som) gerado na hora pelo ffmpeg; sem ffmpeg, os passos de vídeo são pulados. */
let testVideo: string | null | undefined;
function makeTestVideo() {
  if (testVideo !== undefined) return testVideo;
  try {
    const file = path.join(os.tmpdir(), `vsl-test-${process.pid}.mp4`);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '6', '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '8M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-shortest', file]);
    testVideo = file;
  } catch {
    testVideo = null;
  }
  return testVideo;
}

const pay = async (orderId: string) => {
  charges.get(orderId)!.status = 'COMPLETED';
  await fetch(`${base}/api/webhooks/woovi`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: orderId } }) });
};

describe.skipIf(!RUN)('checkup do checkout no navegador', () => {
  for (const [label, viewport] of [['computador', { width: 1366, height: 900 }], ['celular', { width: 390, height: 844 }]] as const) {
    it(`compra completa no ${label}`, async () => {
      const ctx = await browser.newContext({ viewport, locale: 'pt-BR' });
      const p = await ctx.newPage();
      const errors: string[] = [];
      p.on('pageerror', (e: Error) => errors.push(e.message + ' @ ' + (e.stack ?? '').split('\n').slice(0, 4).join(' / ')));
      p.on('console', (m: any) => m.type() === 'error' && !/favicon|fbevents|ERR_/.test(m.text()) && errors.push(m.text()));
      const email = `cliente.${label}@teste.com`;

      // 1) abre o checkout (HTML já traz os dados do produto)
      const t0 = Date.now();
      await p.goto(`${base}/checkout?produto_id=8931442`, { waitUntil: 'load' });
      await p.getByText('Pack Etiquetas Escolares').first().waitFor();
      ok(`[${label}] checkout abriu em ${Date.now() - t0} ms com produto, preço e order bump`);
      expect(await p.getByText('R$ 19,99').count()).toBeGreaterThan(0);
      expect(await p.getByText('Aproveite e leve junto com desconto').count()).toBe(1);
      expect(await p.title()).toContain('Pack Etiquetas Escolares');

      // 2) validação: envia vazio e com dados inválidos
      const submit = p.locator('form#ck-form button[type=submit]').first();
      await submit.click();
      await p.getByText('Informe seu nome completo').first().waitFor();
      await p.fill('input[autocomplete=name]', 'Maria');
      await p.fill('input[type=email]', 'maria@');
      await p.fill('input[inputmode=tel]', '1199');
      await submit.click();
      await p.getByText('Informe nome e sobrenome').waitFor();
      await p.getByText('Digite um e-mail válido').waitFor();
      await p.getByText('Informe o celular com DDD').waitFor();
      ok(`[${label}] campos vazios/inválidos são barrados com mensagem clara`);

      // 3) preenche certo (telefone com +55) e confere a máscara
      await p.fill('input[autocomplete=name]', 'Maria Souza');
      await p.fill('input[type=email]', email);
      await p.fill('input[inputmode=tel]', '');
      await p.locator('input[inputmode=tel]').pressSequentially('+55 11 98888-7777');
      expect(await p.inputValue('input[inputmode=tel]')).toBe('(11) 98888-7777');
      ok(`[${label}] telefone digitado com +55 vira (11) 98888-7777`);

      // 4) order bump + cupom
      await p.getByRole('button', { name: /Sim! Quero levar junto/ }).first().click();
      await p.getByText('Adicionado! Você garantiu esta oferta').waitFor();
      await p.locator('button:visible', { hasText: 'Adicionar cupom de desconto' }).first().click();
      await p.locator('input[placeholder="CÓDIGO"]:visible').first().fill('dez');
      await p.locator('button:visible', { hasText: 'Aplicar' }).first().click();
      await p.locator('text=R$ 26,90 >> visible=true').first().waitFor(); // (19,99 + 9,90) − 10%
      ok(`[${label}] order bump marcado e cupom DEZ aplicado: total R$ 26,90`);

      // 5) gera o Pix
      await submit.click();
      await p.waitForURL(/\/pedido\/[a-f0-9]{48}/, { timeout: 15_000 });
      const token = p.url().split('/pedido/')[1];
      const order = db.orders.find((o) => o.public_token === token)!;
      await p.getByText('Aguardando pagamento').waitFor();
      // a página do Pix abre no topo (o botão foi clicado lá embaixo no checkout)
      expect(await p.evaluate(() => window.scrollY)).toBe(0);
      const qrTop = await p.locator('img[alt="QR Code Pix"]').evaluate((el) => el.getBoundingClientRect().top);
      ok(`[${label}] página do Pix abre no topo (QR Code a ${Math.round(qrTop)} px do topo da tela)`);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/pix-topo-${label}.png` });
      expect(await p.getByText('R$ 26,90').count()).toBeGreaterThan(0);
      expect(await p.locator('img[alt="QR Code Pix"]').count()).toBe(1);
      expect(await p.getByText(order.pix_code).count()).toBe(1);
      await p.getByText('Prime Tecnologia').first().waitFor();
      const clock = await p.locator('text=/\\d{2}:\\d{2}/').first().textContent();
      expect(Number(clock!.split(':')[0])).toBeLessThanOrEqual(15);
      expect((new Date(order.expires_at).getTime() - Date.now()) / 60000).toBeGreaterThan(118);
      expect(charges.get(order.id)?.value).toBe(2690);
      expect(db.order_items.filter((i) => i.order_id === order.id)).toHaveLength(2);
      ok(`[${label}] Pix gerado: QR Code + copia e cola, R$ 26,90 na Woovi, cronômetro ${clock} (Pix válido por 2 h), "Pagamento para Prime Tecnologia"`);

      // 6) copiar código
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
      await p.getByRole('button', { name: /Copiar código Pix/ }).click();
      await p.getByText('Código copiado!').waitFor();
      ok(`[${label}] botão "Copiar código Pix" funciona`);

      // 7) mesma compra de novo → mesmo Pix (sem duplicar)
      const again = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Maria Souza', email, phone: '11988887777' }, bump_ids: ['00000000-0000-4000-8000-0000000000b1'], coupon_code: 'DEZ', tracking: {} }) }).then((r) => r.json());
      expect(again.token).toBe(token);
      ok(`[${label}] gerar de novo a mesma compra devolve o MESMO Pix`);

      // 8) paga → a página muda sozinha para aprovado + upsell
      await pay(order.id);
      await p.getByText('Espere! Seu pedido pode ficar ainda melhor').waitFor({ timeout: 15_000 });
      ok(`[${label}] pagamento confirmado: a página mudou sozinha e mostrou o upsell`);
      await p.getByRole('button', { name: /Não, obrigado/ }).click();
      await p.getByText('Pagamento aprovado!').waitFor();
      expect(await p.locator('a[href="https://drive.google.com/acesso-principal"]').count()).toBe(1);
      expect(await p.locator('a[href="https://drive.google.com/acesso-bonus"]').count()).toBe(1);
      ok(`[${label}] recusar o upsell mostra a página de acesso com os links do produto e do order bump`);
      expect(db.orders.find((o) => o.id === order.id)!.status).toBe('paid');
      expect(pt).toContain('sale.approved');
      ok(`[${label}] pedido marcado como pago e venda enviada à PayTracking`);

      // 9) sem estouro de layout e sem erros
      const overflow = await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      expect(overflow).toBe(false);
      expect(errors).toEqual([]);
      ok(`[${label}] sem rolagem lateral e sem erros no console`);
      await ctx.close();
    }, 90_000);
  }
});

// pôster SVG (capa 2:3) servido no lugar das imagens externas
const poster = (n: number, label: string, color = '#0b2a8a') =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}"/><stop offset=".55" stop-color="#050816"/><stop offset="1" stop-color="#000"/></linearGradient></defs><rect width="600" height="900" fill="url(#g)"/><text x="300" y="250" fill="#fff" font-family="sans-serif" font-size="34" letter-spacing="10" text-anchor="middle">TEMA</text><text x="300" y="520" fill="#fff" font-family="sans-serif" font-size="260" text-anchor="middle">${n}</text><text x="300" y="690" fill="#fff" font-family="sans-serif" font-size="34" letter-spacing="8" text-anchor="middle">${label}</text></svg>`;

describe.skipIf(!RUN)('área de membros no navegador', () => {
  const P1 = '00000000-0000-4000-8000-000000000001';
  const P2 = '00000000-0000-4000-8000-000000000002';
  const P3 = '00000000-0000-4000-8000-000000000003';
  let orderToken = '';

  beforeAll(async () => {
    const now = new Date().toISOString();
    for (const p of db.products) p.members_enabled = true;
    db.checkouts.push({ id: '00000000-0000-4000-8000-0000000000c3', product_id: P3, slug: '7777777', name: 'Kit', price_cents: 2990, active: true, provider: 'woovi', pix_expires_minutes: 120, theme: {}, fields: { phone: true }, tracking: {}, created_at: now });
    const sec = (id: string, product_id: string, title: string, sort: number) => ({ id, product_id, title, sort, created_at: now });
    db.member_sections = [sec('00000000-0000-4000-8000-00000000e001', P1, 'Sessão 1', 0), sec('00000000-0000-4000-8000-00000000e002', P1, 'Sessão 2', 1), sec('00000000-0000-4000-8000-00000000e003', P2, 'Bônus', 0), sec('00000000-0000-4000-8000-00000000e004', P3, 'Convites', 0)];
    const labels = ['COMECE AQUI', 'FACEBOOK ADS', 'NICHOS EM ALTA', 'OFERTA LOWTICKET', 'CRIATIVOS', 'ESCALA', 'BÔNUS'];
    const subs = ['Preparando a base', 'Facebook ads', 'Nichos que vendem + hacks', 'lowticket rápido + escala', 'Criação de criativos', 'Escala com segurança', 'Bônus exclusivos'];
    db.member_modules = [
      ...labels.map((l, i) => ({ id: `00000000-0000-4000-8000-00000000f0${String(i + 10)}`, product_id: P1, section_id: '00000000-0000-4000-8000-00000000e001', title: l, subtitle: subs[i], cover_url: `https://img.test/p${i + 1}.svg`, sort: i, created_at: now })),
      ...[0, 1, 2].map((i) => ({ id: `00000000-0000-4000-8000-00000000f0${String(i + 20)}`, product_id: P1, section_id: '00000000-0000-4000-8000-00000000e002', title: `Avançado ${i + 1}`, subtitle: `Aula avançada ${i + 1}`, cover_url: i === 2 ? null : `https://img.test/q${i + 1}.svg`, sort: i, created_at: now })),
      { id: '00000000-0000-4000-8000-00000000f030', product_id: P2, section_id: '00000000-0000-4000-8000-00000000e003', title: 'Capas prontas', subtitle: 'Bônus do order bump', cover_url: 'https://img.test/b1.svg', sort: 0, created_at: now },
      { id: '00000000-0000-4000-8000-00000000f040', product_id: P3, section_id: '00000000-0000-4000-8000-00000000e004', title: 'Convites', subtitle: null, cover_url: 'https://img.test/x1.svg', sort: 0, created_at: now },
    ];
    db.member_lessons = [
      { id: '00000000-0000-4000-8000-00000000a001', product_id: P1, module_id: '00000000-0000-4000-8000-00000000f010', title: 'Boas-vindas e como usar a área', description: 'Assista até o fim: aqui você entende o passo a passo do curso.', video_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', duration: '6 min', attachments: [{ name: 'Checklist em PDF', url: 'https://x.test/a.pdf' }], sort: 0, created_at: now },
      { id: '00000000-0000-4000-8000-00000000a002', product_id: P1, module_id: '00000000-0000-4000-8000-00000000f010', title: 'Configurando sua conta', description: null, video_url: 'https://vimeo.com/123456789', duration: '12 min', attachments: [], sort: 1, created_at: now },
      { id: '00000000-0000-4000-8000-00000000a003', product_id: P1, module_id: '00000000-0000-4000-8000-00000000f010', title: 'Primeira campanha', description: null, video_url: null, duration: '9 min', attachments: [], sort: 2, created_at: now },
    ];
    // vitrine: o Kit Convites aparece para quem tem a área do Pack Etiquetas (escolhido no painel)
    db.settings.push({ key: 'members', value: { offersTitle: 'Cursos adicionais', offersSubtitle: 'Libere mais conteúdos', offers: [{ product_id: P3, title: null, description: null, cover_url: null, badge: null, areas: [P1] }] } });
    // compra com order bump já paga
    const r = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.1.1.1' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Rhyan Carlos', email: 'aluno@x.com', phone: '11977776655' }, bump_ids: ['00000000-0000-4000-8000-0000000000b1'], tracking: {} }) }).then((x) => x.json());
    orderToken = r.token;
    await pay(db.orders.find((o) => o.public_token === orderToken)!.id);
    await new Promise((res) => setTimeout(res, 200));
  });

  for (const [label, viewport] of [['computador', { width: 1440, height: 900 }], ['celular', { width: 390, height: 844 }]] as const) {
    it(`aluno entra pelo link da compra e assiste às aulas (${label})`, async () => {
      db.member_progress = []; // cada tela começa do zero
      const ctx = await browser.newContext({ viewport, locale: 'pt-BR' });
      const p = await ctx.newPage();
      const errors: string[] = [];
      p.on('pageerror', (e: Error) => errors.push(e.message + ' @ ' + (e.stack ?? '').split('\n').slice(0, 4).join(' / ')));
      p.on('console', (m: any) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
      const covers: Record<string, string> = { p1: poster(1, 'COMECE AQUI'), p2: poster(2, 'FACEBOOK ADS'), p3: poster(3, 'NICHOS'), p4: poster(4, 'LOWTICKET'), p5: poster(5, 'CRIATIVOS'), p6: poster(6, 'ESCALA'), p7: poster(7, 'BÔNUS'), q1: poster(1, 'AVANÇADO', '#14532d'), q2: poster(2, 'AVANÇADO', '#14532d'), b1: poster(1, 'CAPAS', '#7c2d12'), x1: poster(1, 'CONVITES', '#4c1d95') };
      await p.route('https://img.test/**', (route: any) => route.fulfill({ contentType: 'image/svg+xml', body: covers[route.request().url().split('/').pop()!.replace('.svg', '')] ?? poster(0, '?') }));
      await p.route(/youtube-nocookie|vimeo/, (route: any) => route.fulfill({ contentType: 'text/html', body: '<body style="margin:0;background:#111;color:#fff;display:flex;align-items:center;justify-content:center;font:20px sans-serif">▶ player do vídeo</body>' }));

      // página de acesso: botão da área de membros
      await p.goto(`${base}/pedido/${orderToken}`);
      await p.getByText(/Espere! Seu pedido|Pagamento aprovado!/).first().waitFor({ timeout: 15_000 });
      const no = p.getByRole('button', { name: /Não, obrigado/ });
      if (await no.count()) await no.click();
      const enter = p.getByRole('link', { name: /Entrar na área de membros/ }).first();
      await enter.waitFor();
      ok(`[${label}] página de acesso mostra "Entrar na área de membros"`);

      await p.goto(`${base}/membros/entrar?o=${orderToken}`);
      await p.getByText('Seu curso').waitFor({ timeout: 15_000 });
      expect(await p.getByText('Pack Etiquetas Escolares').count()).toBeGreaterThan(0);
      expect(await p.getByText('Bônus Capas').count()).toBeGreaterThan(0); // order bump vira curso
      await p.getByText('Cursos adicionais').waitFor();
      expect(await p.locator('a[href="/checkout?produto_id=7777777"]').count()).toBe(1);
      ok(`[${label}] área de membros: curso principal + curso do order bump liberados, Kit Convites bloqueado em "Cursos adicionais"`);
      await p.waitForTimeout(400);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/membros-${label}.png` });
      await p.getByText('Cursos adicionais').scrollIntoViewIfNeeded();
      await p.waitForTimeout(300);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/membros-extras-${label}.png` });
      expect(await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)).toBe(false);

      // abre o módulo 1, assiste e conclui
      await p.evaluate(() => window.scrollTo(0, 0));
      await p.getByRole('link', { name: /Assistir|Continuar/ }).first().click();
      await p.getByRole('heading', { name: 'Boas-vindas e como usar a área' }).waitFor();
      expect(await p.locator('iframe[src*="youtube-nocookie.com/embed/dQw4w9WgXcQ"]').count()).toBe(1);
      await p.getByRole('link', { name: 'Checklist em PDF' }).waitFor();
      await p.waitForTimeout(300);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/membros-aula-${label}.png` });
      await p.getByRole('button', { name: /Próxima/ }).click();
      await p.getByRole('heading', { name: 'Configurando sua conta' }).waitFor();
      expect(await p.locator('iframe[src^="https://player.vimeo.com/video/123456789"]').count()).toBe(1);
      ok(`[${label}] aula com YouTube e Vimeo incorporados, materiais e "Próxima" (marca a anterior como concluída)`);
      await p.getByRole('link', { name: 'Voltar ao início' }).click();
      await p.getByText('33% concluído').first().waitFor();
      ok(`[${label}] progresso do curso atualizado (33% concluído, botão vira "Continuar")`);
      await p.getByText('Continue assistindo').waitFor();
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/membros-continuar-${label}.png` });
      // sai e entra de novo com e-mail + senha (a senha gerada na compra)
      const { ensureMemberAccess } = await import('./services/members.js');
      const acc = (await ensureMemberAccess(db.orders.find((o) => o.public_token === orderToken)!.id))!;
      expect(acc.password).toMatch(/^[A-Za-z2-9]{4}-[A-Za-z2-9]{4}$/);
      await p.getByRole('button', { name: /Sair/ }).click();
      await p.getByLabel('E-mail').fill('aluno@x.com');
      await p.getByLabel('Senha', { exact: true }).fill('senha-errada');
      await p.getByRole('button', { name: /^Entrar$/ }).click();
      await p.getByText('E-mail ou senha incorretos').waitFor();
      await p.getByLabel('Senha', { exact: true }).fill(acc.password!);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/membros-login-${label}.png` });
      await p.getByRole('button', { name: /^Entrar$/ }).click();
      await p.getByText('Seu curso').waitFor();
      ok(`[${label}] login do aluno com e-mail + senha gerada na compra (senha errada é recusada)`);
      expect(errors).toEqual([]);
      await ctx.close();
    }, 90_000);
  }

  for (const [label, viewport] of [['computador', { width: 1440, height: 900 }], ['celular', { width: 390, height: 844 }]] as const) {
    it(`abas estilo Netflix: "Tudo" primeiro e cada aba mostra só as suas fileiras (${label})`, async () => {
      const p1 = db.products.find((x) => x.id === P1)!;
      p1.members_tabs = [{ id: 'alfa01', title: 'Atividades de alfabetização' }, { id: 'mate01', title: 'Matemática' }];
      db.member_sections.find((x) => x.title === 'Sessão 1')!.tab_id = 'alfa01';
      db.member_sections.find((x) => x.title === 'Sessão 2')!.tab_id = 'mate01';
      const ctx = await browser.newContext({ viewport, locale: 'pt-BR' });
      const p = await ctx.newPage();
      const errors: string[] = [];
      p.on('pageerror', (e: Error) => errors.push(e.message));
      await p.route('https://img.test/**', (route: any) => route.fulfill({ contentType: 'image/svg+xml', body: poster(1, 'CAPA') }));
      try {
        await p.goto(`${base}/membros/entrar?o=${orderToken}`);
        const bar = p.getByRole('navigation', { name: 'Abas' });
        await bar.waitFor({ timeout: 15_000 });
        expect(await bar.getByRole('button', { name: 'Tudo' }).getAttribute('aria-pressed')).toBe('true'); // abre em "Tudo"
        await p.getByRole('heading', { name: 'Sessão 2' }).waitFor();
        await p.getByRole('heading', { name: 'Sessão 1' }).waitFor();
        await bar.getByRole('button', { name: 'Atividades de alfabetização' }).click();
        await p.waitForURL(/aba=atividades-de-alfabetizacao/);
        await p.getByRole('heading', { name: 'Sessão 1' }).waitFor();
        await p.getByRole('heading', { name: 'Sessão 2' }).waitFor({ state: 'detached' }); // espera a tela filtrar
        expect(await p.getByRole('heading', { name: 'Sessão 2' }).count()).toBe(0);
        expect(await p.getByRole('heading', { name: 'Bônus' }).count()).toBe(0); // fileira sem aba fica só em "Tudo"
        ok(`[${label}] aba "Atividades de alfabetização" mostra só a fileira dela`);
        await p.getByRole('navigation', { name: 'Abas' }).scrollIntoViewIfNeeded();
        await p.waitForTimeout(300);
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/membros-abas-${label}.png` });
        // link direto da aba funciona
        await p.goto(`${base}/membros?aba=matematica`);
        await p.getByRole('heading', { name: 'Sessão 2' }).waitFor();
        await p.getByRole('heading', { name: 'Sessão 1' }).waitFor({ state: 'detached' });
        expect(await p.getByRole('heading', { name: 'Sessão 1' }).count()).toBe(0);
        expect(await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)).toBe(false);
        expect(errors).toEqual([]);
      } finally {
        delete p1.members_tabs;
        for (const x of db.member_sections) delete x.tab_id;
        await ctx.close();
      }
    }, 60_000);
  }
});

describe.skipIf(!RUN)('painel: aba Área de membros', () => {
  it('lista os produtos e abre o editor do curso com seções, módulos e aulas', async () => {
    const { supabase } = await import('./lib/core.js');
    const uid = '00000000-0000-4000-8000-0000000000ad';
    db.admins = [{ user_id: uid, role: 'owner', email: 'dono@loja.com' }];
    (supabase as any).auth.getUser = async (t: string) => (t.startsWith('eyJ') ? { data: { user: { id: uid, email: 'dono@loja.com', factors: [] } }, error: null } : { data: { user: null }, error: { message: 'x' } });
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: uid, email: 'dono@loja.com', aal: 'aal1', exp, role: 'authenticated' })}.sig`;
    const session = { access_token: jwt, refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: exp, user: { id: uid, email: 'dono@loja.com', aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, factors: [] } };
    for (const [label, viewport] of [['computador', { width: 1440, height: 1000 }], ['celular', { width: 390, height: 844 }]] as const) {
      const ctx = await browser.newContext({ viewport, locale: 'pt-BR' });
      await ctx.addInitScript((s: string) => localStorage.setItem('sb-fake-auth-token', s), JSON.stringify(session));
      const p = await ctx.newPage();
      await p.route('https://fake.supabase.co/**', (r: any) => r.fulfill({ json: {} }));
      await p.route('https://img.test/**', (route: any) => route.fulfill({ contentType: 'image/svg+xml', body: poster(1, 'MÓDULO') }));
      const errors: string[] = [];
      p.on('pageerror', (e: Error) => errors.push(e.message));
      await p.goto(`${base}/admin/area-de-membros`);
      await p.getByRole('heading', { name: 'Área de membros' }).waitFor({ timeout: 15_000 });
      await p.getByText('Pack Etiquetas Escolares').first().waitFor();
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-membros-${label}.png` });
      await p.locator('.grid > *').filter({ hasText: 'Pack Etiquetas Escolares' }).getByRole('button', { name: /Montar curso/ }).click();
      await p.getByText('Banner de destaque').waitFor();
      await p.getByText('Sessão 1').first().waitFor();
      await p.waitForTimeout(300);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-curso-${label}.png`, fullPage: label === 'computador' });
      // cria uma seção e abre um módulo
      await p.getByLabel('Nome da nova seção').fill('Sessão Extra');
      await p.getByRole('button', { name: /Nova seção/ }).click();
      await p.getByText('Sessão Extra').first().waitFor();
      await p.getByText('COMECE AQUI').first().click();
      await p.getByText(/Aulas \(3\)/).waitFor();
      await p.waitForTimeout(300);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-modulo-${label}.png` });
      ok(`[${label}] painel: aba Área de membros lista produtos, abre o curso, cria seção e mostra as aulas do módulo`);
      if (label === 'computador') {
        // marketplace ligado: Plataforma (Super Admin) e Financeiro
        const OWNER = '0a000000-0000-4000-8000-000000000001';
        db.organizations = [
          { id: OWNER, name: 'Prime Tecnologia', status: 'active', is_platform_owner: true, split_enabled: true, recipient: {}, created_at: new Date().toISOString() },
          { id: '0b000000-0000-4000-8000-000000000002', name: 'Loja da Ana', document: '12.345.678/0001-90', status: 'active', is_platform_owner: false, split_enabled: false, recipient: {}, created_at: new Date().toISOString() },
        ];
        for (const t of ['products', 'checkouts', 'order_bumps', 'checkout_bumps', 'coupons', 'orders', 'events', 'upsells', 'member_sections', 'member_modules', 'member_lessons']) for (const r of db[t] ?? []) r.org_id ??= OWNER;
        db.org_members = [{ org_id: '0b000000-0000-4000-8000-000000000002', user_id: 'x', role: 'owner', email: 'ana@loja.com' }];
        db.fee_policies = [{ id: 'fp1', org_id: null, fixed_cents: 99, percent_bps: 0, bump_cents: 40, gateway_fee_payer: 'producer', refund_policy: 'keep_fee', created_at: new Date().toISOString() }];
        db.ledger_entries = db.orders.filter((o) => o.status === 'paid').map((o) => ({ id: `l-${o.id}`, org_id: OWNER, order_id: o.id, type: 'sale', amount_cents: o.total_cents, data: { provider: 'woovi' }, created_at: new Date().toISOString() }));
        const t = await import('./lib/tenant.js');
        t.clearOwnerCache();
        (await import('./middleware/auth.js')).clearAuthCache();
        await p.goto(`${base}/admin/plataforma`);
        await p.getByText('Loja da Ana').waitFor({ timeout: 15_000 });
        await p.waitForTimeout(300);
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-plataforma.png` });
        await p.getByRole('button', { name: 'Taxas' }).click();
        await p.getByText('Nova tabela de taxas').waitFor();
        await p.waitForTimeout(300);
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-taxas.png` });
        await p.goto(`${base}/admin/financeiro`);
        await p.getByText('Conta proprietária · isenta de taxas da plataforma').waitFor({ timeout: 15_000 });
        await p.waitForTimeout(300);
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-financeiro.png` });
        ok('[computador] Plataforma (produtores, taxas) e Financeiro com isenção da conta proprietária');
        delete db.organizations;
        t.clearOwnerCache();
        (await import('./middleware/auth.js')).clearAuthCache();

        // vitrine de produtos adicionais: escolhe o Kit Convites, muda o título, marca a área e salva
        db.settings = db.settings.filter((x) => x.key !== 'members');
        await p.goto(`${base}/admin/area-de-membros`);
        await p.getByRole('button', { name: 'Produtos adicionais' }).click();
        await p.getByText('Vitrine de produtos adicionais').waitFor();
        const opt = await p.getByLabel('Produto para oferecer').locator('option', { hasText: 'Kit Convites' }).getAttribute('value');
        await p.getByLabel('Produto para oferecer').selectOption(opt!);
        await p.getByRole('button', { name: /Adicionar à vitrine/ }).click();
        await p.getByPlaceholder('Kit Convites').fill('Kit Convites VIP');
        await p.getByPlaceholder('Exclusivo').fill('Novo');
        await p.getByText('Marque pelo menos uma área').waitFor();
        await p.getByText('Mostrar em (áreas de membros)').locator('..').locator('input[type=checkbox]').first().check();
        await p.waitForTimeout(300);
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-vitrine.png` });
        await p.getByRole('button', { name: 'Salvar vitrine' }).click();
        await p.getByText('Vitrine salva').waitFor();
        const cfg = db.settings.find((x) => x.key === 'members')!.value;
        expect(cfg.offers).toHaveLength(1);
        expect(cfg.offers[0]).toMatchObject({ title: 'Kit Convites VIP', badge: 'Novo' });
        expect(cfg.offers[0].areas).toHaveLength(1);
        ok('[computador] painel: vitrine de produtos adicionais escolhida e salva');
        db.settings = db.settings.filter((x) => x.key !== 'members');

        // Áudios no WhatsApp: relatório por áudio, configuração do upsell e fila
        db.wa_audios = [
          { id: '0c000000-0000-4000-8000-0000000000a1', kind: 'recovery', name: 'Lembrete final', file_url: 'https://fake.supabase.co/a/rec.mp3', active: true, created_at: new Date().toISOString() },
          { id: '0c000000-0000-4000-8000-0000000000a2', kind: 'upsell', name: 'Convite Clube v1', file_url: 'https://fake.supabase.co/a/ups.mp3', active: true, created_at: new Date().toISOString() },
        ];
        db.wa_queue = [{ id: 'q1', kind: 'upsell', step: 1, status: 'pending', phone: '5511955556666', audio_id: '0c000000-0000-4000-8000-0000000000a2', run_at: new Date(Date.now() + 40_000).toISOString(), attempts: 1, error: null, created_at: new Date().toISOString() }];
        db.wa_links = [{ token: 'abcdefghijklmnopqrstuv', kind: 'upsell', audio_id: '0c000000-0000-4000-8000-0000000000a2', target_url: '/checkout', clicks: 3, created_at: new Date().toISOString() }];
        db.wa_optouts = [{ phone: '5511977778888', word: 'SAIR', created_at: new Date().toISOString() }];
        await p.goto(`${base}/admin/audios`);
        await p.getByRole('heading', { name: 'Áudios no WhatsApp' }).waitFor();
        await p.getByText('O que está ligado').waitFor(); // visão geral
        await p.waitForTimeout(300);
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-audios-geral.png`, fullPage: true });
        await p.getByRole('button', { name: 'Áudios', exact: true }).click();
        await p.getByText('Convite Clube v1').first().waitFor();
        // Upsell: liga, marca um produto pago e salva pela barra de "alterações não salvas"
        await p.getByRole('button', { name: 'Upsell', exact: true }).click();
        const upCard = p.locator('section', { has: p.getByRole('heading', { name: 'Upsell (apresentação)' }) });
        await upCard.getByRole('switch').first().click();
        await upCard.getByText('Nenhum marcado: o upsell não é enviado.').waitFor();
        await upCard.getByText('Quem comprou (produtos pagos)').locator('..').locator('label').first().click();
        await p.getByText('Última chamada (upsell 2)').waitFor();
        await p.getByText('Você tem alterações não salvas.').waitFor();
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-audios-upsell.png`, fullPage: true });
        await p.getByRole('button', { name: 'Salvar alterações' }).click();
        await p.getByText('Configuração salva').waitFor();
        expect(db.settings.find((x) => x.key === 'wa_audio')!.value.upsell).toMatchObject({ enabled: true, delayMinutes: 120 });
        expect(db.settings.find((x) => x.key === 'wa_audio')!.value.upsell.product_ids).toHaveLength(1);
        await p.getByText('Você tem alterações não salvas.').waitFor({ state: 'detached' });
        // Contatos importados: escolhe o CSV, vê a prévia e importa
        await p.getByRole('button', { name: 'Contatos importados' }).click();
        const csv = ['primeiro_nome,nome,telefone,email,recencia,dias_desde,ultima_data,ultimo_produto,produtos_comprados,produtos_nao_pagos,pedidos_aprovados,total_gasto,oferta',
          'Ana,Ana Souza,5511988887771,ana@x.com,0-90 dias,20,01/11/2026,Kit 2.500 Atividades,Kit 2.500 Atividades,,1,19.9,upsell',
          'Bia,"Bia Lima, Jr",5511988887772,bia@x.com,+180 dias,250,10/03/2026,Pack Etiquetas,Pack Etiquetas,,2,39.8,upsell',
          'Caio,Caio Reis,123,caio@x.com,+180 dias,300,01/01/2026,Pack,Pack,,1,9.9,upsell',
          'Ana,Ana Souza,5511988887771,ana@x.com,0-90 dias,20,01/11/2026,Kit 2.500 Atividades,Kit 2.500 Atividades,,1,19.9,upsell'].join('\n');
        await p.locator('input[type=file][accept^=".csv"]').setInputFiles({ name: 'compradores_atividades.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
        await p.getByText('compradores_atividades.csv').waitFor();
        await p.getByRole('button', { name: 'Importar 2 contatos' }).waitFor(); // 1 inválido e 1 repetido ficam fora
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-audios-contatos.png`, fullPage: true });
        await p.getByRole('button', { name: 'Importar 2 contatos' }).click();
        await p.getByText('2 contatos importados').waitFor();
        expect(db.wa_contacts.map((x) => x.phone).sort()).toEqual(['5511988887771', '5511988887772']);
        expect(db.wa_contacts.find((x) => x.phone === '5511988887772')).toMatchObject({ name: 'Bia Lima, Jr', last_purchase: '2026-03-10', total_spent_cents: 3980, list_name: 'compradores atividades' });
        await p.getByText('compradores atividades').first().waitFor(); // a lista aparece
        // Fila e SAIR
        await p.getByRole('button', { name: 'Fila e SAIR' }).click();
        await p.getByText('(11) 97777-8888').waitFor();
        await p.getByText('Áudio', { exact: true }).first().waitFor();
        await p.waitForTimeout(300);
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-audios.png`, fullPage: true });
        ok('[computador] painel: Áudios no WhatsApp em abas (visão geral, upsell salvo, CSV importado, fila e SAIR)');
        if (process.env.SHOT_DIR) {
          await p.setViewportSize({ width: 390, height: 844 });
          for (const tab of ['Visão geral', 'Contatos importados', 'Upsell']) {
            await p.getByRole('button', { name: tab, exact: true }).click();
            await p.waitForTimeout(250);
            const wide = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
            expect(wide, `rolagem lateral na aba ${tab}`).toBe(false); // sem rolagem lateral no celular
          }
          await p.getByRole('button', { name: 'Visão geral', exact: true }).click();
          await p.waitForTimeout(250);
          await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-audios-celular.png`, fullPage: true });
          await p.setViewportSize({ width: 1440, height: 900 });
        }
        delete db.wa_contacts;
        for (const t of ['wa_audios', 'wa_queue', 'wa_links', 'wa_optouts']) delete db[t];
        db.settings = db.settings.filter((x) => x.key !== 'wa_audio');

        // Páginas upsell: cria a página, sobe o vídeo (comprimido NO NAVEGADOR) e salva
        const uploads: { url: string; size: number }[] = [];
        await p.route(/fake\.supabase\.co\/storage\/v1\/object\/media\//, async (rt: any) => {
          uploads.push({ url: rt.request().url(), size: rt.request().postDataBuffer()?.length ?? 0 });
          await rt.fulfill({ json: { Key: 'media/x', Id: 'x' } });
        });
        await p.goto(`${base}/admin/paginas-upsell`);
        await p.getByRole('heading', { name: 'Páginas upsell' }).waitFor();
        await p.getByRole('button', { name: /Criar página|Nova página/ }).first().click();
        const dlg = p.getByRole('dialog');
        await dlg.locator('select').first().selectOption('00000000-0000-4000-8000-0000000000c1'); // checkout do Pack Etiquetas
        await dlg.getByPlaceholder('Clube — upsell WhatsApp').fill('Clube WhatsApp');
        expect(await dlg.getByPlaceholder('clube', { exact: true }).inputValue()).toBe('clube-whatsapp'); // endereço sugerido pelo nome
        await dlg.getByPlaceholder('clube', { exact: true }).fill('clube');
        await dlg.getByPlaceholder('Atividades prontas toda semana para a sua turma').fill('Atividades prontas toda semana');
        await dlg.getByPlaceholder('Atividades novas toda semana').fill('Atividades novas toda semana');
        const vid = makeTestVideo();
        if (vid) {
          await dlg.locator('input[type=file]').setInputFiles(vid);
          await dlg.getByText(/^Pronto em/).waitFor({ timeout: 120_000 });
          const hd = uploads.find((u) => u.url.includes('hd.mp4'))!;
          const sd = uploads.find((u) => u.url.includes('sd.mp4'))!;
          expect(hd.size).toBeGreaterThan(50_000);
          expect(hd.size).toBeLessThan(fs.statSync(vid).size * 0.5); // bem menor que o original
          expect(sd.size).toBeLessThan(hd.size);
          expect(uploads.some((u) => u.url.includes('poster.jpg'))).toBe(true);
          ok(`[computador] vídeo comprimido no navegador: ${(fs.statSync(vid).size / 1e6).toFixed(1)} MB → ${(hd.size / 1e6).toFixed(2)} MB (720p) + ${(sd.size / 1e6).toFixed(2)} MB (480p) + capa`);
        }
        await p.waitForTimeout(300);
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-pagina-upsell.png` });
        await dlg.getByRole('button', { name: 'Salvar página' }).click();
        await p.getByText('Página salva').waitFor();
        const saved = db.upsell_pages.find((x) => x.slug === 'clube')!;
        expect(saved).toMatchObject({ headline: 'Atividades prontas toda semana', checkout_id: '00000000-0000-4000-8000-0000000000c1', bullets: ['Atividades novas toda semana'] });
        if (vid) expect(saved.video_url).toMatch(/hd\.mp4$/);
        await p.getByText('/oferta/clube').first().waitFor();
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-paginas-upsell.png` });
        ok('[computador] painel: página upsell criada (vídeo, textos, endereço) e salva');
        await p.unroute(/fake\.supabase\.co\/storage\/v1\/object\/media\//);

        // Produtos: entrega padrão = link; escolher "Área de membros" cria o curso sozinho
        await p.goto(`${base}/admin/produtos`);
        await p.getByRole('button', { name: /Novo produto/ }).first().click();
        expect(await p.locator('select').first().inputValue()).toBe('link');
        await p.getByRole('dialog').locator('input').first().fill('Curso Novo de Teste');
        await p.getByPlaceholder('97,00').fill('47,00');
        await p.locator('select').first().selectOption('members');
        await p.getByText('A área de membros deste produto é criada automaticamente.').waitFor();
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-produto-membros.png` });
        await p.getByRole('button', { name: /^Salvar$/ }).click();
        await p.getByText('Curso Novo de Teste').first().waitFor();
        const np = db.products.find((x) => x.name === 'Curso Novo de Teste')!;
        expect(np.members_enabled).toBe(true);
        expect(np.delivery_type).toBe('none');
        expect(db.member_sections.filter((x) => x.product_id === np.id).map((x) => x.title)).toEqual(['Sessão 1']);
        ok('[computador] Produtos: entrega padrão é o link; "Área de membros" cria o curso automaticamente (Sessão 1)');
      }
      expect(errors).toEqual([]);
      await ctx.close();
    }
  }, 90_000);
});

describe.skipIf(!RUN)('cartão de crédito no checkout', () => {
  for (const [label, viewport] of [['computador', { width: 1366, height: 900 }], ['celular', { width: 390, height: 844 }]] as const) {
    it(`cliente escolhe Cartão, informa o CPF e vai para a página segura (${label})`, async () => {
      const g = db.settings.find((x) => x.key === 'gateways')!;
      g.value = { ...g.value, card: { enabled: true, provider: 'woovi', maxInstallments: 3 } };
      const { refreshGateways } = await import('./services/gateways.js');
      await refreshGateways(true);
      (await import('./services/orders.js')).clearCheckoutCache();
      const ctx = await browser.newContext({ viewport, locale: 'pt-BR' });
      const p = await ctx.newPage();
      const errors: string[] = [];
      p.on('pageerror', (e: Error) => errors.push(e.message));
      await p.route('https://woovi.test/**', (r: any) => r.fulfill({ contentType: 'text/html', body: '<h1>Página segura da Woovi</h1>' }));
      await p.goto(`${base}/checkout?produto_id=8931442`);
      await p.getByRole('button', { name: 'Cartão' }).click();
      await p.getByText('Em até 3x sem juros').waitFor();
      await p.getByPlaceholder('Seu nome completo').fill('Carlos Cartão');
      await p.getByPlaceholder('Seu melhor e-mail').fill(`carlos-${label}@x.com`);
      await p.getByPlaceholder('(00) 00000-0000').fill('11977776666');
      const cpf = p.getByPlaceholder('000.000.000-00');
      await cpf.scrollIntoViewIfNeeded();
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/cartao-checkout-${label}.png` });
      // sem CPF: barrado
      await p.locator('button[type="submit"]:visible').first().click();
      await p.getByText('Informe seu CPF').waitFor();
      await cpf.fill('52998224725');
      expect(await cpf.inputValue()).toBe('529.982.247-25');
      await p.locator('button[type="submit"]:visible').first().click();
      await p.waitForURL(/woovi\.test\/card\//, { timeout: 15_000 });
      const order = db.orders.find((o) => o.customer_id && db.customers.find((c) => c.id === o.customer_id)?.email === `carlos-${label}@x.com`)!;
      expect(order.payment_method).toBe('card');
      expect((charges.get(order.id) as any).body).toMatchObject({ type: 'CREDIT_CARD', cardInstallments: 3, customer: { taxID: '52998224725' } });
      ok(`[${label}] cartão: botão ao lado do Pix, CPF obrigatório, cobrança CREDIT_CARD em até 3x e ida para a página segura da Woovi`);
      // voltar: a página do pedido mostra "Pagar com cartão" e aprova sozinha
      await p.goBack();
      await p.getByText('Aguardando pagamento no cartão').waitFor({ timeout: 15_000 });
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/cartao-pedido-${label}.png` });
      await pay(order.id);
      await p.getByText(/Pagamento aprovado!|Espere! Seu pedido/).first().waitFor({ timeout: 15_000 });
      ok(`[${label}] cartão aprovado: a página do pedido atualizou sozinha`);
      expect(errors).toEqual([]);
      await ctx.close();
      g.value = { ...g.value, card: { enabled: false } };
      await refreshGateways(true);
      (await import('./services/orders.js')).clearCheckoutCache();
    }, 90_000);
  }
});

// biblioteca da Efí simulada no navegador (a de verdade fala com a Efí)
const fakeEfiLib = () => {
  const st: any = {};
  const api: any = {
    setCardNumber: (n: string) => ((st.n = n), api),
    verifyCardBrand: async () => 'visa',
    setAccount: (a: string) => ((st.a = a), api),
    setEnvironment: (e: string) => ((st.e = e), api),
    setBrand: () => api,
    setTotal: (t: number) => ((st.t = t), api),
    getInstallments: async () => ({ installments: [1, 2, 3].map((n) => ({ installment: n, has_interest: false, value: Math.round(st.t / n) })) }),
    setCreditCardData: (d: any) => ((st.d = d), api),
    getPaymentToken: async () => {
      (window as any).__efiLast = { ...st.d, account: st.a, env: st.e };
      return { payment_token: `${String(st.d.holderName).includes('BANCO') ? 'tok-challenge' : 'tok-approve'}-1234567890`, card_mask: 'XXXXXXXXXXXX0087', tds_identifier: 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6' };
    },
  };
  (window as any).__efiTest = { CreditCard: api };
};

describe.skipIf(!RUN)('cartão pela Efí no checkout', () => {
  for (const [label, viewport] of [['computador', { width: 1366, height: 900 }], ['celular', { width: 390, height: 844 }]] as const) {
    it(`campos do cartão no checkout, token da Efí, aprovado na hora e verificação do banco (${label})`, async () => {
      process.env.EFI_COBRANCAS_URL = `${ext}/cob`;
      const g = db.settings.find((x) => x.key === 'gateways')!;
      g.value = { ...g.value, efi: { clientId: 'cid', clientSecret: 'cs', payeeCode: 'PAYEE-PRIME', sandbox: true }, card: { enabled: true, provider: 'efi', maxInstallments: 3 } };
      const { refreshGateways } = await import('./services/gateways.js');
      await refreshGateways(true);
      (await import('./services/orders.js')).clearCheckoutCache();
      const ctx = await browser.newContext({ viewport, locale: 'pt-BR' });
      await ctx.addInitScript(fakeEfiLib);
      const p = await ctx.newPage();
      const errors: string[] = [];
      p.on('pageerror', (e: Error) => errors.push(e.message));
      await p.route('https://acs.banco.test/**', (r: any) => r.fulfill({ contentType: 'text/html', body: '<h1>Confirme no app do banco</h1>' }));
      const fill = async (name: string, email: string) => {
        await p.goto(`${base}/checkout?produto_id=8931442`);
        await p.getByRole('button', { name: 'Cartão' }).click();
        await p.getByPlaceholder('Seu nome completo').fill('Diana Souza');
        await p.getByPlaceholder('Seu melhor e-mail').fill(email);
        await p.getByPlaceholder('(00) 00000-0000').fill('11966665555');
        await p.getByPlaceholder('000.000.000-00').fill('52998224725');
        await p.getByPlaceholder('0000 0000 0000 0000').fill('4485785674290087');
        await p.getByPlaceholder('COMO ESTÁ NO CARTÃO').fill(name);
        await p.getByPlaceholder('MM/AA').fill('0530');
        await p.getByPlaceholder('123').fill('123');
      };
      await fill('DIANA SOUZA', `diana-${label}@x.com`);
      expect(await p.getByPlaceholder('0000 0000 0000 0000').inputValue()).toBe('4485 7856 7429 0087');
      expect(await p.getByPlaceholder('MM/AA').inputValue()).toBe('05/30');
      await p.locator('select').last().selectOption('3');
      await p.getByPlaceholder('MM/AA').scrollIntoViewIfNeeded();
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/efi-cartao-${label}.png` });
      await p.locator('button[type="submit"]:visible').first().click();
      await p.getByText(/Pagamento aprovado!|Espere! Seu pedido/).first().waitFor({ timeout: 15_000 });
      const lib = await p.evaluate(() => (window as any).__efiLast);
      expect(lib).toMatchObject({ account: 'PAYEE-PRIME', env: 'sandbox', holderDocument: '52998224725', expirationMonth: '05', expirationYear: '2030', enable3ds: true, totalValue: 1999 });
      const o = db.orders.find((x) => db.customers.find((c) => c.id === x.customer_id)?.email === `diana-${label}@x.com`)!;
      expect(o).toMatchObject({ status: 'paid', provider: 'efi', payment_method: 'card' });
      // o número do cartão nunca chegou ao servidor: só o token
      expect(JSON.stringify(efiCharges.get(o.provider_charge_id)!.body)).not.toContain('4485785674290087');
      expect(efiCharges.get(o.provider_charge_id)!.body).toMatchObject({ payment_token: 'tok-approve-1234567890', installments: 3 });
      ok(`[${label}] cartão Efí: campos no checkout, token gerado no navegador (número nunca vai ao servidor), 3x, aprovado na hora`);

      // banco pede verificação → tela do banco; ao voltar, "confirmando com o banco" e aprova pela Efí
      await fill('DIANA BANCO SOUZA', `diana3ds-${label}@x.com`);
      await p.locator('button[type="submit"]:visible').first().click();
      await p.waitForURL(/acs\.banco\.test/, { timeout: 15_000 });
      const o2 = db.orders.find((x) => db.customers.find((c) => c.id === x.customer_id)?.email === `diana3ds-${label}@x.com`)!;
      expect(o2.status).toBe('pending');
      await p.goto(`${base}/pedido/${o2.public_token}`);
      await p.getByText('Confirmando o pagamento com o seu banco…').waitFor({ timeout: 15_000 });
      efiCharges.get(o2.provider_charge_id)!.status = 'paid';
      await p.getByText(/Pagamento aprovado!|Espere! Seu pedido/).first().waitFor({ timeout: 20_000 });
      ok(`[${label}] cartão Efí com verificação do banco (3DS): foi para a tela do banco e aprovou ao voltar`);
      expect(errors).toEqual([]);
      await ctx.close();
      g.value = { ...g.value, card: { enabled: false } };
      await refreshGateways(true);
      (await import('./services/orders.js')).clearCheckoutCache();
      delete process.env.EFI_COBRANCAS_URL;
    }, 120_000);
  }
});

/**
 * Stripe.js simulado: um campo de cartão (4000…0002 é recusado) e o botão Apple Pay
 * (só aparece com window.__wallet = true, como num iPhone com cartão na Carteira).
 */
const FAKE_STRIPE_JS = `
  window.__stripe = [];
  window.Stripe = function (pk, o) {
    window.__stripe.push(['init', pk, o.locale]);
    var input, via = 'card';
    var handlers = {};
    var cardCur = '';
    var card = { on: function (ev, fn) { if (ev === 'ready' && cardCur !== window.__rejectCur) setTimeout(fn, 10); if (ev === 'loaderror' && cardCur === window.__rejectCur) setTimeout(fn, 10); }, mount: function (n) { input = document.createElement('input'); input.placeholder = 'Card number (Stripe)'; n.appendChild(input); }, destroy: function () { input && input.remove(); } };
    var btn;
    var wallet = {
      on: function (ev, fn) { handlers[ev] = fn; if (ev === 'ready') setTimeout(function () { fn({ availablePaymentMethods: window.__wallet ? { applePay: true } : undefined }); }, 10); },
      mount: function (n) {
        if (!window.__wallet) return;
        btn = document.createElement('button'); btn.type = 'button'; btn.textContent = 'Buy with Apple Pay'; n.appendChild(btn);
        btn.onclick = function () {
          var opened = false;
          handlers.click({ resolve: function () { opened = true; } });
          // a "janela da Apple Pay" abre só se o checkout chamou resolve(); o comprador autoriza na hora
          setTimeout(function () { window.__stripe.push(['wallet-open', opened]); if (opened) { via = 'applePay'; handlers.confirm({ paymentFailed: function () { window.__stripe.push(['wallet-failed']); } }); } }, 600);
        };
      },
      destroy: function () { btn && btn.remove(); }
    };
    return {
      elements: function (e) { cardCur = e.currency; window.__stripe.push(['elements', e.amount, e.currency, e.locale]); return { create: function (t, opt) { window.__stripe.push(['create', t, t === 'payment' ? opt.wallets.applePay : opt.paymentMethods.applePay]); return t === 'payment' ? card : wallet; }, getElement: function (t) { return t === 'payment' ? card : wallet; }, update: function (u) { window.__stripe.push(['update', u.amount, u.currency]); }, submit: async function () { return via === 'applePay' || input.value ? {} : { error: { message: 'Your card number is incomplete.' } }; } }; },
      confirmPayment: async function (c) {
        window.__stripe.push(['confirm', c.clientSecret, c.confirmParams.payment_method_data.billing_details.email, via]);
        if (via === 'card' && input.value === '4000000000000002') return { error: { type: 'card_error', code: 'card_declined', decline_code: 'card_not_supported', message: 'Your card was declined.' } };
        if (via === 'card' && input.value === '4000000000009995') return { error: { type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds', message: 'Your card has insufficient funds.' } };
        await window.__approve(c.clientSecret.split('_secret')[0]);
        return { paymentIntent: { status: 'succeeded' } };
      }
    };
  };`;

describe.skipIf(!RUN)('produto internacional: idioma e moeda do comprador', () => {
  // liga a Stripe (dólar 5,40, euro 6,00, sem margem) e marca o produto como internacional só durante este bloco
  beforeAll(async () => {
    const g = db.settings.find((x) => x.key === 'gateways')!;
    g.value = { ...g.value, stripe: { secretKey: 'sk_test_fake', enabled: true, rates: { usd: 5.4, eur: 6 }, margin: 0, autoRates: false } };
    db.products.find((x) => x.number === 1001)!.international = true;
    db.order_bumps[0].i18n = { es: { title: 'Bono Portadas', description: 'Portadas listas.' } };
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
  });
  afterAll(async () => {
    const g = db.settings.find((x) => x.key === 'gateways')!;
    delete g.value.stripe;
    delete db.products.find((x) => x.number === 1001)!.international;
    delete db.order_bumps[0].i18n;
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
  });
  // EUA → US$ 3.71 (19,99 ÷ 5,40); Espanha (zona do euro) → € 3,34 (19,99 ÷ 6,00)
  for (const [locale, namePh, buy, price] of [['en-US', 'Your full name', 'Complete purchase', /\$3\.71/], ['es-ES', 'Tu nombre completo', 'Finalizar compra', /3,34\s?€/]] as const) {
    it(`comprador ${locale}: textos no idioma, só cartão internacional, telefone opcional com país, moeda do país`, async () => {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale });
      const p = await ctx.newPage();
      const errors: string[] = [];
      p.on('pageerror', (e: Error) => errors.push(e.message));
      await p.goto(`${base}/checkout?produto_id=8931442`);
      await p.getByPlaceholder(namePh).waitFor();
      expect(await p.locator('html').getAttribute('lang')).toMatch(new RegExp(`^${locale.slice(0, 2)}`));
      expect(await p.getByRole('button', { name: 'Pix' }).count()).toBe(0);
      expect(await p.getByPlaceholder('(00) 00000-0000').count()).toBe(0);
      // telefone opcional com o país: sem país pelo IP (teste local), vem pelo idioma/moeda (EUA +1, Espanha +34)
      expect(await p.getByTestId('phone-intl').count()).toBe(1);
      expect(await p.getByTestId('phone-dial').inputValue()).toBe(locale === 'es-ES' ? 'ES' : 'US');
      // texto da página sem as opções dos seletores (a opção "R$ BRL" fica lá para quem quiser trocar)
      const body = await p.evaluate(() => {
        const c = document.body.cloneNode(true) as HTMLElement;
        c.querySelectorAll('select').forEach((el) => el.remove());
        return c.textContent ?? '';
      });
      expect(body).toMatch(price);
      expect(body).not.toContain('R$');
      expect(await p.getByRole('button', { name: buy }).count()).toBeGreaterThan(0);
      // order bump traduzido: espanhol vê o título em espanhol; inglês sem tradução vê o original
      expect(body).toContain(locale === 'es-ES' ? 'Bono Portadas' : 'Bônus Capas');
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/internacional-${locale}.png` });
      expect(errors).toEqual([]);
      await ctx.close();
      ok(`[${locale}] checkout internacional no idioma e na moeda do comprador, sem Pix, telefone opcional com o país`);
    });
  }
  it('brasileiro troca o idioma e a moeda no topo: português (Pix, R$) → English (US$) → Euro; a escolha fica no link', async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'pt-BR' });
    const p = await ctx.newPage();
    await p.goto(`${base}/checkout?produto_id=8931442`);
    await p.getByPlaceholder('Seu nome completo').waitFor();
    expect(await p.getByRole('button', { name: 'Pix' }).count()).toBeGreaterThan(0);
    expect(await p.locator('body').innerText()).toContain('R$');
    expect(await p.getByLabel('Moeda').count()).toBe(0); // português = fluxo brasileiro, sem seletor de moeda
    await p.getByLabel('Idioma').selectOption('en');
    await p.getByPlaceholder('Your full name').waitFor();
    expect(await p.getByRole('button', { name: 'Pix' }).count()).toBe(0);
    expect(await p.locator('body').innerText()).toMatch(/\$3\.71/);
    expect(p.url()).toContain('lang=en');
    await p.getByLabel('Currency').selectOption('eur');
    expect(await p.locator('body').innerText()).toMatch(/€3\.34/);
    expect(p.url()).toContain('moeda=eur');
    if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/internacional-troca.png` });
    // recarregar: continua em inglês e em euro
    await p.reload();
    await p.getByPlaceholder('Your full name').waitFor();
    expect(await p.locator('body').innerText()).toMatch(/€3\.34/);
    await ctx.close();
    ok('[pt-BR] seletor no topo: troca para English/US$ e depois euro; recarregar mantém a escolha');
  });

  it('moeda local: México vê peso mexicano redondo ($68) e o seletor oferece MX$ MXN', async () => {
    const g = db.settings.find((x) => x.key === 'gateways')!;
    g.value = { ...g.value, stripe: { ...g.value.stripe, rates: { ...g.value.stripe.rates, mxn: 1 / 3.4 } } };
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'es-MX' });
    const p = await ctx.newPage();
    const errors: string[] = [];
    p.on('pageerror', (e: Error) => errors.push(e.message));
    await p.goto(`${base}/checkout?produto_id=8931442&lang=es&moeda=mxn`);
    await p.getByPlaceholder('Tu nombre completo').waitFor();
    // R$ 19,99 × 3,4 = 67,97 → $68 (peso inteiro, sem centavos)
    const body = await p.evaluate(() => {
      const c = document.body.cloneNode(true) as HTMLElement;
      c.querySelectorAll('select').forEach((el) => el.remove());
      return c.textContent ?? '';
    });
    expect(body).toMatch(/\$\s?68 MXN/); // "$" sozinho parece dólar: vai com o código da moeda
    expect(body).not.toContain('US$');
    expect(await p.getByLabel('Moneda').inputValue()).toBe('mxn');
    expect(await p.locator('select[aria-label="Moneda"] option[value="mxn"]').innerText()).toBe('MX$ MXN');
    expect(await p.getByTestId('phone-dial').inputValue()).toBe('MX'); // telefone já no México (+52)
    if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/moeda-local-mxn.png`, fullPage: true });
    expect(errors).toEqual([]);
    await ctx.close();
    delete g.value.stripe.rates.mxn;
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
    ok('[es-MX] peso mexicano redondo no checkout, seletor com MX$ MXN, telefone +52');
  });

  it('conta Stripe sem a moeda local: os campos não carregam em peso mexicano → troca sozinho para dólar', async () => {
    const g = db.settings.find((x) => x.key === 'gateways')!;
    g.value = { ...g.value, stripe: { ...g.value.stripe, publishableKey: 'pk_test_Publica1234567890', rates: { ...g.value.stripe.rates, mxn: 1 / 3.4 } } };
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'es-MX' });
    const p = await ctx.newPage();
    const errors: string[] = [];
    p.on('pageerror', (e: Error) => errors.push(e.message));
    await p.addInitScript(() => ((window as any).__rejectCur = 'mxn'));
    await p.route('https://js.stripe.com/**', (r: any) => r.fulfill({ contentType: 'application/javascript', body: FAKE_STRIPE_JS }));
    await p.goto(`${base}/checkout?produto_id=8931442&lang=es&moeda=mxn`);
    await p.getByPlaceholder('Card number (Stripe)').last().waitFor();
    expect(await p.getByLabel('Moneda').inputValue()).toBe('usd');
    const els = (await p.evaluate(() => (window as any).__stripe)).filter((c: any[]) => c[0] === 'elements').map((c: any[]) => c[2]);
    expect(els).toEqual(['mxn', 'usd']); // tentou peso mexicano, montou de novo em dólar
    expect(await p.getByText('No se pudo cargar').count()).toBe(0);
    expect(errors).toEqual([]);
    await ctx.close();
    delete g.value.stripe.publishableKey;
    delete g.value.stripe.rates.mxn;
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
    ok('[es-MX] Stripe sem peso mexicano: campos do cartão remontados em dólar sozinhos');
  });

  it('margem de conversão embutida no preço (sem linha de tarifa), como na Hotmart', async () => {
    const g = db.settings.find((x) => x.key === 'gateways')!;
    g.value = { ...g.value, stripe: { ...g.value.stripe, margin: 5 } };
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX' });
    const p = await ctx.newPage();
    await p.goto(`${base}/checkout?produto_id=8931442&lang=es&moeda=usd`);
    await p.getByPlaceholder('Tu nombre completo').waitFor();
    // 19,99 ÷ 5,40 × 1,05 = US$ 3,89 no produto e no total; nenhuma linha de tarifa
    expect(await p.getByTestId('conv-fee').count()).toBe(0);
    const body = await p.locator('body').innerText();
    expect(body).not.toMatch(/Tarifa de conversi/);
    expect(body).not.toMatch(/3,71/);
    expect(body).toMatch(/3,89/);
    if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/tarifa-conversao.png`, fullPage: true });
    await ctx.close();
    g.value.stripe.margin = 0;
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
    ok('[es-MX] margem embutida no preço do produto; sem linha de tarifa');
  });

  it('checkout transparente: cartão digitado no próprio checkout (campos da Stripe em inglês, US$), recusado → outro cartão → aprovado', async () => {
    const g = db.settings.find((x) => x.key === 'gateways')!;
    g.value = { ...g.value, stripe: { ...g.value.stripe, publishableKey: 'pk_test_Publica1234567890' } };
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US' });
    const p = await ctx.newPage();
    const errors: string[] = [];
    p.on('pageerror', (e: Error) => errors.push(e.message));
    // aprovação "no banco": a Stripe simulada marca a cobrança como paga
    await p.exposeFunction('__approve', (id: string) => Object.assign(intents.get(id)!, { status: 'succeeded', amount_received: Number(intents.get(id)!.form.get('amount')) }));
    await p.route('https://js.stripe.com/**', (r: any) => r.fulfill({ contentType: 'application/javascript', body: FAKE_STRIPE_JS }));
    await p.goto(`${base}/checkout?produto_id=8931442&lang=en&moeda=usd`);
    await p.getByPlaceholder('Your full name').fill('John Card');
    await p.getByPlaceholder('Your best email').fill('john.card@usa.com');
    const card = p.getByPlaceholder('Card number (Stripe)');
    await card.waitFor();
    const calls = async () => p.evaluate(() => (window as any).__stripe);
    expect((await calls()).find((c: any[]) => c[0] === 'elements')).toEqual(['elements', 371, 'usd', 'en']);
    expect(await p.getByText('Loading secure payment').count()).toBe(0);
    db.orders ??= [];
    const before = db.orders.length;
    const buy = () => p.locator('button[type="submit"]:visible').first().click();
    // telefone é opcional, mas se preencher precisa estar completo
    await p.getByTestId('phone-intl').fill('12');
    await buy();
    await p.getByText('Incomplete number').waitFor();
    expect(db.orders.length).toBe(before);
    await p.getByTestId('phone-intl').fill('(212) 555-1234');
    // campo vazio: a Stripe avisa e nenhum pedido é criado
    await buy();
    await p.getByText('Your card number is incomplete.').waitFor();
    expect(db.orders.length).toBe(before);
    // cartão recusado: mensagem da Stripe, pedido fica aberto
    await card.fill('4000000000000002');
    await buy();
    await p.getByText('Your card was declined.').waitFor();
    // banco recusou: dica de liberar compra internacional / outro cartão, no idioma do comprador
    await p.getByText('Some banks block international purchases').waitFor();
    expect(db.orders.length).toBe(before + 1);
    const order = db.orders.at(-1)!;
    expect(order).toMatchObject({ provider: 'stripe', status: 'pending', fx: { currency: 'usd', total: 371, lang: 'en' } });
    expect(db.customers.find((c) => c.email === 'john.card@usa.com')!.phone).toBe('+12125551234'); // completo, com o +1
    if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/transparente-recusado.png`, fullPage: true });
    // saldo insuficiente: a pessoa resolve no próprio cartão → sem a dica do banco
    await card.fill('4000000000009995');
    await buy();
    await p.getByText('Your card has insufficient funds.').waitFor();
    expect(await p.getByText('Some banks block international purchases').count()).toBe(0);
    // outro cartão: MESMO pedido, aprovado sem sair da página → página do pedido "aprovado" em inglês
    await card.fill('4242424242424242');
    await buy();
    await p.waitForURL(/\/pedido\//);
    await p.getByText('Payment approved!').waitFor({ timeout: 15_000 });
    expect(db.orders.length).toBe(before + 1);
    expect(order.status).toBe('paid');
    expect((await calls()).filter((c: any[]) => c[0] === 'confirm').map((c: any[]) => c[2])).toEqual(['john.card@usa.com', 'john.card@usa.com', 'john.card@usa.com']); // recusado, sem saldo, aprovado
    expect(errors).toEqual([]);
    // estatística de onde trava: campos vistos, 2 cliques em pagar, 1 recusa; lead guardado para o lembrete
    await new Promise((r) => setTimeout(r, 300));
    const types = db.events.filter((e) => e.checkout_id === order.checkout_id && e.created_at >= order.created_at.slice(0, 10)).map((e) => e.type);
    expect(types).toContain('card_view');
    expect(types.filter((t) => t === 'pay_click').length).toBeGreaterThanOrEqual(3);
    expect(db.events.some((e) => e.type === 'pay_error' && e.data.stage === 'confirm')).toBe(true);
    expect(db.events.some((e) => e.type === 'intl_lead' && e.data.email === 'john.card@usa.com' && e.data.lang === 'en')).toBe(true);
    await ctx.close();
    delete g.value.stripe.publishableKey;
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
    ok('[en-US] checkout transparente da Stripe: cartão no próprio checkout, recusado → outro cartão no mesmo pedido → aprovado');
  }, 60_000);

  it('Apple Pay: botão de 1 toque só no aparelho com carteira; pede nome e e-mail antes; aprovado → pedido pago', async () => {
    const g = db.settings.find((x) => x.key === 'gateways')!;
    g.value = { ...g.value, stripe: { ...g.value.stripe, publishableKey: 'pk_test_Publica1234567890' } };
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'es-ES' });
    const p = await ctx.newPage();
    const errors: string[] = [];
    p.on('pageerror', (e: Error) => errors.push(e.message));
    await p.exposeFunction('__approve', (id: string) => Object.assign(intents.get(id)!, { status: 'succeeded', amount_received: Number(intents.get(id)!.form.get('amount')) }));
    await p.addInitScript(() => ((window as any).__wallet = true)); // "iPhone com cartão na Carteira"
    await p.route('https://js.stripe.com/**', (r: any) => r.fulfill({ contentType: 'application/javascript', body: FAKE_STRIPE_JS }));
    await p.goto(`${base}/checkout?produto_id=8931442&lang=es&moeda=eur`);
    const applePay = p.getByRole('button', { name: 'Buy with Apple Pay' });
    await applePay.waitFor();
    await p.getByText('o paga con tarjeta').waitFor(); // divisória entre o botão e os campos do cartão
    const calls = async () => p.evaluate(() => (window as any).__stripe);
    // Apple Pay só no botão de cima (não repete dentro dos campos do cartão)
    expect((await calls()).filter((c: any[]) => c[0] === 'create')).toEqual([['create', 'payment', 'never'], ['create', 'expressCheckout', 'auto']]);
    db.orders ??= [];
    const before = db.orders.length;
    // sem nome/e-mail: a carteira não abre e nenhum pedido é criado
    await applePay.click();
    await p.waitForFunction(() => (window as any).__stripe.some((c: any[]) => c[0] === 'wallet-open'));
    expect((await calls()).find((c: any[]) => c[0] === 'wallet-open')).toEqual(['wallet-open', false]);
    expect(db.orders.length).toBe(before);
    // com nome e e-mail: abre, autoriza e o pedido é pago sem digitar cartão
    await p.locator('input[name="name"]').fill('Ana García');
    await p.locator('input[name="email"]').fill('ana.applepay@ejemplo.es');
    await applePay.click();
    await p.waitForURL(/\/pedido\//, { timeout: 15_000 });
    expect(db.orders.length).toBe(before + 1);
    const order = db.orders.at(-1)!;
    expect(order).toMatchObject({ provider: 'stripe', fx: { currency: 'eur', lang: 'es' } });
    expect((await calls()).filter((c: any[]) => c[0] === 'confirm').map((c: any[]) => [c[2], c[3]])).toEqual([['ana.applepay@ejemplo.es', 'applePay']]);
    await p.waitForFunction(() => document.body.innerText.length > 0);
    await expect.poll(() => order.status, { timeout: 15_000 }).toBe('paid');
    expect(errors).toEqual([]);
    await ctx.close();
    delete g.value.stripe.publishableKey;
    await (await import('./services/gateways.js')).refreshGateways(true);
    (await import('./services/orders.js')).clearCheckoutCache();
    ok('[es-ES] Apple Pay: botão só com carteira; sem nome/e-mail não abre; autorizado → pedido em € pago');
  }, 60_000);
});

describe.skipIf(!RUN)('Pixel com cidade/estado do visitante', () => {
  it('PageView e InitiateCheckout vão com cidade e UF calculadas pelo IP no servidor', async () => {
    const { clearCheckoutCache } = await import('./services/orders.js');
    const c = db.checkouts.find((x) => x.slug === '8931442')!;
    const before = c.tracking;
    c.tracking = { metaPixelId: '111222333' };
    clearCheckoutCache();
    const ctx = await browser.newContext({ locale: 'pt-BR', extraHTTPHeaders: { 'X-Forwarded-For': '187.10.20.77' } });
    // biblioteca do Pixel simulada: as chamadas ficam na fila do fbq para conferirmos
    await ctx.route('**/fbevents.js', (r: any) => r.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
    const p = await ctx.newPage();
    try {
      await p.goto(`${base}/checkout?produto_id=8931442`, { waitUntil: 'load' });
      await p.getByText('Pack Etiquetas Escolares').first().waitFor();
      const calls = () => p.evaluate(() => (window as any).fbq.queue.map((a: any[]) => JSON.parse(JSON.stringify(a))));
      const first = await calls();
      expect(first[0]).toEqual(['init', '111222333', expect.objectContaining({ country: 'br', ct: 'maua', st: 'sp' })]);
      expect(first[1]).toEqual(['track', 'PageView']);
      await p.fill('input[autocomplete=name]', 'Maria Souza');
      await p.fill('input[type=email]', 'maria.geo@teste.com');
      await p.waitForFunction(() => (window as any).fbq.queue.some((a: any[]) => a[1] === 'InitiateCheckout'));
      const all = await calls();
      const ic = all.findIndex((a: any[]) => a[1] === 'InitiateCheckout');
      const lastInit = all.slice(0, ic).filter((a: any[]) => a[0] === 'init').pop();
      expect(lastInit[2]).toMatchObject({ em: 'maria.geo@teste.com', fn: 'maria', ln: 'souza', ct: 'maua', st: 'sp', country: 'br' });
      ok('Pixel: PageView e InitiateCheckout com cidade (maua) e UF (sp) pelo IP');
    } finally {
      c.tracking = before;
      clearCheckoutCache();
      await ctx.close();
    }
  });
});

describe.skipIf(!RUN)('página do Pix aberta pelo link', () => {
  it('mostra o QR Code e o copia e cola sem esperar a API (pedido já vem no HTML)', async () => {
    const created = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.10.20.99' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Lia Link', email: 'lia.link@teste.com', phone: '11977776666' }, bump_ids: [], tracking: {} }) }).then((r) => r.json());
    const o = db.orders.find((x) => x.public_token === created.token);
    expect(o?.pix_code).toBeTruthy();
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'pt-BR' });
    const p = await ctx.newPage();
    // API do pedido lenta de propósito: se a página dependesse dela, o QR demoraria 4 s
    await p.route(/\/api\/public\/orders\/[a-f0-9]{48}$/, async (r: any) => {
      await new Promise((res) => setTimeout(res, 4000));
      await r.continue().catch(() => {});
    });
    try {
      const t0 = Date.now();
      await p.goto(`${base}/pedido/${o!.public_token}`, { waitUntil: 'commit' });
      await p.locator('img[alt="QR Code Pix"]').waitFor({ timeout: 3500 });
      const ms = Date.now() - t0;
      expect(ms).toBeLessThan(3000);
      expect(await p.getByText(o!.pix_code, { exact: true }).count()).toBe(1);
      await p.getByText('Aguardando pagamento').waitFor();
      ok(`página do Pix pelo link: QR Code na tela em ${ms} ms mesmo com a API lenta`);
    } finally {
      await ctx.close();
    }
  });
});

describe.skipIf(!RUN)('Clube (área de membros recorrente) no navegador', () => {
  it('checkout mensal do Clube, "Minha assinatura" no perfil, cancelar em 2 cliques com motivo e aviso de acesso pausado', async () => {
    const now = new Date().toISOString();
    const CLUB = '0c100000-0000-4000-8000-00000000c1b1';
    db.products.push({ id: CLUB, number: 5151, name: 'Clube de Atividades', description: 'Atividades novas toda semana.', price_cents: 1990, active: true, members_enabled: true, club: true, delivery_type: 'none', created_at: now });
    db.checkouts.push({ id: '0c100000-0000-4000-8000-00000000c1c1', product_id: CLUB, slug: '5555555', name: 'Clube', price_cents: null, active: true, provider: 'woovi', pix_expires_minutes: 120, theme: {}, fields: { phone: true }, tracking: {}, created_at: now });
    db.club_plans = [{ id: '0c100000-0000-4000-8000-00000000c1a1', product_id: CLUB, name: 'Fundador', price_cents: 990, on_sale: true, created_at: now }];
    db.member_sections = [...(db.member_sections ?? []), { id: '0c100000-0000-4000-8000-00000000c1e1', product_id: CLUB, title: 'Alfabetização', sort: 0, created_at: now }];
    db.member_modules = [...(db.member_modules ?? []), { id: '0c100000-0000-4000-8000-00000000c1f1', product_id: CLUB, section_id: '0c100000-0000-4000-8000-00000000c1e1', title: 'Kit Alfabeto', subtitle: 'Atividades da semana', cover_url: null, sort: 0, created_at: now }];
    const { clearCheckoutCache } = await import('./services/orders.js');
    clearCheckoutCache();
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'pt-BR' });
    const p = await ctx.newPage();
    const errors: string[] = [];
    p.on('pageerror', (e: Error) => errors.push(e.message));
    try {
      // checkout do Clube: R$ 9,90/mês, plano Fundador, assinatura mensal
      await p.goto(`${base}/checkout?produto_id=5555555`);
      await p.getByText('Plano Fundador').first().waitFor();
      expect(await p.getByText('R$ 9,90').count()).toBeGreaterThan(0);
      expect(await p.getByText('Assinatura mensal · cancele quando quiser').count()).toBeGreaterThan(0);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/clube-checkout.png` });
      await p.fill('input[autocomplete=name]', 'Ana Professora');
      await p.fill('input[type=email]', 'ana.clube@x.com');
      await p.locator('input[inputmode=tel]').pressSequentially('11987654321');
      await p.locator('form#ck-form button[type=submit]').first().click();
      await p.waitForURL(/\/pedido\//, { timeout: 15_000 });
      const token = p.url().split('/pedido/')[1];
      const order = db.orders.find((o) => o.public_token === token)!;
      await pay(order.id);
      await new Promise((r) => setTimeout(r, 300));
      const sub = db.subscriptions.find((s) => s.origin_order_id === order.id)!;
      expect(sub).toMatchObject({ status: 'active', price_cents: 990, plan_name: 'Fundador' });

      // área de membros: "Minha assinatura" e cancelar (2 cliques, motivo opcional)
      const { createMemberSession } = await import('./services/members.js');
      const session = createMemberSession(order.customer_id);
      await p.addInitScript((s: string) => localStorage.setItem('ck_member_session', s), session);
      await p.goto(`${base}/membros`);
      await p.getByText('Kit Alfabeto').first().waitFor();
      await p.getByTitle('Minha assinatura').click();
      await p.getByRole('heading', { name: 'Minha assinatura' }).waitFor();
      await p.getByText('Plano Fundador', { exact: false }).first().waitFor();
      expect(await p.getByText('Ativa').count()).toBe(1);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/clube-minha-assinatura.png`, fullPage: true });
      await p.getByText('Cancelar assinatura').click();
      await p.getByText('Está caro no momento').click();
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/clube-cancelar.png`, fullPage: true });
      await p.getByText('Confirmar cancelamento').click();
      await p.getByText(/Assinatura cancelada\. Nenhuma nova cobrança/).waitFor();
      expect(sub).toMatchObject({ status: 'canceled', canceled_by: 'cliente', cancel_reason: 'Está caro no momento' });

      // acesso pausado (venceu e passou a tolerância): aviso com "Renovar pelo Pix" na home
      sub.status = 'expired';
      sub.canceled_at = null;
      sub.paid_until = new Date(Date.now() - 5 * 86_400_000).toISOString();
      await p.goto(`${base}/membros`);
      await p.getByText(/está pausado/).first().waitFor();
      expect(await p.getByText('Kit Alfabeto').count()).toBe(0); // conteúdo do Clube fechado
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/clube-pausado.png` });
      expect(errors).toEqual([]);
      ok('Clube: checkout mensal, Minha assinatura, cancelar com motivo e acesso pausado com Renovar');
    } finally {
      await ctx.close();
    }
  });
});

describe.skipIf(!RUN)('página de vendas de upsell no navegador', () => {
  it('vídeo com capa, botão, dados já preenchidos, Pix na própria página e acesso liberado ao pagar', async () => {
    const now = new Date().toISOString();
    db.upsell_pages = (db.upsell_pages ?? []).filter((x) => x.slug !== 'clube-vip');
    db.upsell_pages.push({ id: '0e000000-0000-4000-8000-000000000001', slug: 'clube-vip', checkout_id: '00000000-0000-4000-8000-0000000000c1', title: 'Clube VIP', headline: 'Entre no Clube de Atividades', subheadline: 'Atividades novas toda semana, prontas para imprimir.', video_url: 'https://fake.supabase.co/storage/v1/object/public/media/offers/hd.mp4', video_sd_url: 'https://fake.supabase.co/storage/v1/object/public/media/offers/sd.mp4', poster_url: 'https://fake.supabase.co/storage/v1/object/public/media/offers/poster.svg', cta_text: 'Quero entrar no Clube', bullets: ['Atividades novas toda semana', 'Pronto para imprimir', 'Cancele quando quiser'], guarantee: '7 dias de garantia: não gostou, devolvemos seu dinheiro.', button_delay_seconds: 0, active: true, banner_text: '🎁 PRESENTE DESBLOQUEADO!', pre_headline: 'Assista à sua primeira aula até o final', decline_text: 'Não quero, obrigado', video_ratio: '9:16', accent_color: '#f97316', created_at: now, updated_at: now });
    // cliente que já comprou (veio da página do pedido): a página abre com os dados preenchidos
    const first = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.10.30.40' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Vera Video', email: 'vera.video@teste.com', phone: '11955554444' }, bump_ids: [], tracking: {} }) }).then((r) => r.json());
    await pay(db.orders.find((x) => x.public_token === first.token)!.id);
    const vid = makeTestVideo();
    for (const [label, viewport] of [['celular', { width: 390, height: 844 }], ['computador', { width: 1366, height: 860 }]] as const) {
      const ctx = await browser.newContext({ viewport, locale: 'pt-BR', reducedMotion: 'reduce' }); // botão "respirando" parado para o clique do teste
      const p = await ctx.newPage();
      const posterSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c3aed"/><stop offset="1" stop-color="#f59e0b"/></linearGradient></defs><rect width="1280" height="720" fill="url(#g)"/><text x="640" y="380" font-family="sans-serif" font-size="72" font-weight="800" fill="#fff" text-anchor="middle">Clube de Atividades</text></svg>';
      await p.route('https://fake.supabase.co/storage/v1/object/public/media/offers/**', (rt: any) => {
        const u = rt.request().url();
        if (u.endsWith('.svg')) return rt.fulfill({ contentType: 'image/svg+xml', body: posterSvg });
        return vid ? rt.fulfill({ contentType: 'video/mp4', body: fs.readFileSync(vid) }) : rt.fulfill({ status: 404, body: '' });
      });
      try {
        await p.goto(`${base}/oferta/clube-vip?o=${first.token}`);
        await p.getByRole('heading', { name: 'Entre no Clube de Atividades' }).waitFor();
        expect(await p.locator('#ck-offer').count()).toBe(1); // dados já vieram no HTML
        await p.getByText('🎁 PRESENTE DESBLOQUEADO!').waitFor();
        await p.getByText('Assista à sua primeira aula até o final').waitFor();
        await p.getByRole('button', { name: 'Clique para ouvir' }).waitFor();
        await p.getByRole('link', { name: 'Não quero, obrigado' }).waitFor(); // veio de uma compra: pode recusar
        await expect.poll(async () => p.locator('video').evaluate((v: HTMLVideoElement) => v.muted)).toBe(true); // prévia começa sem som
        await p.waitForTimeout(400);
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/oferta-${label}.png`, fullPage: true });
        await p.getByRole('button', { name: 'Quero entrar no Clube' }).click();
        const sheet = p.getByRole('dialog', { name: 'Pagamento' });
        await sheet.waitFor();
        await sheet.getByText('Comprando como Vera').waitFor(); // compra a um toque: nada para preencher
        await sheet.getByText('vera.video@teste.com').waitFor();
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/oferta-dados-${label}.png` });
        await sheet.getByRole('button', { name: /Pagar R\$ 19,99 com Pix/ }).click();
        await sheet.locator('img[alt="QR Code Pix"]').waitFor();
        await sheet.getByText('Copiar código Pix').waitFor();
        const o = db.orders.filter((x) => x.tracking?.offer === 'clube-vip').at(-1)!;
        expect(o.tracking.offer).toBe('clube-vip');
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/oferta-pix-${label}.png` });
        await pay(o.id);
        await sheet.getByText('Pagamento aprovado!').waitFor({ timeout: 15_000 });
        await sheet.getByRole('link', { name: /Acessar|Entrar na área de membros/ }).first().waitFor();
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/oferta-paga-${label}.png` });
        const wide = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        expect(wide).toBe(false);
        ok(`[${label}] página upsell (VSL): faixa, "Clique para ouvir", compra a um toque, Pix na página e acesso liberado ao pagar`);
      } finally {
        await ctx.close();
      }
    }
  }, 120_000);
});

describe.skipIf(!RUN)('upsell redirecionado para a página de vendas', () => {
  it('pagou o produto → "pagamento aprovado" → página de vendas; "Não quero, obrigado" volta ao acesso do material comprado', async () => {
    const P1 = '00000000-0000-4000-8000-000000000001';
    const up = db.upsells.find((u) => u.product_id === P1)!;
    const prevPage = up.page_id ?? null;
    up.page_id = '0e000000-0000-4000-8000-000000000001'; // a página "clube-vip" do teste anterior
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'pt-BR' });
    const p = await ctx.newPage();
    await p.route('https://fake.supabase.co/storage/v1/object/public/media/offers/**', (rt: any) => rt.fulfill({ status: 404, body: '' }));
    try {
      const created = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.10.30.41' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Rui Redireciona', email: 'rui.redir@teste.com', phone: '11955553333' }, bump_ids: [], tracking: {} }) }).then((r) => r.json());
      const o = db.orders.find((x) => x.public_token === created.token)!;
      await pay(o.id);
      await p.goto(`${base}/pedido/${created.token}`);
      await p.getByText('liberamos um presente para você').waitFor();
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/upsell-redirecionando.png` });
      await p.waitForURL(/\/oferta\/clube-vip\?o=/, { timeout: 8000 });
      await p.getByRole('heading', { name: 'Entre no Clube de Atividades' }).waitFor();
      await p.getByRole('link', { name: 'Não quero, obrigado' }).click();
      await p.waitForURL(new RegExp(`/pedido/${created.token}`));
      await p.getByText('Pagamento aprovado!').first().waitFor();
      await p.getByRole('link', { name: /Acessar agora|Entrar na área de membros/ }).first().waitFor(); // o material comprado
      await p.waitForTimeout(3000);
      expect(p.url()).toContain(`/pedido/${created.token}`); // não volta para a oferta
      expect(p.url()).not.toContain('upsell=nao');
      expect(db.events.some((e) => e.type === 'upsell_declined' && e.order_id === o.id)).toBe(true);
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/upsell-recusado.png` });
      ok('[celular] upsell por página: aprovado → página de vendas → "Não quero, obrigado" → acesso do material comprado');
    } finally {
      up.page_id = prevPage;
      await ctx.close();
    }
  }, 60_000);
});

describe.skipIf(!RUN)('página upsell modelo Destaque no navegador', () => {
  it('faixa animada, foto de fundo, título com palavras coloridas, preço grande e botão (celular e computador)', async () => {
    const now = new Date().toISOString();
    db.upsell_pages = (db.upsell_pages ?? []).filter((x) => x.slug !== 'destaque');
    db.upsell_pages.push({ id: '0e000000-0000-4000-8000-000000000009', slug: 'destaque', checkout_id: '00000000-0000-4000-8000-0000000000c1', title: 'Destaque', headline: '**Mentoria te auxiliando** nos bloqueios e campanhas **diretamente comigo!**', subheadline: null, video_url: 'https://fake.supabase.co/storage/v1/object/public/media/offers/hd.mp4', video_sd_url: null, poster_url: 'https://fake.supabase.co/storage/v1/object/public/media/offers/poster.svg', cta_text: 'Sim, eu aceito essa oferta especial!', bullets: [], guarantee: null, button_delay_seconds: 0, active: true, banner_text: null, pre_headline: null, decline_text: 'Não quero, obrigado', video_ratio: '16:9', accent_color: '#22c55e', design: { template: 'spotlight', bg_url: 'https://fake.supabase.co/storage/v1/object/public/media/offers/bg.svg', logo_url: null, marquee: 'CONDIÇÃO ÚNICA, SOMENTE AGORA E NESSA PÁGINA!', price_note: null }, created_at: now, updated_at: now });
    const svg = (w: number, h: number, txt: string, a: string, b: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w * 0.78}" cy="${h * 0.4}" r="${h * 0.28}" fill="#3f3f46"/><text x="${w / 2}" y="${h / 2}" font-family="sans-serif" font-size="48" font-weight="800" fill="#fff" text-anchor="middle">${txt}</text></svg>`;
    for (const [label, viewport] of [['celular', { width: 390, height: 844 }], ['computador', { width: 1366, height: 860 }]] as const) {
      const ctx = await browser.newContext({ viewport, locale: 'pt-BR', reducedMotion: 'reduce' });
      const p = await ctx.newPage();
      await p.route('https://fake.supabase.co/storage/v1/object/public/media/offers/**', (rt: any) => {
        const u = rt.request().url();
        if (u.endsWith('bg.svg')) return rt.fulfill({ contentType: 'image/svg+xml', body: svg(1600, 900, '', '#052e16', '#111827') });
        if (u.endsWith('.svg')) return rt.fulfill({ contentType: 'image/svg+xml', body: svg(1280, 720, 'Toque e assista', '#14532d', '#000') });
        return rt.fulfill({ status: 404, body: '' });
      });
      try {
        await p.goto(`${base}/oferta/destaque`);
        await p.getByRole('heading', { name: /Mentoria te auxiliando nos bloqueios/ }).waitFor();
        // palavras entre ** na cor de destaque
        const color = await p.getByText('Mentoria te auxiliando', { exact: true }).evaluate((el) => getComputedStyle(el).color);
        expect(color).toBe('rgb(34, 197, 94)');
        expect(await p.getByText('CONDIÇÃO ÚNICA, SOMENTE AGORA E NESSA PÁGINA!').count()).toBeGreaterThan(1); // faixa em loop
        await p.getByText('R$ 19,99').first().waitFor(); // preço grande
        await p.getByRole('button', { name: 'Sim, eu aceito essa oferta especial!' }).waitFor();
        await p.waitForTimeout(400);
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/oferta-destaque-${label}.png`, fullPage: true });
        const wide = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        expect(wide).toBe(false);
        await p.getByRole('button', { name: 'Sim, eu aceito essa oferta especial!' }).click();
        await p.getByRole('dialog', { name: 'Pagamento' }).waitFor();
        ok(`[${label}] página upsell modelo Destaque: faixa animada, fundo, título colorido, preço grande e pagamento`);
      } finally {
        await ctx.close();
      }
    }
  }, 90_000);
});

describe.skipIf(!RUN)('loja (/loja) no navegador', () => {
  const P1 = '00000000-0000-4000-8000-000000000001';
  const P2 = '00000000-0000-4000-8000-000000000002';
  beforeAll(async () => {
    const now = new Date().toISOString();
    db.store_categories = [
      { id: '0d000000-0000-4000-8000-000000000001', name: 'Volta às Aulas', slug: 'volta-as-aulas', emoji: '🎒', sort: 0, active: true, created_at: now },
      { id: '0d000000-0000-4000-8000-000000000002', name: 'Bônus', slug: 'bonus', emoji: '🎁', sort: 1, active: true, created_at: now },
    ];
    Object.assign(db.products.find((p) => p.id === P1)!, { store_visible: true, store_slug: 'pack-etiquetas', category_id: '0d000000-0000-4000-8000-000000000001', short_description: 'Mais de 200 etiquetas escolares editáveis no Canva: nome, materiais e cadernos.', long_description: 'O que você recebe:\n• 200+ etiquetas\n• Arquivos editáveis\n• Acesso imediato', image_url: 'https://img.test/s1.svg', gallery: ['https://img.test/s2.svg'], store_featured: true });
    if (!db.checkouts.some((c) => c.product_id === P2 && c.active)) db.checkouts.push({ id: '00000000-0000-4000-8000-0000000000d2', product_id: P2, slug: '7777702', name: 'Capas', price_cents: 1490, active: true, provider: 'woovi', pix_expires_minutes: 120, theme: {}, fields: { phone: true }, tracking: {}, created_at: now });
    Object.assign(db.products.find((p) => p.id === P2)!, { store_visible: true, store_slug: 'capas-prontas', category_id: '0d000000-0000-4000-8000-000000000002', short_description: 'Capas prontas para cadernos e apostilas.', image_url: 'https://img.test/s3.svg' });
    const { clearStoreCache } = await import('./services/store.js');
    clearStoreCache();
  });
  afterAll(async () => {
    for (const p of db.products) for (const k of ['store_visible', 'store_slug', 'category_id', 'short_description', 'long_description', 'gallery', 'store_featured']) delete p[k];
    db.store_categories = [];
    (await import('./services/store.js')).clearStoreCache();
  });

  it('painel: aba Loja (nichos, mostrar na loja, destaque e editar)', async () => {
    const { supabase } = await import('./lib/core.js');
    const uid = '00000000-0000-4000-8000-0000000000ad';
    db.admins = [{ user_id: uid, role: 'owner', email: 'dono@loja.com' }];
    (supabase as any).auth.getUser = async (t: string) => (t.startsWith('eyJ') ? { data: { user: { id: uid, email: 'dono@loja.com', factors: [] } }, error: null } : { data: { user: null }, error: { message: 'x' } });
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: uid, email: 'dono@loja.com', aal: 'aal1', exp, role: 'authenticated' })}.sig`;
    const session = { access_token: jwt, refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: exp, user: { id: uid, email: 'dono@loja.com', aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, factors: [] } };
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: 'pt-BR' });
    await ctx.addInitScript((x: string) => localStorage.setItem('sb-fake-auth-token', x), JSON.stringify(session));
    const p = await ctx.newPage();
    await p.route('https://fake.supabase.co/**', (r: any) => r.fulfill({ json: {} }));
    await p.route('https://img.test/**', (route: any) => route.fulfill({ contentType: 'image/svg+xml', body: poster(1, 'LOJA') }));
    const errors: string[] = [];
    p.on('pageerror', (e: Error) => errors.push(e.message));
    try {
      await p.goto(`${base}/admin/loja`);
      await p.getByRole('heading', { name: 'Loja' }).waitFor({ timeout: 15_000 });
      await p.getByText(/de \d+ produtos na loja/).waitFor();
      if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/admin-loja.png`, fullPage: true });
      // novo nicho
      await p.getByRole('button', { name: 'Nichos' }).click();
      await p.getByLabel('Nome do novo nicho').fill('Datas Comemorativas');
      await p.getByRole('button', { name: /Novo nicho/ }).click();
      await p.getByText('Datas Comemorativas').waitFor();
      expect(db.store_categories.some((c) => c.slug === 'datas-comemorativas')).toBe(true);
      // editar resumo do produto
      await p.getByRole('button', { name: 'Produtos na loja' }).click();
      await p.locator('li').filter({ hasText: 'Pack Etiquetas Escolares' }).getByRole('button', { name: /Editar/ }).click();
      await p.getByLabel(/Resumo/).fill('Resumo novo da vitrine');
      await p.getByRole('button', { name: 'Salvar', exact: true }).click();
      await p.getByText('Produto salvo').waitFor();
      expect(db.products.find((x) => x.id === P1)!.short_description).toBe('Resumo novo da vitrine');
      expect(errors).toEqual([]);
    } finally {
      db.store_categories = db.store_categories.filter((c) => c.slug !== 'datas-comemorativas');
      db.products.find((x) => x.id === P1)!.short_description = 'Mais de 200 etiquetas escolares editáveis no Canva: nome, materiais e cadernos.';
      (await import('./services/store.js')).clearStoreCache();
      await ctx.close();
    }
  }, 60_000);

  for (const [label, viewport] of [['computador', { width: 1366, height: 900 }], ['celular', { width: 390, height: 844 }]] as const) {
    it(`vitrine por nicho, página do produto e compra pelo popup com Pix (${label})`, async () => {
      const ctx = await browser.newContext({ viewport, locale: 'pt-BR' });
      const p = await ctx.newPage();
      const errors: string[] = [];
      p.on('pageerror', (e: Error) => errors.push(e.message));
      const imgs: Record<string, string> = { s1: poster(1, 'ETIQUETAS', '#0f766e'), s2: poster(2, 'ETIQUETAS', '#0f766e'), s3: poster(1, 'CAPAS', '#7c2d12') };
      await p.route('https://img.test/**', (route: any) => route.fulfill({ contentType: 'image/svg+xml', body: imgs[route.request().url().split('/').pop()!.replace('.svg', '')] ?? poster(0, '?') }));
      try {
        await p.goto(`${base}/loja`);
        await p.getByRole('navigation', { name: 'Nichos' }).getByRole('link', { name: /Volta às Aulas/ }).waitFor({ timeout: 15_000 });
        await p.getByText('2 produtos').waitFor();
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/loja-${label}.png` });
        // nicho e busca
        await p.getByRole('navigation', { name: 'Nichos' }).getByRole('link', { name: /Bônus/ }).click();
        await p.getByText('1 produto').waitFor();
        expect(await p.getByRole('link', { name: 'Bônus Capas' }).count()).toBeGreaterThan(0);
        await p.goto(`${base}/loja?q=etiquetas`);
        await p.getByText('1 produto').waitFor();
        ok(`[${label}] loja: nichos em abas, busca e contagem de produtos`);
        // página do produto (dados já no HTML, título do produto)
        await p.goto(`${base}/loja/p/pack-etiquetas`);
        await p.getByRole('heading', { name: 'Pack Etiquetas Escolares', level: 1 }).waitFor();
        expect(await p.title()).toContain('Pack Etiquetas Escolares');
        await p.getByText('Arquivos editáveis').waitFor();
        expect(await p.locator('meta[property="og:image"]').getAttribute('content')).toBe('https://img.test/s1.svg');
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/loja-produto-${label}.png`, fullPage: true });
        // compra pelo popup: sem sair da página
        await p.getByRole('button', { name: /^Comprar (agora|por)/ }).filter({ visible: true }).first().click();
        const sheet = p.getByRole('dialog', { name: 'Comprar' });
        await sheet.getByLabel('Nome completo').fill('Carla Souza');
        await sheet.getByLabel(/E-mail/).fill(`carla.loja.${label}@x.com`);
        await sheet.getByLabel('WhatsApp').fill('11966665555');
        await sheet.getByRole('button', { name: /Pagar .* com Pix/ }).click();
        await sheet.getByRole('button', { name: 'Copiar código Pix' }).waitFor();
        expect(p.url()).toContain('/loja/p/pack-etiquetas');
        if (process.env.SHOT_DIR) await p.screenshot({ path: `${process.env.SHOT_DIR}/loja-pix-${label}.png` });
        const cust = db.customers.find((c) => c.email === `carla.loja.${label}@x.com`)!;
        const o = db.orders.find((x) => x.customer_id === cust.id && x.tracking?.store === 'pack-etiquetas')!;
        expect(o.status).toBe('pending');
        await pay(o.id);
        await sheet.getByText('Pagamento aprovado!').waitFor({ timeout: 15_000 });
        await sheet.getByRole('button', { name: 'Continuar comprando' }).waitFor();
        ok(`[${label}] loja: popup gera o Pix na própria página e mostra "Pagamento aprovado" com o acesso`);
        expect(await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)).toBe(false);
        expect(errors).toEqual([]);
      } finally {
        await ctx.close();
      }
    }, 60_000);
  }
});
