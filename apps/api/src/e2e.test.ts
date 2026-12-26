/**
 * Venda de ponta a ponta com banco em memória, Woovi, Spedy e PayTracking falsos:
 * checkout → cotação com bump/cupom → Pix → webhook → pago (1 vez só) → entrega,
 * nota fiscal única, PayTracking → upsell → Pix vencido renovado em um toque.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createFakeClient, db } from './test/fakeSupabase.js';

vi.mock('@supabase/supabase-js', () => ({ createClient: () => createFakeClient() }));

// ---------- serviços externos falsos
const charges = new Map<string, { status: string; value: number; body?: any }>();
const spedyCalls: any[] = [];
const ptCalls: { event: string; body: any; headers: http.IncomingHttpHeaders }[] = [];
const waSent: { instance: string; body: any }[] = [];
let evoDown = false; // simula a Evolution fora do ar
const evoState: Record<string, string> = {}; // estado do WhatsApp por instância (padrão: conectado)
const evoCalls: string[] = [];
const waAudioSent: { instance: string; body: any }[] = []; // áudios enviados (mensagem de voz)
const waVideoSent: { instance: string; body: any }[] = [];
let waVideoFail = false;
const appCalls: any[] = [];
const evoHooks: Record<string, any> = {}; // webhook configurado em cada instância
let ptStatus = 200; // simula a PayTracking recusando (ex.: 403 por alguns minutos)
// Efí API de Cobranças simulada (cartão)
const efiCharges = new Map<string, { status: string; body: any; total: number }>();
const refundCalls: { gateway: string; id: string; body: any; idem?: string }[] = [];
let efiSeq = 9000;
const ptB: { event: string; body: any }[] = []; // PayTracking do produtor B (marketplace)
// Stripe simulada: sessões de pagamento, webhooks e pagamentos (PaymentIntent)
const stripeSessions = new Map<string, { form: URLSearchParams; status: string; payment_status: string; amount_total: number; currency: string; refunded?: boolean; disputed?: boolean; currency_conversion?: any }>();
const stripeHooks: { id: string; url: string; secret: string }[] = [];
const stripeIdem = new Map<string, string>();
// checkout transparente: cobranças diretas (PaymentIntent)
const stripeIntents = new Map<string, { form: URLSearchParams; status: string; amount_received: number; refunded?: boolean; disputed?: boolean; error?: string }>();
let stripeSeq = 0;
/** upsell de 1 clique: como o banco responde à cobrança no cartão guardado */
let stripeUpsellMode: 'ok' | '3ds' | 'decline' = 'ok';
const stripeRejectCurrencies = new Set<string>(); // simula a conta Stripe sem uma moeda (ex.: mxn)
// domínios cadastrados para Apple Pay / Google Pay (o 1º pedido de conferência ainda volta pendente)
const stripeDomains: Array<{ id: string; domain_name: string; checks: number }> = [];
const fake = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    const form = String(req.headers['content-type'] ?? '').includes('x-www-form-urlencoded') ? new URLSearchParams(b) : null;
    const body = b && !form ? JSON.parse(b) : null;
    const json = (s: number, v: unknown) => res.writeHead(s, { 'Content-Type': 'application/json' }).end(JSON.stringify(v));
    // Banco Central (PTAX) simulado: dólar 5,40 e euro 6,00 (boletim intermediário e de fechamento)
    if (req.url!.startsWith('/bcb/CotacaoMoedaPeriodo(')) {
      const code = decodeURIComponent(req.url!).match(/@moeda='([A-Z]{3})'/)?.[1];
      const close = code === 'USD' ? 5.4 : 6.0;
      return json(200, { value: [{ cotacaoVenda: close - 0.1, tipoBoletim: 'Abertura' }, { cotacaoVenda: close, tipoBoletim: 'Fechamento PTAX' }] });
    }
    // cotação das moedas locais simulada (open.er-api.com): 1 real = 3,4 pesos mexicanos = 170 pesos chilenos
    if (req.url!.startsWith('/fx')) return json(200, { result: 'success', base_code: 'BRL', rates: { BRL: 1, USD: 0.18, MXN: 3.4, CLP: 170 } });
    if (req.url!.startsWith('/stripe/v1/')) {
      if (req.headers.authorization !== 'Bearer sk_test_ChaveBoa1234567890') return json(401, { error: { message: 'Invalid API Key provided' } });
      const path = req.url!.slice('/stripe/v1'.length).split('?')[0];
      if (req.method === 'GET' && path === '/account') return json(200, { id: 'acct_123', country: 'BR', default_currency: 'brl', charges_enabled: true, settings: { dashboard: { display_name: 'Pacotes Premium' } } });
      if (req.method === 'GET' && path === '/webhook_endpoints') return json(200, { data: stripeHooks.map(({ secret: _s, ...h }) => h) });
      if (req.method === 'DELETE' && path.startsWith('/webhook_endpoints/')) {
        const i = stripeHooks.findIndex((h) => h.id === path.split('/').pop());
        if (i >= 0) stripeHooks.splice(i, 1);
        return json(200, { deleted: true });
      }
      if (req.method === 'POST' && path === '/webhook_endpoints') {
        const h = { id: `we_${++stripeSeq}`, url: form!.get('url')!, secret: `whsec_teste_${stripeSeq}` };
        stripeHooks.push(h);
        return json(200, { ...h, enabled_events: form!.getAll('enabled_events[0]') });
      }
      if (req.method === 'POST' && path === '/checkout/sessions') {
        const sc = form!.get('line_items[0][price_data][currency]') ?? '';
        if (stripeRejectCurrencies.has(sc)) return json(400, { error: { type: 'invalid_request_error', param: 'currency', message: `The currency provided (${sc}) is invalid. Payments with ${sc} are not supported for this account.` } });
        const idem = String(req.headers['idempotency-key'] ?? '');
        const id = stripeIdem.get(idem) ?? `cs_test_${++stripeSeq}`;
        stripeIdem.set(idem, id);
        if (!stripeSessions.has(id)) stripeSessions.set(id, { form: form!, status: 'open', payment_status: 'unpaid', amount_total: Number(form!.get('line_items[0][price_data][unit_amount]')), currency: form!.get('line_items[0][price_data][currency]')! });
        return json(200, { id, url: `https://stripe.test/pay/${id}`, expires_at: Number(form!.get('expires_at')) });
      }
      if (req.method === 'POST' && path === '/refunds') {
        refundCalls.push({ gateway: 'stripe', id: form!.get('payment_intent')!, body: Object.fromEntries(form!), idem: String(req.headers['idempotency-key'] ?? '') });
        return json(200, { id: 're_123', status: 'succeeded' });
      }
      const sm = path.match(/^\/checkout\/sessions\/([^/]+)$/);
      if (req.method === 'GET' && sm) {
        const s = stripeSessions.get(sm[1]);
        if (!s) return json(404, { error: { message: 'No such checkout.session' } });
        const meta = Object.fromEntries([...s.form.entries()].filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v]));
        return json(200, { id: sm[1], status: s.status, payment_status: s.payment_status, amount_total: s.amount_total, currency: s.currency, currency_conversion: s.currency_conversion ?? null, metadata: meta, payment_intent: { id: `pi_${sm[1]}`, latest_charge: { refunded: Boolean(s.refunded), disputed: Boolean(s.disputed), currency: s.currency, amount: s.amount_total } } });
      }
      if (req.method === 'GET' && path === '/payment_method_domains') {
        const name = new URL(req.url!, 'http://x').searchParams.get('domain_name');
        return json(200, { data: stripeDomains.filter((d) => d.domain_name === name).map((d) => ({ id: d.id, domain_name: d.domain_name })) });
      }
      if (req.method === 'POST' && path === '/payment_method_domains') {
        const d = { id: `pmd_${++stripeSeq}`, domain_name: form!.get('domain_name')!, checks: 0 };
        stripeDomains.push(d);
        return json(200, { id: d.id, domain_name: d.domain_name, enabled: true, apple_pay: { status: 'inactive', status_details: { error_message: 'domínio ainda em verificação' } }, google_pay: { status: 'active' } });
      }
      const vd = path.match(/^\/payment_method_domains\/(pmd_\d+)\/validate$/);
      if (req.method === 'POST' && vd) {
        const d = stripeDomains.find((x) => x.id === vd[1])!;
        d.checks++;
        return json(200, { id: d.id, domain_name: d.domain_name, enabled: true, apple_pay: { status: 'active' }, google_pay: { status: 'active' } });
      }
      if (req.method === 'POST' && path === '/customers') return json(200, { id: `cus_${++stripeSeq}`, email: form!.get('email') });
      if (req.method === 'POST' && path === '/payment_intents' && form!.get('confirm') === 'true') {
        // cobrança no cartão guardado (upsell de 1 clique)
        if (stripeUpsellMode === 'decline') return json(402, { error: { type: 'card_error', code: 'card_declined', decline_code: 'generic_decline', message: 'Your card was declined.' } });
        const idem = String(req.headers['idempotency-key'] ?? '');
        const id = stripeIdem.get(idem) ?? `pi_direct_${++stripeSeq}`;
        stripeIdem.set(idem, id);
        const ok = stripeUpsellMode === 'ok';
        if (!stripeIntents.has(id)) stripeIntents.set(id, { form: form!, status: ok ? 'succeeded' : 'requires_action', amount_received: ok ? Number(form!.get('amount')) : 0 });
        return json(200, { id, client_secret: `${id}_secret_abc`, status: stripeIntents.get(id)!.status });
      }
      if (req.method === 'POST' && path === '/payment_intents') {
        if (stripeRejectCurrencies.has(form!.get('currency') ?? '')) return json(400, { error: { type: 'invalid_request_error', param: 'currency', message: `Invalid currency: ${form!.get('currency')}` } });
        const idem = String(req.headers['idempotency-key'] ?? '');
        const id = stripeIdem.get(idem) ?? `pi_direct_${++stripeSeq}`;
        stripeIdem.set(idem, id);
        if (!stripeIntents.has(id)) stripeIntents.set(id, { form: form!, status: 'requires_payment_method', amount_received: 0 });
        return json(200, { id, client_secret: `${id}_secret_abc`, status: 'requires_payment_method' });
      }
      const pd = path.match(/^\/payment_intents\/(pi_direct_\d+)$/);
      if (req.method === 'GET' && pd && stripeIntents.has(pd[1])) {
        const p = stripeIntents.get(pd[1])!;
        const meta = Object.fromEntries([...p.form.entries()].filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v]));
        return json(200, { id: pd[1], status: p.status, customer: p.form.get('customer'), payment_method: p.form.get('customer') ? `pm_card_${pd[1]}` : null, amount: Number(p.form.get('amount')), amount_received: p.amount_received, currency: p.form.get('currency'), metadata: meta, last_payment_error: p.error ? { message: p.error } : null, latest_charge: { refunded: Boolean(p.refunded), disputed: Boolean(p.disputed), payment_method_details: { card: { country: 'ES' } } } });
      }
      const pm = path.match(/^\/payment_intents\/pi_(.+)$/);
      if (req.method === 'GET' && pm) {
        const s = stripeSessions.get(pm[1]);
        return s ? json(200, { id: `pi_${pm[1]}`, metadata: { order_id: s.form.get('payment_intent_data[metadata][order_id]') } }) : json(404, { error: { message: 'No such payment_intent' } });
      }
      return json(404, { error: { message: 'not found' } });
    }
    // API do Google Drive simulada: chave BOA funciona; RUIM é recusada; pasta PASTA123 tem 2 subpastas e 1 PDF
    if (req.url!.startsWith('/gdrive/')) {
      const u = new URL(req.url!, 'http://x');
      const key = u.searchParams.get('key');
      if (key !== 'AIzaChaveBoa_123') return json(400, { error: { message: 'API key not valid. Please pass a valid API key.' } });
      if (u.pathname === '/gdrive/files' && (u.searchParams.get('q') ?? '').includes("'PASTA1234567' in parents"))
        return json(200, { files: [{ id: 'SUB1aaaaaaaa', name: '01 Alfabetização', mimeType: 'application/vnd.google-apps.folder' }, { id: 'SUB2aaaaaaaa', name: '02 Matemática', mimeType: 'application/vnd.google-apps.folder' }, { id: 'ARQ1aaaaaaaa', name: 'Leia-me.pdf', mimeType: 'application/pdf' }] });
      return json(404, { error: { message: 'File not found' } });
    }
    // Google Drive simulado: arquivo compartilhado devolve o PDF; arquivo privado devolve a página de login (HTML)
    if (req.url!.startsWith('/drive/download')) {
      const id = new URL(req.url!, 'http://x').searchParams.get('id');
      if (id === 'ArquivoPublico123') return res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="Apostila.pdf"; filename*=UTF-8''Apostila%20Vogais.pdf` }).end(Buffer.from('%PDF-1.7\nconteudo de teste\n%%EOF'));
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Fazer login</html>');
    }
    if (req.method === 'POST' && req.url === '/woovi/api/v1/charge') {
      charges.set(body.correlationID, { status: 'ACTIVE', value: body.value, body });
      // cartão (type CREDIT_CARD): a Woovi não devolve brCode
      return json(200, { charge: { correlationID: body.correlationID, ...(body.type === 'CREDIT_CARD' ? {} : { brCode: `00020101PIX-${body.correlationID}`, qrCodeImage: 'https://x/qr.png' }), expiresDate: new Date(Date.now() + body.expiresIn * 1000).toISOString() } });
    }
    const wr = req.url!.match(/^\/woovi\/api\/v1\/charge\/([^/]+)\/refund$/);
    if (req.method === 'POST' && wr) {
      const id = decodeURIComponent(wr[1]);
      if (charges.get(id)?.status !== 'COMPLETED') return json(400, { error: 'Cobrança não está paga' });
      refundCalls.push({ gateway: 'woovi', id, body });
      return json(200, { refund: { status: 'IN_PROCESSING', value: charges.get(id)!.value, correlationID: body.correlationID, endToEndId: 'D123WOOVI', comment: body.comment } });
    }
    const sf = req.url!.match(/^\/woovi\/api\/v1\/charge\/([^/]+)\/card\/smartform$/);
    if (req.method === 'POST' && sf) return json(200, { checkoutUrl: `https://woovi.test/card/${sf[1]}` });
    if (req.method === 'GET' && req.url!.startsWith('/woovi/api/v1/charge/')) {
      const id = decodeURIComponent(req.url!.split('/').pop()!);
      const c = charges.get(id);
      return c ? json(200, { charge: { status: c.status, value: c.value } }) : json(404, { error: 'not found' });
    }
    if (req.url === '/spedy/service-invoices' && req.method === 'POST') {
      spedyCalls.push(body);
      return json(201, { id: `inv-${spedyCalls.length}`, status: 'enqueued' });
    }
    if (req.url!.startsWith('/evo/instance/connectionState/')) return json(200, { instance: { state: evoState[decodeURIComponent(req.url!.split('/').pop()!)] ?? 'open' } });
    if (req.url!.startsWith('/evo/instance/logout/') && req.method === 'DELETE') return evoCalls.push(`logout ${decodeURIComponent(req.url!.split('/').pop()!)}`), json(200, { status: 'SUCCESS' });
    if (req.url!.startsWith('/evo/instance/connect/')) {
      const u = new URL(req.url!, 'http://x');
      const name = decodeURIComponent(u.pathname.split('/').pop()!);
      evoCalls.push(`connect ${name}${u.searchParams.get('number') ? ` ${u.searchParams.get('number')}` : ''}`);
      if ((evoState[name] ?? 'open') === 'open') return json(200, { instance: { state: 'open' } });
      return json(200, { base64: 'data:image/png;base64,QRNOVO', pairingCode: u.searchParams.get('number') ? 'WZYX1234' : null, count: 1 });
    }
    if (req.url!.startsWith('/evo/message/sendWhatsAppAudio/')) {
      if (evoDown) return json(502, { error: 'bad gateway' });
      waAudioSent.push({ instance: decodeURIComponent(req.url!.split('/').pop()!), body });
      return json(201, { key: { id: 'a' } });
    }
    if (req.url === '/app-gerador') return appCalls.push(body), json(200, { status: 'liberado' });
    if (req.url!.startsWith('/evo/message/sendMedia/')) {
      if (evoDown || waVideoFail) return json(500, { error: 'falhou' });
      waVideoSent.push({ instance: decodeURIComponent(req.url!.split('/').pop()!), body });
      return json(201, { key: { id: 'v' } });
    }
    if (req.url!.startsWith('/evo/webhook/find/')) return json(200, evoHooks[decodeURIComponent(req.url!.split('/').pop()!)] ?? null);
    if (req.url!.startsWith('/evo/webhook/set/') && req.method === 'POST') return (evoHooks[decodeURIComponent(req.url!.split('/').pop()!)] = body.webhook), json(201, body.webhook);
    if (req.url!.startsWith('/evo/message/sendText/')) {
      if (evoDown) return json(502, { error: 'bad gateway' });
      waSent.push({ instance: decodeURIComponent(req.url!.split('/').pop()!), body });
      return json(201, { key: { id: 'x' } });
    }
    if (req.url === '/cob/v1/authorize' && req.method === 'POST') {
      return req.headers.authorization?.startsWith('Basic ') ? json(200, { access_token: 'efi-tok', expires_in: 600, token_type: 'Bearer' }) : json(401, { error_description: 'credenciais' });
    }
    if (req.url === '/cob/v1/charge/card' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer efi-tok') return json(401, {});
      const id = String(++efiSeq);
      const tok = String(body.payment_token);
      // Efí fora do ar: erro interno dela (500)
      if (tok.includes('efi500')) return json(500, { error_description: 'Não conseguimos completar sua requisição, entre em contato com o suporte' });
      const status = tok.includes('refuse') ? 'unpaid' : tok.includes('challenge') ? 'waiting' : 'approved';
      efiCharges.set(id, { status, body, total: body.items[0].value });
      return json(200, {
        installments: body.installments, installment_value: body.items[0].value, charge_id: Number(id), status, total: body.items[0].value,
        ...(status === 'unpaid' ? { refusal: { reason: 'G4 - Transação não autorizada.', retry: true } } : {}),
        ...(status === 'waiting' ? { tds_challenge: { form_data: { method: 'POST', action_url: 'https://acs.banco.test/3ds', creq: 'CREQ123', threeDSSessionData: 'SESS456' }, html_template: '<html></html>' } } : {}),
      });
    }
    const efiRef = req.url!.match(/^\/cob\/v1\/charge\/card\/(\d+)\/refund$/);
    if (efiRef && req.method === 'POST') {
      refundCalls.push({ gateway: 'efi-card', id: efiRef[1], body });
      return json(200, { code: 200, data: 'Reembolso em processamento' });
    }
    const efiGet = req.url!.match(/^\/cob\/v1\/charge\/(\d+)$/);
    if (efiGet && req.method === 'GET') {
      const c = efiCharges.get(efiGet[1]);
      return c ? json(200, { code: 200, data: { charge_id: Number(efiGet[1]), total: c.total, status: c.status } }) : json(404, { detail: 'not found' });
    }
    const efiNotif = req.url!.match(/^\/cob\/v1\/notification\/([\w-]+)$/);
    if (efiNotif && req.method === 'GET') {
      const id = efiNotif[1].replace('notif-', '');
      const c = efiCharges.get(id);
      return c ? json(200, { code: 200, data: [{ identifiers: { charge_id: Number(id) }, status: { current: 'new' } }, { identifiers: { charge_id: Number(id) }, status: { current: c.status } }] }) : json(404, { detail: 'token inválido' });
    }
    if (req.url === '/paytracking-b') {
      ptB.push({ event: body?.event, body });
      return json(200, { ok: true });
    }
    if (req.url === '/paytracking') {
      if (ptStatus !== 200) return json(ptStatus, { error: 'forbidden' });
      ptCalls.push({ event: body?.event, body, headers: req.headers });
      return json(200, { ok: true });
    }
    json(404, {});
  });
});

let base = '';
let ext = '';
let server: http.Server;
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', 'User-Agent': 'e2e-test', 'X-Forwarded-For': '187.10.20.30' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const settle = () => new Promise((r) => setTimeout(r, 150));

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  ext = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    PUBLIC_URL: 'https://checkout.loja.com',
    SUPABASE_URL: 'https://fake.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-key-test-key-test-key',
    WOOVI_API_URL: `${ext}/woovi`,
    STRIPE_API_URL: `${ext}/stripe/v1`,
    BCB_API_URL: `${ext}/bcb`,
    FX_API_URL: `${ext}/fx`,
    JOBS_ENABLED: 'false',
  });

  // ---------- dados da loja
  const now = new Date().toISOString();
  db.settings = [
    { key: 'gateways', value: { woovi: { appId: 'APP-ID-TESTE' } } },
    { key: 'invoices', value: { enabled: true, type: 'service', apiKey: 'spedy-key', apiUrl: `${ext}/spedy`, deductCents: 50 } },
    { key: 'whatsapp', value: { enabled: true, apiUrl: `${ext}/evo`, instances: [{ name: 'checkout1', token: 't1', active: true }, { name: 'checkout2', token: 't2', active: true }], approved: { enabled: true }, recovery: { enabled: true, firstMinutes: 20, secondMinutes: 180, thirdMinutes: 720, includePix: true } } },
    { key: 'webhooks', value: { items: [{ id: 'w1', name: 'PayTracking', preset: 'paytracking', url: `${ext}/paytracking`, token: 'tok', secret: 'seg', events: ['sale.pending', 'sale.approved', 'sale.canceled'], active: true, created_at: now }] } },
  ];
  db.products = [
    { id: '00000000-0000-4000-8000-000000000001', number: 1001, name: 'Pack Etiquetas', price_cents: 1999, active: true, delivery_type: 'link', delivery_url: 'https://drive.google.com/main', created_at: now },
    { id: '00000000-0000-4000-8000-000000000002', number: 1002, name: 'Bônus Capas', price_cents: 990, active: true, delivery_type: 'link', delivery_url: 'https://drive.google.com/bump', created_at: now },
    { id: '00000000-0000-4000-8000-000000000003', number: 1003, name: 'Kit Convites', price_cents: 2990, active: true, delivery_type: 'link', delivery_url: 'https://drive.google.com/up', created_at: now },
  ];
  db.checkouts = [{ id: '00000000-0000-4000-8000-0000000000c1', product_id: '00000000-0000-4000-8000-000000000001', slug: '8931442', name: 'Checkout', price_cents: 1999, active: true, provider: 'woovi', pix_expires_minutes: 30, theme: {}, fields: { phone: true, document: false }, tracking: {}, created_at: now }];
  db.order_bumps = [{ id: '00000000-0000-4000-8000-0000000000b1', product_id: '00000000-0000-4000-8000-000000000002', title: 'Leve também: Bônus Capas', price_cents: 990, compare_at_cents: 1990, active: true, created_at: now }];
  db.checkout_bumps = [{ checkout_id: '00000000-0000-4000-8000-0000000000c1', bump_id: '00000000-0000-4000-8000-0000000000b1', sort: 0 }];
  db.coupons = [{ id: '00000000-0000-4000-8000-0000000000aa', code: 'DEZ', type: 'percent', value: 10, used_count: 0, min_cents: 0, active: true, created_at: now }];
  db.upsells = [{ id: '00000000-0000-4000-8000-0000000000dd', product_id: '00000000-0000-4000-8000-000000000001', offer_product_id: '00000000-0000-4000-8000-000000000003', title: null, price_cents: 790, compare_at_cents: 2990, active: true, created_at: now }];

  const { createApp } = await import('./app.js');
  const { refreshGateways } = await import('./services/gateways.js');
  await refreshGateways(true);
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server?.close();
  fake.close();
});

describe('venda completa', () => {
  let token = '';
  let orderId = '';

  it('abre o checkout com o order bump', async () => {
    const r = await api('GET', '/api/public/checkouts/8931442');
    expect(r.status).toBe(200);
    expect(r.body.product.name).toBe('Pack Etiquetas');
    expect(r.body.bumps).toHaveLength(1);
  });

  it('cota com bump e cupom', async () => {
    const r = await api('POST', '/api/public/checkouts/8931442/quote', { bump_ids: ['00000000-0000-4000-8000-0000000000b1'], coupon_code: 'dez' });
    expect(r.status).toBe(200);
    expect(r.body.subtotal_cents).toBe(2989);
    expect(r.body.total_cents).toBe(2989 - Math.round(2989 * 0.1));
  });

  it('gera o Pix com QR Code local e devolve a página do pedido pronta', async () => {
    const r = await api('POST', '/api/public/orders', {
      checkout_slug: '8931442',
      customer: { name: 'maria souza', email: 'Maria@X.com', phone: '(11) 98888-7777' },
      bump_ids: ['00000000-0000-4000-8000-0000000000b1'],
      coupon_code: 'DEZ',
      tracking: { utm_source: 'FB', fbclid: 'IwAR0', fbp: 'fb.1.1700000000000.123456789', external_id: 'visitante-1', initiate_checkout_event_id: 'ic_1', add_payment_info_event_id: 'api_1', purchase_event_id: 'purchase_1', geo_city: 'Hackeado' },
    });
    expect(r.status).toBe(201);
    token = r.body.token;
    expect(token).toMatch(/^[a-f0-9]{48}$/);
    expect(r.body.order.pix_code).toMatch(/^00020101PIX-/);
    expect(r.body.order.pix_qr_image).toMatch(/^data:image\/png;base64,/);
    expect(r.body.order.total_cents).toBe(2690);
    expect(r.body.order.external_id).toBe('visitante-1');
    const o = db.orders.find((x) => x.public_token === token)!;
    orderId = o.id;
    expect(o.ip).toBe('187.10.20.30');
    expect(o.tracking.geo_city).toBe('Sao Caetano do Sul'); // geo só vem do servidor (o "Hackeado" do navegador é ignorado)
    expect(db.order_items.filter((i) => i.order_id === o.id)).toHaveLength(2);
    expect(charges.get(o.id)?.value).toBe(2690);
    // validade real do Pix: 2 horas (padrão de Integrações), não os 15 min do cronômetro da página
    const ttl = (new Date(o.expires_at).getTime() - Date.now()) / 60000;
    expect(ttl).toBeGreaterThan(118);
    expect(ttl).toBeLessThanOrEqual(120);
  });

  it('envia sale.pending à PayTracking com o ID de 7 dígitos e telefone com 55', async () => {
    await settle();
    const p = ptCalls.find((c) => c.event === 'sale.pending')!;
    expect(p).toBeTruthy();
    expect(p.body.product_id).toMatch(/^\d{7}$/);
    expect(p.body.customer.phone).toBe('5511988887777');
    expect(p.body.customer.email).toBe('maria@x.com');
    expect(p.body.tracking.event_id).toBe('ic_1');
    expect(p.headers['x-paytrack-signature']).toMatch(/^sha256=/);
    expect(p.headers.authorization).toBe('Bearer tok');
  });

  it('pedido pendente mostra o Pix; antes de pagar não há entrega', async () => {
    const r = await api('GET', `/api/public/orders/${token}`);
    expect(r.body.status).toBe('pending');
    expect(r.body.pix_code).toBeTruthy();
    expect(r.body.delivery).toEqual([]);
  });

  it('webhook falso (gateway ainda ACTIVE) NÃO aprova', async () => {
    await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: orderId } });
    await settle();
    expect(db.orders.find((x) => x.id === orderId)!.status).toBe('pending');
    expect(db.invoices ?? []).toHaveLength(0);
  });

  it('pagamento confirmado no gateway aprova, emite UMA nota e manda sale.approved', async () => {
    charges.get(orderId)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: orderId } });
    await settle();
    await settle();
    const o = db.orders.find((x) => x.id === orderId)!;
    expect(o.status).toBe('paid');
    expect(db.coupons[0].used_count).toBe(1);
    expect(spedyCalls).toHaveLength(1);
    expect(spedyCalls[0].amount).toBe(26.4); // 26,90 − 0,50
    expect(spedyCalls[0].description).toContain('Pack Etiquetas + Leve também: Bônus Capas');
    expect(spedyCalls[0].integrationId).toBe(orderId);
    expect(db.invoices.filter((i) => i.order_id === orderId)).toHaveLength(1);
    const ap = ptCalls.filter((c) => c.event === 'sale.approved');
    expect(ap).toHaveLength(1);
    expect(ap[0].body.tracking.event_id).toBe('purchase_1');
    expect(ap[0].body.product_ids).toHaveLength(2);
  });

  it('webhook repetido não duplica nota, evento nem contagem do cupom', async () => {
    await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: orderId } });
    await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: orderId } });
    await settle();
    expect(spedyCalls).toHaveLength(1);
    expect(ptCalls.filter((c) => c.event === 'sale.approved')).toHaveLength(1);
    expect(db.coupons[0].used_count).toBe(1);
    expect(db.events.filter((e) => e.order_id === orderId && e.type === 'purchase')).toHaveLength(1);
  });

  it('WhatsApp de entrega sai com o nome do cliente e os links do Drive', async () => {
    await new Promise((r) => setTimeout(r, 4000)); // o envio tem pausa natural
    const m = waSent.find((w) => w.body?.number?.startsWith('5511988887777') || w.body?.number?.startsWith('551188887777'));
    expect(m).toBeTruthy();
    const text = m!.body.text ?? m!.body.textMessage?.text;
    expect(text).toContain('Maria');
    expect(text).toContain('https://drive.google.com/main');
    expect(text).toContain('https://drive.google.com/bump');
  }, 10_000);

  it('página do pedido pago: sem Pix, com entrega de cada produto e oferta de upsell', async () => {
    const r = await api('GET', `/api/public/orders/${token}`);
    expect(r.body.status).toBe('paid');
    expect(r.body.pix_code).toBeNull();
    expect(r.body.delivery.map((d: any) => d.url)).toEqual(['https://drive.google.com/main', 'https://drive.google.com/bump']);
    expect(r.body.upsell).toMatchObject({ title: 'Kit Convites', price_cents: 790 });
  });

  it('funil: recusou o upsell → aparece o downsell (oferta menor); recusou o downsell → volta a oferta original (escondida no navegador)', async () => {
    db.funnels = [{ id: '00000000-0000-4000-8000-0000000000f1', product_id: '00000000-0000-4000-8000-000000000001', active: true, steps: { downsell: { active: true, offer_product_id: '00000000-0000-4000-8000-000000000003', price_cents: 490, compare_at_cents: 790, title: 'Kit Convites Básico', headline: 'Espera!', description: '', image_url: null, cta_text: 'Quero' } }, created_at: new Date().toISOString() }];
    try {
      await api('POST', `/api/public/orders/${token}/upsell/decline`);
      const r1 = await api('GET', `/api/public/orders/${token}`);
      expect(r1.body.upsell).toMatchObject({ title: 'Kit Convites Básico', price_cents: 490, compare_at_cents: 790, page_slug: null });
      expect(r1.body.upsell.id).toMatch(/^down-/);
      await api('POST', `/api/public/orders/${token}/upsell/decline`, { offer_id: r1.body.upsell.id });
      const r2 = await api('GET', `/api/public/orders/${token}`);
      expect(r2.body.upsell).toMatchObject({ id: '00000000-0000-4000-8000-0000000000dd', price_cents: 790 });
    } finally {
      db.funnels = [];
      db.events = db.events.filter((e) => !(e.order_id === orderId && /^(upsell|downsell)_declined$/.test(e.type)));
    }
  });

  it('sequência de upsells: oferta 1 → comprou → próxima (pula produto que já tem) → recusou → acabou', async () => {
    const P4 = '00000000-0000-4000-8000-0000000000a4';
    db.products.push({ id: P4, number: 1004, name: 'Planner', price_cents: 1990, active: true, delivery_type: 'link', delivery_url: 'https://drive.google.com/planner', created_at: new Date().toISOString() });
    const offer = (pid: string, price: number) => ({ active: true, offer_product_id: pid, price_cents: price, compare_at_cents: null, headline: 'Espere!', title: '', description: '', image_url: null, cta_text: 'Quero' });
    // oferta 2 = Bônus Capas, que a pessoa já levou no order bump: é pulada
    db.settings.push({ key: 'funnel_sequence', value: { enabled: true, offers: [offer('00000000-0000-4000-8000-000000000003', 990), offer('00000000-0000-4000-8000-000000000002', 490), offer(P4, 1290)] } });
    const fn = await import('./services/funnels.js');
    fn.resetSequenceCache();
    const before = db.orders.length;
    const spedyBefore = spedyCalls.length;
    try {
      // ligada: substitui o upsell do produto
      const r1 = await api('GET', `/api/public/orders/${token}`);
      expect(r1.body.upsell).toMatchObject({ id: 'seq-0', title: 'Kit Convites', price_cents: 990, page_slug: null });
      // comprou a oferta 1: Pix só dela, ligado ao pedido original
      const acc = await api('POST', `/api/public/orders/${token}/upsell`);
      expect(acc.status).toBe(200);
      const u1 = db.orders.find((o) => o.public_token === acc.body.token)!;
      expect(u1.tracking).toMatchObject({ upsell_of: orderId, seq_step: '0' });
      expect(u1.total_cents).toBe(990);
      expect((await api('GET', `/api/public/orders/${u1.public_token}`)).body.upsell).toBeNull(); // Pix aberto: ainda sem oferta
      // pagou: a página do upsell mostra a próxima (oferta 2 pulada, já tem o produto)
      charges.get(u1.id)!.status = 'COMPLETED';
      await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: u1.id } });
      await settle();
      expect(u1.status).toBe('paid');
      const r2 = await api('GET', `/api/public/orders/${u1.public_token}`);
      expect(r2.body.upsell).toMatchObject({ id: 'seq-2', title: 'Planner', price_cents: 1290 });
      // recusou a última: acabou (na página do upsell e na do pedido original)
      expect((await api('POST', `/api/public/orders/${u1.public_token}/upsell/decline`, { offer_id: 'seq-2' })).status).toBe(204);
      expect(db.events.some((e) => e.order_id === orderId && e.type === 'seq_declined' && e.data.step === 2)).toBe(true);
      expect((await api('GET', `/api/public/orders/${u1.public_token}`)).body.upsell).toBeNull();
      expect((await api('GET', `/api/public/orders/${token}`)).body.upsell).toBeNull();
      // desligada: volta o funil antigo (nada de "seq-")
      db.settings.find((x) => x.key === 'funnel_sequence')!.value.enabled = false;
      fn.resetSequenceCache();
      expect(String((await api('GET', `/api/public/orders/${token}`)).body.upsell?.id ?? '')).not.toMatch(/^seq-/);
    } finally {
      const added = db.orders.slice(before).map((o) => o.id);
      db.orders = db.orders.filter((o) => !added.includes(o.id));
      db.order_items = (db.order_items ?? []).filter((i: any) => !added.includes(i.order_id));
      db.events = db.events.filter((e) => !(added.includes(e.order_id) || (e.order_id === orderId && e.type === 'seq_declined')));
      db.products = db.products.filter((x) => x.id !== P4);
      db.settings = db.settings.filter((x) => x.key !== 'funnel_sequence');
      fn.resetSequenceCache();
      fn.resetDefaultFunnelCache(); // o teste com a sequência desligada leu o funil padrão: não vaza o cache
      spedyCalls.splice(spedyBefore); // nota do upsell pago neste teste
    }
  });

  it('upsell 1, 2 e 3 no card do produto: recusou o 1 → vem o 2 (produto próprio vence a sequência geral)', async () => {
    const P4 = '00000000-0000-4000-8000-0000000000a4';
    db.products.push({ id: P4, number: 1004, name: 'Planner', price_cents: 1990, active: true, delivery_type: 'link', delivery_url: 'https://drive.google.com/planner', created_at: new Date().toISOString() });
    const fn = await import('./services/funnels.js');
    try {
      await fn.saveProductSeqOffer('00000000-0000-4000-8000-000000000001', 2, { active: true, offer_product_id: P4, price_cents: 1290, headline: 'Mais uma!' });
      expect((await fn.listProductSeqs())[0]).toMatchObject({ product_id: '00000000-0000-4000-8000-000000000001' });
      const r1 = await api('GET', `/api/public/orders/${token}`);
      expect(r1.body.upsell).toMatchObject({ id: 'seq-0', title: 'Kit Convites', price_cents: 790 }); // upsell 1 = o upsell do produto
      await api('POST', `/api/public/orders/${token}/upsell/decline`, { offer_id: 'seq-0' });
      const r2 = await api('GET', `/api/public/orders/${token}`);
      expect(r2.body.upsell).toMatchObject({ id: 'seq-1', title: 'Planner', price_cents: 1290, headline: 'Mais uma!' });
      await api('POST', `/api/public/orders/${token}/upsell/decline`, { offer_id: 'seq-1' });
      expect((await api('GET', `/api/public/orders/${token}`)).body.upsell).toBeNull(); // upsell 3 vazio: acabou
      // tirou o upsell 2: volta o upsell antigo do produto
      await fn.saveProductSeqOffer('00000000-0000-4000-8000-000000000001', 2, null);
      expect(String((await api('GET', `/api/public/orders/${token}`)).body.upsell?.id ?? '')).not.toMatch(/^seq-/);
    } finally {
      db.funnels = [];
      db.products = db.products.filter((x) => x.id !== P4);
      db.events = db.events.filter((e) => !(e.order_id === orderId && /^(seq|upsell|downsell)_declined$/.test(e.type)));
      fn.resetDefaultFunnelCache();
    }
  });

  it('como no produto 1002: upsell 1 (popup) + downsell + upsell 2 → recusou o 1, vem o 2 (não o downsell)', async () => {
    const P4 = '00000000-0000-4000-8000-0000000000a4';
    db.products.push({ id: P4, number: 1004, name: 'Planner', price_cents: 1990, active: true, delivery_type: 'link', delivery_url: 'https://drive.google.com/planner', created_at: new Date().toISOString() });
    const down = { active: true, offer_product_id: '00000000-0000-4000-8000-000000000002', price_cents: 490, compare_at_cents: 2900, headline: 'Espera!', title: '', description: '', image_url: null, cta_text: 'Quero aproveitar' };
    db.funnels = [{ id: 'f-1002', product_id: '00000000-0000-4000-8000-000000000001', active: true, steps: { downsell: down }, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }];
    const fn = await import('./services/funnels.js');
    fn.resetDefaultFunnelCache();
    try {
      await fn.saveProductSeqOffer('00000000-0000-4000-8000-000000000001', 2, { active: true, offer_product_id: P4, price_cents: 1290, headline: 'Mais uma!' });
      expect(db.funnels[0].steps.downsell).toBeTruthy(); // o downsell continua guardado
      const r1 = await api('GET', `/api/public/orders/${token}`);
      expect(r1.body.upsell).toMatchObject({ id: 'seq-0', title: 'Kit Convites' });
      await api('POST', `/api/public/orders/${token}/upsell/decline`, { offer_id: r1.body.upsell.id });
      const r2 = await api('GET', `/api/public/orders/${token}`);
      expect(r2.body.upsell).toMatchObject({ id: 'seq-1', title: 'Planner', price_cents: 1290 });
      await api('POST', `/api/public/orders/${token}/upsell/decline`, { offer_id: r2.body.upsell.id });
      expect((await api('GET', `/api/public/orders/${token}`)).body.upsell).toBeNull();
    } finally {
      db.funnels = [];
      db.products = db.products.filter((x) => x.id !== P4);
      db.events = db.events.filter((e) => !(e.order_id === orderId && /^(seq|upsell|downsell)_declined$/.test(e.type)));
      fn.resetDefaultFunnelCache();
    }
  });

  it('funil padrão: produto sem upsell próprio vai para a página de vendas escolhida; no "Não, obrigado", o downsell padrão', async () => {
    const up = db.upsells[0];
    up.active = false; // sem upsell próprio
    db.checkouts.push({ id: '00000000-0000-4000-8000-0000000000c9', product_id: '00000000-0000-4000-8000-000000000003', slug: 'kitconv99', name: 'Kit', price_cents: 990, active: true, provider: 'woovi', pix_expires_minutes: 30, theme: {}, fields: { phone: true }, tracking: {}, created_at: new Date().toISOString() });
    db.upsell_pages = [...(db.upsell_pages ?? []), { id: '00000000-0000-4000-8000-0000000000e9', slug: 'kit-990', checkout_id: '00000000-0000-4000-8000-0000000000c9', title: 'Kit', headline: 'Kit', cta_text: 'Quero', bullets: [], button_delay_seconds: 0, active: true, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }];
    db.settings.push({ key: 'funnel_default', value: { enabled: true, upsell_page_slug: 'kit-990', downsell: { active: true, offer_product_id: '00000000-0000-4000-8000-000000000002', price_cents: 490, compare_at_cents: null, headline: 'Espera!', title: 'Bônus Capas', description: '', image_url: null, cta_text: 'Quero' } } });
    try {
      const r1 = await api('GET', `/api/public/orders/${token}`);
      expect(r1.body.upsell).toMatchObject({ id: 'page-kit-990', page_slug: 'kit-990', price_cents: 990 });
      await api('POST', `/api/public/orders/${token}/upsell/decline`); // voltou da página pelo "Não, obrigado"
      const r2 = await api('GET', `/api/public/orders/${token}`);
      expect(r2.body.upsell).toMatchObject({ id: 'down-padrao', title: 'Bônus Capas', price_cents: 490, page_slug: null });
    } finally {
      up.active = true;
      db.checkouts = db.checkouts.filter((c) => c.id !== '00000000-0000-4000-8000-0000000000c9');
      db.upsell_pages = db.upsell_pages.filter((p) => p.slug !== 'kit-990');
      db.settings = db.settings.filter((x) => x.key !== 'funnel_default');
      db.events = db.events.filter((e) => !(e.order_id === orderId && /^(upsell|downsell)_declined$/.test(e.type)));
      (await import('./services/funnels.js')).resetDefaultFunnelCache(); // o cache do funil padrão não vaza para os próximos testes
    }
  });

  it('funil: upsell escolhido para o produto principal monta a página /oferta/up-<código> e a compra vai para ela', async () => {
    const before = { ...db.upsells[0] };
    const { saveProductUpsell, removeProductUpsell } = await import('./services/funnels.js');
    try {
      const r = await saveProductUpsell('00000000-0000-4000-8000-000000000001', { product_id: '00000000-0000-4000-8000-000000000003', price_cents: 990, headline: 'Espera!', bullets: ['Acesso na hora'] });
      expect(r.slug).toBe('up-1001');
      const page = db.upsell_pages.find((x) => x.slug === 'up-1001')!;
      expect(page).toMatchObject({ headline: 'Espera!', active: true });
      expect(db.checkouts.find((c) => c.id === page.checkout_id)).toMatchObject({ product_id: '00000000-0000-4000-8000-000000000003', price_cents: 990 });
      const o = await api('GET', `/api/public/orders/${token}`);
      expect(o.body.upsell).toMatchObject({ page_slug: 'up-1001', price_cents: 990 });
      await expect(saveProductUpsell('00000000-0000-4000-8000-000000000001', { product_id: '00000000-0000-4000-8000-000000000001', price_cents: 990 })).rejects.toThrow(/diferente/);
      await removeProductUpsell('00000000-0000-4000-8000-000000000001');
      expect(db.upsells.find((u) => u.product_id === '00000000-0000-4000-8000-000000000001')).toBeUndefined();
    } finally {
      db.upsells = [before];
      const pg = db.upsell_pages.find((x) => x.slug === 'up-1001');
      db.upsell_pages = db.upsell_pages.filter((x) => x.slug !== 'up-1001');
      db.checkouts = db.checkouts.filter((c) => c.id !== pg?.checkout_id);
      (await import('./services/orders.js')).clearCheckoutCache();
    }
  });

  it('cupom de saída em todos os checkouts: um botão liga; o código vale só pelo popup', async () => {
    db.settings.push({ key: 'exit_offer_all', value: { enabled: true, percent: 10, title: 'Espera!', text: 'Cupom', minutes: 15 } });
    const ex = await import('./services/exitOffer.js');
    ex.resetExitOfferAllCache();
    (await import('./services/orders.js')).clearCheckoutCache();
    try {
      const ck = await api('GET', '/api/public/checkouts/8931442');
      expect(ck.body.exit_offer).toMatchObject({ percent: 10 });
      const code = await api('POST', '/api/public/checkouts/8931442/exit-offer', {});
      expect(code.body.code).toMatch(/^SAIDA-/);
      const q = await api('POST', '/api/public/checkouts/8931442/quote', { bump_ids: [], coupon_code: code.body.code });
      expect(q.body.discount_cents).toBe(200); // 10% de R$ 19,99
      const bad = await api('POST', '/api/public/checkouts/8931442/quote', { bump_ids: [], coupon_code: 'SAIDA-ZZZZZZ-ABCDEF1234' });
      expect(bad.body.discount_cents).toBe(0);
    } finally {
      db.settings = db.settings.filter((x) => x.key !== 'exit_offer_all');
      ex.resetExitOfferAllCache();
    }
  });

  it('funil por e-mail: 3 h depois manda o upsell, 24 h depois o downsell; não repete e respeita o horário', async () => {
    const o = db.orders.find((x) => x.id === orderId)!;
    const oldPaid = o.paid_at;
    const noon = Date.UTC(2027, 0, 15, 15, 0, 0); // 12h em Brasília (longe dos outros pedidos do teste)
    o.paid_at = new Date(noon - 4 * 3600_000).toISOString();
    db.settings.push({ key: 'funnel_emails', value: { enabled: true } });
    db.funnels = [{ id: '00000000-0000-4000-8000-0000000000f2', product_id: '00000000-0000-4000-8000-000000000001', active: true, steps: { downsell: { active: true, offer_product_id: '00000000-0000-4000-8000-000000000003', price_cents: 490, compare_at_cents: null, title: 'Kit Convites Básico', headline: 'x', description: '', image_url: null, cta_text: 'Quero' } }, created_at: new Date().toISOString() }];
    const fe = await import('./services/funnelEmails.js');
    try {
      expect(await fe.sendFunnelEmails(Date.UTC(2027, 0, 15, 3, 0, 0))).toBe(0); // meia-noite em Brasília: não envia
      const prov = (o as any).provider;
      (o as any).provider = 'stripe'; // compra internacional: o funil (português, Pix) não vai
      expect(await fe.sendFunnelEmails(noon)).toBe(0);
      (o as any).provider = prov;
      expect(await fe.sendFunnelEmails(noon)).toBe(1); // só o upsell (3 h) venceu
      expect(await fe.sendFunnelEmails(noon)).toBe(0); // não repete
      expect(await fe.sendFunnelEmails(noon + 24 * 3600_000)).toBe(1); // 28 h depois: o downsell
      expect(db.events.filter((e) => e.type === 'funnel_email' && e.order_id === orderId).map((e) => e.data.step)).toEqual(['upsell', 'downsell']);
      expect(db.events.some((e) => e.order_id === orderId && e.type === 'upsell_declined')).toBe(true); // o link do e-mail abre o downsell
      expect(db.integration_logs.filter((l) => l.event === 'funnel_upsell' || l.event === 'funnel_downsell').length).toBe(2);
    } finally {
      o.paid_at = oldPaid;
      db.settings = db.settings.filter((x) => x.key !== 'funnel_emails');
      db.funnels = [];
      db.events = db.events.filter((e) => !(e.order_id === orderId && (e.type === 'funnel_email' || /^(upsell|downsell)_declined$/.test(e.type))));
    }
  });

  let upToken = '';
  it('upsell aceito gera Pix só do adicional; clicar de novo não duplica', async () => {
    const r = await api('POST', `/api/public/orders/${token}/upsell`);
    expect(r.status).toBe(200);
    upToken = r.body.token;
    expect(upToken).not.toBe(token);
    expect(r.body.order.total_cents).toBe(790);
    expect(r.body.order.items).toMatchObject([{ kind: 'main', name: 'Kit Convites', price_cents: 790 }]);
    expect(r.body.order.upsell).toBeNull();
    const again = await api('POST', `/api/public/orders/${token}/upsell`);
    expect(again.body.token).toBe(upToken);
    const up = db.orders.find((x) => x.public_token === upToken)!;
    expect(up.tracking.upsell_of).toBe(orderId);
    expect(up.tracking.purchase_event_id).not.toBe('purchase_1');
  });

  it('upsell pago entrega o produto oferecido e tira a oferta do pedido original', async () => {
    const up = db.orders.find((x) => x.public_token === upToken)!;
    charges.get(up.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { charge: { correlationID: up.id } });
    await settle();
    const r = await api('GET', `/api/public/orders/${upToken}`);
    expect(r.body.status).toBe('paid');
    expect(r.body.delivery[0].url).toBe('https://drive.google.com/up');
    expect(spedyCalls).toHaveLength(2); // nota própria para a venda do upsell
    const orig = await api('GET', `/api/public/orders/${token}`);
    expect(orig.body.upsell).toBeNull();
  });
});

describe('recuperação pelo WhatsApp', () => {
  it('3 lembretes (20 min, 3 h, 12 h — o 3º é o último), link curto do Pix e copia e cola; nunca um 4º', async () => {
    const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Carla Dias', email: 'carla@x.com', phone: '11933332222' }, bump_ids: [], tracking: {} });
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    o.created_at = new Date(Date.now() - 25 * 60_000).toISOString();
    const { sendWhatsAppRecoveries } = await import('./services/whatsapp.js');
    const before = waSent.length;
    await sendWhatsAppRecoveries();
    const all = waSent.slice(before).filter((w) => String(w.body?.number ?? '').includes('33332222'));
    // 2 mensagens do MESMO número: o lembrete e, em seguida, só o código Pix (fácil de copiar)
    expect(all).toHaveLength(2);
    expect(all[1].body.text).toBe(o.pix_code);
    expect(all[1].instance).toBe(all[0].instance);
    const msgs = all.slice(0, 1);
    const text = msgs[0].body.text ?? msgs[0].body.textMessage?.text;
    // link curto e exclusivo (ex.: https://checkout.loja.com/r/aZ3kQg8) em vez do token de 48 caracteres
    const short = text.match(/https:\/\/checkout\.loja\.com\/r\/([0-9A-Za-z]+)/);
    expect(short).toBeTruthy();
    expect(short![1].length).toBeLessThanOrEqual(9);
    expect(text).not.toContain(r.body.token);
    expect(text).not.toContain('utm_');
    // ao abrir, leva para o Pix desta venda com a origem registrada
    const go = await fetch(`${base}/r/${short![1]}`, { redirect: 'manual' });
    expect(go.status).toBe(302);
    expect(go.headers.get('location')).toBe(`/pedido/${r.body.token}?utm_source=whatsapp&utm_medium=recovery`);
    expect(text).not.toContain(o.pix_code);
    expect(text).toContain('*Pack Etiquetas*'); // nome do produto no lembrete
    expect(text).toMatch(/Carla/);
    await sendWhatsAppRecoveries();
    // só os lembretes (sem as mensagens que levam apenas o código Pix)
    const mine = () => waSent.slice(before).filter((w) => String(w.body?.number ?? '').includes('33332222') && w.body.text !== o.pix_code);
    expect(mine()).toHaveLength(1); // ainda não deu o tempo do 2º
    // os lembretes seguintes contam do anterior: 2º = 3 h − 20 min depois do 1º
    const ago = (min: number) => db.events.filter((e) => e.type === 'wa_recovery' && e.order_id === o.id).forEach((e) => (e.created_at = new Date(Date.now() - min * 60_000).toISOString()));
    ago(150);
    await sendWhatsAppRecoveries();
    expect(mine()).toHaveLength(1); // 2h30 desde o 1º: ainda não
    ago(165);
    await sendWhatsAppRecoveries();
    expect(mine()).toHaveLength(2);
    const second = mine()[1].body.text ?? mine()[1].body.textMessage?.text;
    expect(second).not.toMatch(/último/i);
    ago(545); // 3º = 12 h − 3 h depois do 2º
    await sendWhatsAppRecoveries();
    expect(mine()).toHaveLength(3);
    const third = mine()[2].body.text ?? mine()[2].body.textMessage?.text;
    expect(third).toMatch(/SAIR/);
    ago(40 * 60);
    await sendWhatsAppRecoveries();
    expect(mine()).toHaveLength(3); // nunca um 4º
  }, 15_000);
});

describe('Pix substituído e pago mesmo assim', () => {
  it('pedido cancelado (Pix trocado) que recebe o pagamento é reaberto, pago e entregue', async () => {
    const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Davi Reis', email: 'davi@x.com', phone: '11944443333' }, bump_ids: [], tracking: {} });
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    o.status = 'canceled';
    o.error = 'Substituído pelo pedido 9999999';
    charges.get(o.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o.id } });
    await settle();
    expect(o.status).toBe('paid');
    const pub = await api('GET', `/api/public/orders/${r.body.token}`);
    expect(pub.body.delivery.length).toBeGreaterThan(0);
  });
});

describe('recuperação independente do WhatsApp', () => {
  it('Evolution fora do ar: o lembrete vai por e-mail (um por tentativa, sem repetir)', async () => {
    const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Bia Souza', email: 'bia@x.com', phone: '11955554444' }, bump_ids: [], tracking: {} });
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    o.created_at = new Date(Date.now() - 25 * 60_000).toISOString();
    const { sendWhatsAppRecoveries } = await import('./services/whatsapp.js');
    const { sendRecoveries } = await import('./services/jobs.js');
    const emails = () => db.integration_logs.filter((l) => l.integration === 'email' && l.order_id === o.id && String(l.event).startsWith('recovery'));
    evoDown = true;
    try {
      await sendWhatsAppRecoveries();
      expect(emails()).toHaveLength(1); // 1º lembrete foi por e-mail
      expect(emails()[0].event).toBe('recovery');
      expect(o.recovery_sent_at).toBeTruthy(); // a rotina de e-mail não manda outro igual
      const wa = db.integration_logs.find((l) => l.integration === 'whatsapp' && l.order_id === o.id && l.event === 'recovery_1')!;
      expect(wa.ok).toBe(false);
      o.created_at = new Date(Date.now() - 40 * 60_000).toISOString();
      await sendRecoveries();
      await sendWhatsAppRecoveries();
      expect(emails()).toHaveLength(1);
      // 2º lembrete: 3 h − 20 min depois do 1º
      db.events.filter((e) => e.type === 'wa_recovery' && e.order_id === o.id).forEach((e) => (e.created_at = new Date(Date.now() - 165 * 60_000).toISOString()));
      await sendWhatsAppRecoveries();
      expect(emails()).toHaveLength(2);
      expect(emails()[1].event).toBe('recovery_2');
    } finally {
      evoDown = false;
    }
  }, 15_000);
});

describe('Pix vencido renovado em um toque', () => {
  it('gera novo Pix da mesma compra e o link antigo leva ao novo', async () => {
    const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'João Lima', email: 'joao@x.com', phone: '11977776666' }, bump_ids: [], tracking: {} });
    const t1 = r.body.token;
    const o1 = db.orders.find((x) => x.public_token === t1)!;
    o1.expires_at = new Date(Date.now() - 60_000).toISOString();
    const ren = await api('POST', `/api/public/orders/${t1}/renew`);
    expect(ren.status).toBe(200);
    expect(ren.body.renewed).toBe(true);
    expect(ren.body.token).not.toBe(t1);
    expect(ren.body.order.total_cents).toBe(1999);
    expect(ren.body.order.pix_code).toBeTruthy();
    expect(db.orders.find((x) => x.id === o1.id)!.status).toBe('canceled');
    const old = await api('POST', `/api/public/orders/${t1}/renew`);
    expect(old.body.token).toBe(ren.body.token); // link antigo → Pix atual (ainda válido)
  });
  it('Pix ainda válido não é recriado', async () => {
    const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Ana Paula', email: 'ana@x.com', phone: '11966665555' }, bump_ids: [], tracking: {} });
    const ren = await api('POST', `/api/public/orders/${r.body.token}/renew`);
    expect(ren.body.renewed).toBe(false);
    expect(ren.body.token).toBe(r.body.token);
  });
});

describe('limite antiabuso não bloqueia vendas reais', () => {
  it('vários compradores no mesmo IP (CGNAT de operadora) compram normalmente', async () => {
    for (let i = 0; i < 12; i++) {
      const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: `Cliente ${i} Silva`, email: `cliente${i}@x.com`, phone: '11955554444' }, bump_ids: [], tracking: {} });
      expect(r.status).toBe(201);
    }
  });
  it('o mesmo comprador repetindo muitas vezes é limitado', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) codes.push((await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Robo Repetido', email: 'robo@x.com', phone: '11944443333' }, bump_ids: [], tracking: {} })).status);
    expect(codes.slice(0, 6).every((c) => c === 201)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });
});

describe('validações do checkout', () => {
  it('recusa telefone inválido, e-mail inválido e cupom inexistente', async () => {
    expect((await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Teste Nome', email: 't@x.com', phone: '123' }, tracking: {} })).status).toBe(400);
    expect((await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Teste Nome', email: 'invalido', phone: '11988887777' }, tracking: {} })).status).toBe(400);
    const q = await api('POST', '/api/public/checkouts/8931442/quote', { bump_ids: [], coupon_code: 'NAOEXISTE' });
    expect(q.body.coupon_error).toBeTruthy();
  });
  it('checkout inexistente responde 404 e token inválido é recusado', async () => {
    expect((await api('GET', '/api/public/checkouts/nao-existe')).status).toBe(404);
    expect((await api('GET', '/api/public/orders/xyz')).status).toBe(400);
  });
  it('rotas do painel exigem login', async () => {
    expect((await api('GET', '/api/admin/orders')).status).toBe(401);
    expect((await api('GET', '/api/admin/gateways')).status).toBe(401);
    // excluir cobrança também exige login (e só o dono pode)
    const before = db.orders.length;
    expect((await api('DELETE', `/api/admin/orders/${db.orders[0].id}`)).status).toBe(401);
    expect(db.orders.length).toBe(before);
  });
});

describe('criar cadastro (tela de login)', () => {
  it('registra o pedido para aprovação, sem criar acesso', async () => {
    const r = await api('POST', '/api/auth/request-access', { name: 'Pedro Alves', email: 'Pedro@X.com', phone: '11999990000', company: 'Loja do Pedro', message: 'Sou afiliado' });
    expect(r.status).toBe(200);
    const row = (db.access_requests ?? []).find((x) => x.email === 'pedro@x.com')!;
    expect(row).toMatchObject({ name: 'Pedro Alves', company: 'Loja do Pedro', ip: '187.10.20.30' });
    expect(row.status ?? 'pending').toBe('pending');
    expect((db.admins ?? []).length).toBe(0); // ninguém vira admin sozinho
  });
  it('pedido repetido não duplica e robô (campo invisível) é ignorado', async () => {
    const again = await api('POST', '/api/auth/request-access', { name: 'Pedro Alves', email: 'pedro@x.com' });
    expect(again.body.already).toBe(true);
    await api('POST', '/api/auth/request-access', { name: 'Robo Spam', email: 'spam@x.com', website: 'http://spam' });
    expect((db.access_requests ?? []).some((x) => x.email === 'spam@x.com')).toBe(false);
  });
  it('valida nome e e-mail', async () => {
    expect((await api('POST', '/api/auth/request-access', { name: 'A', email: 'x' })).status).toBe(400);
  });
});

describe('link curto do pedido', () => {
  it('código adulterado ou inventado não abre pedido nenhum', async () => {
    const { shortOrderCode } = await import('./lib/core.js');
    const o = db.orders[0];
    const code = shortOrderCode(o.number);
    const ok = await fetch(`${base}/p/${code}`, { redirect: 'manual' });
    expect(ok.headers.get('location')).toBe(`/pedido/${o.public_token}`);
    const tampered = code.slice(0, 4) + (code[4] === 'A' ? 'B' : 'A') + code.slice(5);
    expect((await fetch(`${base}/r/${tampered}`, { redirect: 'manual' })).headers.get('location')).toBe('/');
    expect((await fetch(`${base}/r/00000${'1'}`, { redirect: 'manual' })).headers.get('location')).toBe('/');
  });
});

describe('Pix sem duplicar para a mesma pessoa', () => {
  const buyer = { name: 'Bruna Costa', email: 'bruna@x.com', phone: '11922221111' };
  it('mesmo valor devolve o MESMO Pix; valor diferente gera outra cobrança e mantém a anterior', async () => {
    const a = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: buyer, bump_ids: [], tracking: {} });
    const b = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { ...buyer, email: 'BRUNA@x.com' }, bump_ids: [], tracking: {} });
    expect(b.body.token).toBe(a.body.token);
    expect(b.body.order.pix_code).toBe(a.body.order.pix_code);
    expect(db.orders.filter((o) => o.customer_id === db.orders.find((x) => x.public_token === a.body.token)!.customer_id && o.status === 'pending')).toHaveLength(1);

    // valor diferente (com order bump): cobrança nova e a anterior CONTINUA pendente
    const withBump = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: buyer, bump_ids: ['00000000-0000-4000-8000-0000000000b1'], tracking: {} });
    expect(withBump.body.token).not.toBe(a.body.token);
    await settle();
    expect(db.orders.find((x) => x.public_token === a.body.token)!.status).toBe('pending');
    expect(db.orders.find((x) => x.public_token === withBump.body.token)!.status).toBe('pending');
    // voltar ao valor sem bump reaproveita a primeira cobrança (continua só uma de cada valor)
    const back = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: buyer, bump_ids: [], tracking: {} });
    expect(back.body.token).toBe(a.body.token);
  });
  it('mesmo valor com Pix vencido: gera novo e substitui o antigo (só uma cobrança)', async () => {
    const buyer2 = { name: 'Caio Reis', email: 'caio@x.com', phone: '11911110000' };
    const a = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: buyer2, bump_ids: [], tracking: {} });
    db.orders.find((x) => x.public_token === a.body.token)!.expires_at = new Date(Date.now() - 1000).toISOString();
    const b = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: buyer2, bump_ids: [], tracking: {} });
    expect(b.body.token).not.toBe(a.body.token);
    // mesmo valor com Pix vencido: a nova substitui a antiga (fica só uma cobrança desse valor)
    await settle();
    expect(db.orders.find((x) => x.public_token === a.body.token)!.status).toBe('canceled');
    expect(db.orders.filter((x) => x.customer_id === db.orders.find((y) => y.public_token === b.body.token)!.customer_id && x.status === 'pending')).toHaveLength(1);
  });
});

describe('cobranças de valores diferentes da mesma pessoa', () => {
  it('ficam as duas no painel, mas a recuperação no WhatsApp lembra só da mais recente', async () => {
    const buyer = { name: 'Diego Lopes', email: 'diego@x.com', phone: '11900009999' };
    const a = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: buyer, bump_ids: [], tracking: {} });
    const b = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: buyer, bump_ids: ['00000000-0000-4000-8000-0000000000b1'], tracking: {} });
    expect(a.body.token).not.toBe(b.body.token);
    const oa = db.orders.find((x) => x.public_token === a.body.token)!;
    const ob = db.orders.find((x) => x.public_token === b.body.token)!;
    expect([oa.status, ob.status]).toEqual(['pending', 'pending']);
    oa.created_at = new Date(Date.now() - 30 * 60_000).toISOString();
    ob.created_at = new Date(Date.now() - 25 * 60_000).toISOString();
    const { sendWhatsAppRecoveries } = await import('./services/whatsapp.js');
    const before = waSent.length;
    await sendWhatsAppRecoveries();
    // 1 lembrete (+ a mensagem só com o código Pix, do mesmo número)
    const mine = waSent.slice(before).filter((w) => String(w.body?.number ?? '').includes('00009999') && !/^0002/.test(String(w.body.text ?? '')));
    expect(mine).toHaveLength(1);
    expect(db.events.filter((e) => e.type === 'wa_recovery' && e.order_id === ob.id)).toHaveLength(1);
    expect(db.events.filter((e) => e.type === 'wa_recovery' && e.order_id === oa.id)).toHaveLength(0);
  }, 20_000);
});

describe('área de membros', () => {
  const P1 = '00000000-0000-4000-8000-000000000001';
  const P2 = '00000000-0000-4000-8000-000000000002';
  const P3 = '00000000-0000-4000-8000-000000000003';
  const mem = async (method: string, path: string, session?: string, body?: unknown) => {
    const r = await fetch(`${base}/api/members${path}`, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.10.20.99', ...(session ? { Authorization: `Member ${session}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };

  it('aviso da área de membros para quem já comprou: uma vez por cliente, cria a conta, pula descadastrado e quem já tem conta', async () => {
    const p1 = db.products.find((x) => x.id === P1)!;
    const savedName = p1.name;
    p1.name = 'Pack Etiquetas Escolares (PRO)'; // o envio é para os compradores das Etiquetas
    const snap = { customers: [...db.customers], orders: [...db.orders], items: [...db.order_items], events: [...db.events], accounts: [...(db.member_accounts ?? [])], logs: [...db.integration_logs] };
    try {
      // compradores antigos (antes da área de membros: sem conta), pedidos pagos direto no banco
      const buyer = (n: number, email: string) => {
        const cid = `00000000-0000-4000-8000-00000000c0${n}1`;
        const oid = `00000000-0000-4000-8000-00000000c0${n}2`;
        db.customers.push({ id: cid, name: 'Cliente Antigo', email, created_at: new Date().toISOString() });
        db.orders.push({ id: oid, number: 9000 + n, checkout_id: '00000000-0000-4000-8000-0000000000c1', customer_id: cid, status: 'paid', public_token: String(n).repeat(48), total_cents: 1999, paid_at: new Date().toISOString(), tracking: {}, created_at: new Date().toISOString() });
        db.order_items.push({ id: crypto.randomUUID(), order_id: oid, product_id: P1, kind: 'main', name: 'Pack Etiquetas', price_cents: 1999 });
        return cid;
      };
      const normal = buyer(1, 'antiga1@x.com');
      const unsub = buyer(2, 'antiga2@x.com');
      const withAcc = buyer(3, 'antiga3@x.com');
      db.member_accounts = [...(db.member_accounts ?? []), { customer_id: withAcc, password_hash: 'x', password_enc: null }];
      db.events.push({ id: crypto.randomUUID(), type: 'email_unsubscribe', session_id: 'antiga2@x.com', data: {}, created_at: new Date().toISOString() });
      const welcomeLogs = () => db.integration_logs.filter((l) => l.event === 'members_welcome');
      const marks = () => db.events.filter((e) => e.type === 'members_welcome').map((e) => e.session_id);

      const { sendMembersWelcomeBatch } = await import('./services/members.js');
      await sendMembersWelcomeBatch(1000);
      // quem já tinha conta fica de fora; cada um registrado uma única vez
      expect(marks()).toContain(normal);
      expect(marks()).toContain(unsub);
      expect(marks()).not.toContain(withAcc);
      expect(new Set(marks()).size).toBe(marks().length);
      // o normal recebe (o e-mail sai pela fila de marketing) e ganha a conta; o descadastrado não recebe nem ganha conta
      expect(welcomeLogs().map((l) => l.order_id)).toEqual(['00000000-0000-4000-8000-00000000c012']);
      expect(db.member_accounts.some((a) => a.customer_id === normal)).toBe(true);
      expect(db.member_accounts.some((a) => a.customer_id === unsub)).toBe(false);
      // segunda rodada: ninguém recebe de novo
      await sendMembersWelcomeBatch(1000);
      expect(welcomeLogs()).toHaveLength(1);

      // conteúdo: dados de acesso, botão que entra direto pelo pedido e descadastro
      const { buildMembersWelcomeEmail } = await import('./services/email.js');
      const e = buildMembersWelcomeEmail({ to: 'ana@x.com', name: 'ANA paula', customerId: 'c1', orderId: 'o1', enterUrl: 'https://checkout.loja.com/membros/entrar?o=abc', loginUrl: 'https://checkout.loja.com/membros/login', password: 'Ab3d-Ef5h' }, 'Loja');
      expect(e.subject).toBe('Ana, sua área de membros chegou 🎉');
      expect(e.html).toContain('Ab3d-Ef5h');
      expect(e.html).toContain('https://checkout.loja.com/membros/entrar?o=abc');
      expect(e.html).toContain('/api/public/unsubscribe');
    } finally {
      p1.name = savedName;
      Object.assign(db, { customers: snap.customers, orders: snap.orders, order_items: snap.items, events: snap.events, member_accounts: snap.accounts, integration_logs: snap.logs });
    }
  });

  it('produto entregue por link: login da área de membros no WhatsApp/e-mail, "Meus produtos" e oferta adicional (bump não levado) a 1 clique', async () => {
    const savedCk = [...db.checkouts];
    const C2 = '00000000-0000-4000-8000-0000000000c2';
    try {
      // checkout próprio do produto do bump (o pedido da oferta nasce nele, com o preço do bump)
      db.checkouts.push({ id: C2, product_id: P2, slug: '6666666', name: 'Capas', price_cents: 1990, active: true, provider: 'woovi', pix_expires_minutes: 30, theme: {}, fields: { phone: true }, tracking: {}, created_at: new Date().toISOString() });
      const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Rui Sousa', email: 'rui@x.com', phone: '11933334444' }, bump_ids: [], tracking: {} });
      const o = db.orders.find((x) => x.public_token === r.body.token)!;
      charges.get(o.id)!.status = 'COMPLETED';
      await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o.id } });
      await settle();
      // produto sem área de membros também ganha a conta do aluno (login + senha na entrega)
      const wa = waSent.map((w) => String(w.body?.text ?? '')).find((t) => t.includes('rui@x.com'))!;
      expect(wa).toContain('https://checkout.loja.com/membros/login');
      const senha = wa.match(/Senha: \*([^*]+)\*/)![1];
      const s = (await mem('POST', '/login', undefined, { email: 'rui@x.com', password: senha })).body.token;
      const home = await mem('GET', '/me', s);
      // "Meus produtos": o que comprou, com o link de entrega
      expect(home.body.purchases).toEqual([{ id: P1, name: 'Pack Etiquetas', description: null, image_url: null, url: 'https://drive.google.com/main' }]);
      // oferta adicional: o order bump do checkout que ele não levou, pelo preço do bump
      expect(home.body.offers.title).toBe('Ofertas exclusivas para você');
      expect(home.body.extras).toHaveLength(1);
      expect(home.body.extras[0]).toMatchObject({ id: P2, name: 'Leve também: Bônus Capas', price_cents: 990, compare_cents: 1990, bump_id: '00000000-0000-4000-8000-0000000000b1' });
      // bump que não é oferta deste aluno: recusado
      expect((await mem('POST', '/offers/00000000-0000-4000-8000-0000000000ff/buy', s)).status).toBe(404);
      expect((await mem('POST', '/offers/00000000-0000-4000-8000-0000000000b1/buy')).status).toBe(401);
      // compra a 1 clique: Pix no checkout do produto, preço do bump (servidor), origem "membros"
      const buy = await mem('POST', '/offers/00000000-0000-4000-8000-0000000000b1/buy', s);
      expect(buy.status).toBe(201);
      const o2 = db.orders.find((x) => x.public_token === buy.body.token)!;
      expect(o2).toMatchObject({ checkout_id: C2, customer_id: o.customer_id, total_cents: 990 });
      expect(o2.tracking).toMatchObject({ utm_source: 'membros', utm_campaign: 'oferta_adicional' });
      charges.get(o2.id)!.status = 'COMPLETED';
      await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o2.id } });
      await settle();
      // pago: aparece em "Meus produtos" e sai da vitrine
      const after = await mem('GET', '/me', s);
      expect(after.body.purchases.map((p: any) => p.name)).toEqual(['Bônus Capas', 'Pack Etiquetas']);
      expect(after.body.extras).toHaveLength(0);
    } finally {
      db.checkouts = savedCk;
    }
  });

  it('comprou o produto + order bump: entra pelo link do pedido, vê os 2 cursos e o terceiro bloqueado em "Cursos adicionais"', async () => {
    const saved = db.products.map((p) => ({ ...p }));
    const savedCk = [...db.checkouts];
    try {
      for (const p of db.products) p.members_enabled = true;
      db.checkouts.push({ id: '00000000-0000-4000-8000-0000000000c3', product_id: P3, slug: '7777777', name: 'Kit', price_cents: 2990, active: true, provider: 'woovi', theme: {}, fields: {}, tracking: {}, created_at: new Date().toISOString() });
      const now = new Date().toISOString();
      db.member_sections = [
        { id: '00000000-0000-4000-8000-00000000e001', product_id: P1, title: 'Sessão 1', sort: 0, created_at: now },
        { id: '00000000-0000-4000-8000-00000000e002', product_id: P2, title: 'Bônus', sort: 0, created_at: now },
        { id: '00000000-0000-4000-8000-00000000e003', product_id: P3, title: 'Convites', sort: 0, created_at: now },
      ];
      db.member_modules = [
        { id: '00000000-0000-4000-8000-00000000f001', product_id: P1, section_id: '00000000-0000-4000-8000-00000000e001', title: 'Comece aqui', subtitle: 'Preparando a base', cover_url: 'https://img/1.webp', sort: 0, created_at: now },
        { id: '00000000-0000-4000-8000-00000000f002', product_id: P1, section_id: '00000000-0000-4000-8000-00000000e001', title: 'Facebook Ads', subtitle: null, cover_url: null, sort: 1, created_at: now },
        { id: '00000000-0000-4000-8000-00000000f003', product_id: P2, section_id: '00000000-0000-4000-8000-00000000e002', title: 'Capas', subtitle: null, cover_url: null, sort: 0, created_at: now },
        { id: '00000000-0000-4000-8000-00000000f004', product_id: P3, section_id: '00000000-0000-4000-8000-00000000e003', title: 'Convites', subtitle: null, cover_url: 'https://img/3.webp', sort: 0, created_at: now },
      ];
      db.member_lessons = [
        { id: '00000000-0000-4000-8000-00000000a001', product_id: P1, module_id: '00000000-0000-4000-8000-00000000f001', title: 'Boas-vindas', video_url: 'https://youtu.be/abc', attachments: [{ name: 'PDF', url: 'https://x/a.pdf' }], sort: 0, created_at: now },
        { id: '00000000-0000-4000-8000-00000000a002', product_id: P1, module_id: '00000000-0000-4000-8000-00000000f001', title: 'Primeiros passos', video_url: null, attachments: [], sort: 1, created_at: now },
        { id: '00000000-0000-4000-8000-00000000a003', product_id: P3, module_id: '00000000-0000-4000-8000-00000000f004', title: 'Secreta', video_url: 'https://youtu.be/zzz', attachments: [], sort: 0, created_at: now },
      ];

      const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Lia Alves', email: 'lia@x.com', phone: '11922221111' }, bump_ids: ['00000000-0000-4000-8000-0000000000b1'], tracking: {} });
      const token = r.body.token;
      // antes de pagar: sem acesso
      expect((await mem('POST', '/login/order', undefined, { token })).status).toBe(403);
      const o = db.orders.find((x) => x.public_token === token)!;
      charges.get(o.id)!.status = 'COMPLETED';
      await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o.id } });
      await settle();
      // a entrega aponta para a área de membros
      const pub = await api('GET', `/api/public/orders/${token}`);
      expect(pub.body.delivery[0].url).toBe(`https://checkout.loja.com/membros/entrar?o=${token}`);

      // conta do aluno criada na hora: login (e-mail) + senha aleatória no WhatsApp de entrega
      const wa = waSent.map((w) => String(w.body?.text ?? '')).find((t) => t.includes('lia@x.com'))!;
      expect(wa).toMatch(/Senha: \*[A-Za-z2-9]{8}\*/); // 8 caracteres, sem traço
      expect(wa).toContain('https://checkout.loja.com/membros/login');
      const senha = wa.match(/Senha: \*([^*]+)\*/)![1];
      expect(db.member_accounts.filter((a) => a.customer_id === o.customer_id)).toHaveLength(1);
      expect(db.member_accounts[0].password_hash).not.toContain(senha); // só o hash fica salvo
      expect((await mem('POST', '/login', undefined, { email: 'lia@x.com', password: 'errada-123' })).status).toBe(400);
      const byPass = await mem('POST', '/login', undefined, { email: 'LIA@x.com', password: senha });
      expect(byPass.status).toBe(200);
      // nova compra com área de membros: mesma conta e mesma senha
      const { ensureMemberAccess } = await import('./services/members.js');
      expect((await ensureMemberAccess(o.id))!.password).toBe(senha);
      // aluno troca a senha: a antiga para de funcionar e a nova entra
      expect((await mem('POST', '/password', byPass.body.token, { password: '123' })).status).toBe(400);
      expect((await mem('POST', '/password', byPass.body.token, { password: 'minhaSenhaNova' })).status).toBe(204);
      expect((await mem('POST', '/login', undefined, { email: 'lia@x.com', password: senha })).status).toBe(400);
      expect((await mem('POST', '/login', undefined, { email: 'lia@x.com', password: 'minhaSenhaNova' })).status).toBe(200);
      expect((await ensureMemberAccess(o.id))!.password).toBeNull(); // não reenviamos senha que o aluno escolheu

      const login = await mem('POST', '/login/order', undefined, { token });
      expect(login.status).toBe(200);
      const s = login.body.token;
      expect((await mem('GET', '/me')).status).toBe(401);
      expect((await mem('GET', '/me', 'falso.token')).status).toBe(401);
      const home = await mem('GET', '/me', s);
      expect(home.status).toBe(200);
      expect(home.body.courses.map((c: any) => c.name).sort()).toEqual(['Bônus Capas', 'Pack Etiquetas']); // bump vira curso
      const main = home.body.courses.find((c: any) => c.id === P1);
      expect(main.sections[0].modules.map((m: any) => m.title)).toEqual(['Comece aqui', 'Facebook Ads']);
      expect(main.progress).toEqual({ total: 2, completed: 0 });

      // abas (ex.: "Alfabetização"): o aluno recebe só as abas que têm fileira; aba apagada → seção sem aba
      expect(main.tabs).toEqual([]); // sem abas: igual a antes
      const p1 = db.products.find((x) => x.id === P1)!;
      p1.members_tabs = [{ id: 'alfa01', title: 'Alfabetização' }, { id: 'mate01', title: 'Matemática' }];
      db.member_sections[0].tab_id = 'alfa01';
      const withTabs = (await mem('GET', '/me', s)).body.courses.find((c: any) => c.id === P1);
      expect(withTabs.tabs).toEqual([{ id: 'alfa01', title: 'Alfabetização' }]); // "Matemática" sem fileira não aparece
      expect(withTabs.sections[0].tab_id).toBe('alfa01');
      p1.members_tabs = [{ id: 'mate01', title: 'Matemática' }];
      const afterDel = (await mem('GET', '/me', s)).body.courses.find((c: any) => c.id === P1);
      expect(afterDel.tabs).toEqual([]);
      expect(afterDel.sections[0]).toMatchObject({ tab_id: null });
      expect(afterDel.sections[0].modules).toHaveLength(2);
      delete p1.members_tabs;
      delete db.member_sections[0].tab_id;
      expect(home.body.extras).toHaveLength(0); // sem escolha no painel: vitrine vazia (nada automático)

      // vitrine escolhida no painel: só nas áreas marcadas; ordem, título, selo e preço próprios; quem já tem o produto não vê
      db.settings.push({ key: 'members', value: { offersTitle: 'Leve também', offersSubtitle: 'Só para alunos', offers: [{ product_id: P3, title: 'Kit Convites VIP', badge: 'Novo', description: '+100 modelos', areas: [P1] }, { product_id: P1, title: 'Já comprado', areas: [P1] }] } });
      const vit = await mem('GET', '/me', s);
      expect(vit.body.offers).toEqual({ title: 'Leve também', subtitle: 'Só para alunos' });
      expect(vit.body.extras).toHaveLength(1);
      expect(vit.body.extras[0]).toMatchObject({ name: 'Kit Convites VIP', badge: 'Novo', description: '+100 modelos', price_cents: 2990, checkout_url: '/checkout?produto_id=7777777' });
      // oferta marcada para outra área de membros (que o aluno não tem) ou sem área: não aparece
      db.settings.find((x) => x.key === 'members')!.value.offers = [{ product_id: P3, title: 'Só no Clube', areas: ['0c000000-0000-4000-8000-0000000000ff'] }, { product_id: P3, title: 'Sem área' }];
      expect((await mem('GET', '/me', s)).body.extras).toHaveLength(0);
      db.settings = db.settings.filter((x) => x.key !== 'members');

      // PDF guardado no sistema: o aluno recebe um link temporário (o caminho interno não vai para o aluno)
      const l1 = db.member_lessons.find((x) => x.id === '00000000-0000-4000-8000-00000000a001')!;
      const savedAtt = l1.attachments;
      l1.attachments = [...savedAtt, { name: 'Apostila Vogais', url: 'https://drive.google.com/file/d/ArquivoPublico123/view', file: 'members/2026-11/11111111-2222-4333-8444-555555555555.pdf' }];
      const mod = await mem('GET', '/modules/00000000-0000-4000-8000-00000000f001', s);
      expect(mod.body.lessons.map((l: any) => l.title)).toEqual(['Boas-vindas', 'Primeiros passos']);
      expect(mod.body.lessons[0].attachments).toEqual([
        { name: 'PDF', url: 'https://x/a.pdf' },
        { name: 'Apostila Vogais', url: 'https://storage.test/members/2026-11/11111111-2222-4333-8444-555555555555.pdf?sig=1', pdf: true },
      ]);
      l1.attachments = savedAtt;
      expect(mod.body.next_module.title).toBe('Facebook Ads');
      // curso não comprado: bloqueado
      expect((await mem('GET', '/modules/00000000-0000-4000-8000-00000000f004', s)).status).toBe(403);
      expect((await mem('POST', '/lessons/00000000-0000-4000-8000-00000000a003/progress', s, { done: true })).status).toBe(403);

      expect((await mem('POST', '/lessons/00000000-0000-4000-8000-00000000a001/progress', s, { done: true })).status).toBe(204);
      const after = await mem('GET', '/me', s);
      expect(after.body.courses.find((c: any) => c.id === P1).progress).toEqual({ total: 2, completed: 1 });

      // login por código: só gera código para quem é aluno; código errado é recusado
      expect((await mem('POST', '/login/code', undefined, { email: 'lia@x.com' })).status).toBe(200);
      expect((db.member_login_codes ?? []).filter((c) => c.email === 'lia@x.com')).toHaveLength(1);
      expect((await mem('POST', '/login/code', undefined, { email: 'ninguem@x.com' })).status).toBe(200);
      expect((db.member_login_codes ?? []).filter((c) => c.email === 'ninguem@x.com')).toHaveLength(0);
      const { hashCode } = await import('./services/members.js');
      db.member_login_codes.find((c) => c.email === 'lia@x.com')!.code_hash = hashCode('lia@x.com', '482913'); // código "recebido" no e-mail
      expect((await mem('POST', '/login/verify', undefined, { email: 'lia@x.com', code: '000000' })).status).toBe(400);
      const ok = await mem('POST', '/login/verify', undefined, { email: 'LIA@x.com', code: '482913' });
      expect(ok.status).toBe(200);
      expect((await mem('GET', '/me', ok.body.token)).body.courses).toHaveLength(2);
      expect((await mem('POST', '/login/verify', undefined, { email: 'lia@x.com', code: '482913' })).status).toBe(400); // uso único
    } finally {
      db.products = saved;
      db.checkouts = savedCk;
    }
  }, 15_000);
});


// =============================================================================
// MARKETPLACE: isolamento entre produtores, isenção da Prime e comissões
// =============================================================================
describe('marketplace multiusuário', () => {
  const OWNER_ORG = '0a000000-0000-4000-8000-000000000001';
  const B_ORG = '0b000000-0000-4000-8000-000000000002';
  const OWNER_USER = '0a000000-0000-4000-8000-0000000000aa';
  const B_USER = '0b000000-0000-4000-8000-0000000000bb';
  const B_PRODUCT = '0b000000-0000-4000-8000-0000000000p1'.replace('p1', 'a1');
  const B_BUMP_PRODUCT = '0b000000-0000-4000-8000-0000000000a2';
  const B_BUMP = '0b000000-0000-4000-8000-0000000000b1';
  const as = async (who: 'owner' | 'b', method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer tok-${who}`, 'X-Forwarded-For': '187.10.20.77' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  let bSlug = '';

  beforeAll(async () => {
    const now = new Date().toISOString();
    // migração: organização proprietária com todos os dados atuais + produtor B aprovado
    db.organizations = [
      { id: OWNER_ORG, name: 'Prime', status: 'active', is_platform_owner: true, split_enabled: true, pix_provider: null, recipient: {}, created_at: now },
      { id: B_ORG, name: 'Produtor B', status: 'active', is_platform_owner: false, split_enabled: false, pix_provider: null, recipient: {}, created_at: now },
    ];
    for (const t of ['products', 'checkouts', 'order_bumps', 'checkout_bumps', 'coupons', 'orders', 'events', 'upsells', 'invoices']) for (const r of db[t] ?? []) r.org_id ??= OWNER_ORG;
    db.admins = [{ user_id: OWNER_USER, role: 'owner', email: 'dono@prime.com' }];
    db.org_members = [{ org_id: OWNER_ORG, user_id: OWNER_USER, role: 'owner', email: 'dono@prime.com' }, { org_id: B_ORG, user_id: B_USER, role: 'owner', email: 'b@produtor.com' }];
    db.fee_policies = [{ id: 'fp-1', org_id: null, fixed_cents: 99, percent_bps: 0, bump_cents: 40, gateway_fee_payer: 'producer', refund_policy: 'keep_fee', created_at: '2026-01-01T00:00:00.000Z' }];
    db.ledger_entries = [];
    const { supabase } = await import('./lib/core.js');
    (supabase as any).auth.getUser = async (t: string) =>
      t === 'tok-owner' ? { data: { user: { id: OWNER_USER, email: 'dono@prime.com', factors: [] } }, error: null } : t === 'tok-b' ? { data: { user: { id: B_USER, email: 'b@produtor.com', factors: [] } }, error: null } : { data: { user: null }, error: { message: 'x' } };
    const { clearOwnerCache, clearOrgCache } = await import('./lib/tenant.js');
    clearOwnerCache();
    clearOrgCache();
    const { clearAuthCache } = await import('./middleware/auth.js');
    clearAuthCache();
  });

  it('área de membros: abas no painel (criar, colocar a seção, apagar sem perder a seção)', async () => {
    const P1 = '00000000-0000-4000-8000-000000000001';
    const now = new Date().toISOString();
    const SEC = '00000000-0000-4000-8000-00000000e0a1';
    db.member_sections.push({ id: SEC, product_id: P1, org_id: OWNER_ORG, title: 'Romance', sort: 9, created_at: now });
    try {
      const saved = await as('owner', 'PUT', `/api/admin/members/products/${P1}/tabs`, { tabs: [{ title: 'Alfabetização' }, { title: 'Matemática' }] });
      expect(saved.status).toBe(200);
      const [alfa, mat] = saved.body.tabs;
      expect(alfa.id).toMatch(/^[a-z0-9]{10}$/);
      expect((await as('owner', 'PUT', `/api/admin/members/sections/${SEC}/tab`, { tab_id: 'naoexiste' })).status).toBe(400);
      expect((await as('owner', 'PUT', `/api/admin/members/sections/${SEC}/tab`, { tab_id: alfa.id })).status).toBe(200);
      const det = await as('owner', 'GET', `/api/admin/members/products/${P1}`);
      expect(det.body.tabs_ready).toBe(true);
      expect(det.body.tabs.map((t: any) => t.title)).toEqual(['Alfabetização', 'Matemática']);
      expect(det.body.sections.find((x: any) => x.id === SEC).tab_id).toBe(alfa.id);
      // outro produtor não mexe nas abas da Prime
      expect((await as('b', 'PUT', `/api/admin/members/products/${P1}/tabs`, { tabs: [] })).status).not.toBe(200);
      // apagar a aba: a seção continua, sem aba
      expect((await as('owner', 'PUT', `/api/admin/members/products/${P1}/tabs`, { tabs: [mat] })).status).toBe(200);
      expect(db.member_sections.find((x) => x.id === SEC)!.tab_id).toBeNull();
    } finally {
      db.member_sections = db.member_sections.filter((x) => x.id !== SEC);
      delete db.products.find((x) => x.id === P1)!.members_tabs;
    }
  });

  it('dashboard: faturamento total da empresa = histórico importado (por mês) + pedidos aprovados no checkout; só para a Prime', async () => {
    db.revenue_history = [
      { id: 'rh1', org_id: OWNER_ORG, month: '2025-07-01', source: 'Loja WooCommerce', orders: 10, gross_cents: 100000, estimated: false },
      { id: 'rh2', org_id: OWNER_ORG, month: '2025-08-01', source: 'Loja WooCommerce', orders: 5, gross_cents: 50000, estimated: false },
      { id: 'rh3', org_id: OWNER_ORG, month: '2026-01-01', source: 'Lista de compradores', orders: 2, gross_cents: 3000, estimated: true },
      { id: 'rh4', org_id: B_ORG, month: '2025-07-01', source: 'Loja do outro', orders: 99, gross_cents: 999999, estimated: false },
    ];
    db.orders ??= [];
    db.orders.push({ id: 'ord-total-1', org_id: OWNER_ORG, status: 'paid', total_cents: 1990, paid_at: '2026-11-20T15:00:00.000Z', created_at: '2026-11-20T14:59:00.000Z' });
    try {
      const paid = db.orders.filter((o) => o.org_id === OWNER_ORG && o.status === 'paid');
      expect(paid.length).toBeGreaterThan(0);
      const paidSum = paid.reduce((s, o) => s + o.total_cents, 0);
      const r = await as('owner', 'GET', '/api/admin/dashboard/total');
      expect(r.status).toBe(200);
      expect(r.body.enabled).toBe(true);
      expect(r.body.total_cents).toBe(153000 + paidSum); // histórico do outro produtor não entra
      expect(r.body.orders).toBe(17 + paid.length);
      expect(r.body.estimated).toBe(true);
      expect(r.body.sources.map((x: any) => [x.source, x.gross_cents])).toEqual([['Loja WooCommerce', 150000], ['Lista de compradores', 3000], ['Checkout próprio', paidSum]]);
      expect(r.body.months.slice(0, 2)).toEqual([{ month: '2025-07', history_cents: 100000, checkout_cents: 0 }, { month: '2025-08', history_cents: 50000, checkout_cents: 0 }]);
      expect(r.body.months.reduce((s: number, m: any) => s + m.history_cents + m.checkout_cents, 0)).toBe(r.body.total_cents);
      // outro produtor: o cartão não aparece
      expect((await as('b', 'GET', '/api/admin/dashboard/total')).body).toEqual({ enabled: false });
      expect(r.body.months.find((m: any) => m.month === '2026-11').checkout_cents).toBeGreaterThanOrEqual(1990);
    } finally {
      db.revenue_history = [];
      db.orders = db.orders.filter((o) => o.id !== 'ord-total-1');
    }
  });
  it('excluir produto (mesmo com checkout e vendas): apaga o checkout junto, pedidos ficam; bloqueia página de vendas e área de membros com compradores', async () => {
    const now = new Date().toISOString();
    const mk = (n: string, extra: Record<string, unknown> = {}) => {
      const pid = `00000000-0000-4000-8000-0000000de1${n}`;
      const cid = `00000000-0000-4000-8000-0000000dc1${n}`;
      db.products.push({ id: pid, org_id: OWNER_ORG, name: `Apagar ${n}`, price_cents: 990, active: false, created_at: now, ...extra });
      db.checkouts.push({ id: cid, org_id: OWNER_ORG, product_id: pid, slug: `apagar-${n}`, name: `Apagar ${n}`, active: false, fields: {}, theme: {}, created_at: now });
      return { pid, cid };
    };
    const a = mk('01');
    const b = mk('02');
    const c = mk('03', { members_enabled: true });
    db.orders ??= [];
    db.order_items ??= [];
    db.upsell_pages ??= [];
    db.orders.push({ id: 'ord-del-1', org_id: OWNER_ORG, checkout_id: a.cid, status: 'paid', total_cents: 990, created_at: now });
    db.order_items.push({ id: 'oi-del-3', order_id: 'ord-del-1', product_id: c.pid, kind: 'main', name: 'Apagar 03', price_cents: 990 });
    db.upsell_pages.push({ id: 'up-del-2', checkout_id: b.cid, title: 'Página Oferta', slug: 'oferta-x', created_at: now });
    try {
      // outro produtor não apaga produto da Prime
      expect((await as('b', 'DELETE', `/api/admin/products/${a.pid}`)).status).not.toBe(204);
      expect(db.products.some((x) => x.id === a.pid)).toBe(true);
      // produto com checkout e venda: sai o produto e o checkout; o pedido continua
      expect((await as('owner', 'DELETE', `/api/admin/products/${a.pid}`)).status).toBe(204);
      expect(db.products.some((x) => x.id === a.pid)).toBe(false);
      expect(db.checkouts.some((x) => x.id === a.cid)).toBe(false);
      expect(db.orders.some((x) => x.id === 'ord-del-1')).toBe(true);
      // checkout usado em página de vendas: avisa e não apaga nada
      const pg = await as('owner', 'DELETE', `/api/admin/products/${b.pid}`);
      expect(pg.status).toBe(409);
      expect(pg.body.error).toMatch(/página de vendas \(Página Oferta\)/);
      expect(db.checkouts.some((x) => x.id === b.cid)).toBe(true);
      // área de membros com compradores: avisa para desativar
      const mb = await as('owner', 'DELETE', `/api/admin/products/${c.pid}`);
      expect(mb.status).toBe(409);
      expect(mb.body.error).toMatch(/área de membros com 1 compra/);
      expect(db.products.some((x) => x.id === c.pid)).toBe(true);
    } finally {
      const ids = [a, b, c];
      db.products = db.products.filter((x) => !ids.some((i) => i.pid === x.id));
      db.checkouts = db.checkouts.filter((x) => !ids.some((i) => i.cid === x.id));
      db.orders = db.orders.filter((x) => x.id !== 'ord-del-1');
      db.order_items = db.order_items.filter((x) => x.id !== 'oi-del-3');
      db.upsell_pages = db.upsell_pages.filter((x) => x.id !== 'up-del-2');
    }
  });
  it('área de membros: PDF da aula (link do Drive vira cópia guardada; cada produtor só usa os próprios arquivos)', async () => {
    const { driveCfg } = await import('./services/memberFiles.js');
    driveCfg.base = `${ext}/drive`;
    db.storage_uploads = [];
    const ok = await as('owner', 'POST', '/api/admin/members/drive-pdf', { url: 'https://drive.google.com/file/d/ArquivoPublico123/view?usp=sharing' });
    expect(ok.status).toBe(200);
    expect(ok.body.name).toBe('Apostila Vogais');
    expect(ok.body.file).toMatch(/^members\/\d{4}-\d{2}\/[0-9a-f-]{36}\.pdf$/); // Prime: pasta sem prefixo
    expect(db.storage_uploads).toMatchObject([{ bucket: 'deliverables', path: ok.body.file, contentType: 'application/pdf' }]); // área privada
    // arquivo não compartilhado no Drive: aviso claro e nada é guardado
    const priv = await as('owner', 'POST', '/api/admin/members/drive-pdf', { url: 'https://drive.google.com/open?id=ArquivoPrivado456' });
    expect(priv.status).toBe(400);
    expect(priv.body.error).toMatch(/Qualquer pessoa com o link/);
    // só Google Drive (o servidor nunca baixa de um endereço qualquer)
    expect((await as('owner', 'POST', '/api/admin/members/drive-pdf', { url: 'http://169.254.169.254/latest' })).status).toBe(400);
    expect((await as('owner', 'POST', '/api/admin/members/drive-pdf', { url: 'https://drive.google.com.evil.com/file/d/ArquivoPublico123/view' })).status).toBe(400);
    expect(db.storage_uploads).toHaveLength(1);
    // produtor B: o PDF vai para a pasta dele
    const b = await as('b', 'POST', '/api/admin/members/drive-pdf', { url: 'https://drive.google.com/file/d/ArquivoPublico123/view' });
    expect(b.body.file.startsWith(`${B_ORG}/members/`)).toBe(true);

    // salvar a aula: PDF guardado aceito; arquivo de outra conta recusado
    const P1 = '00000000-0000-4000-8000-000000000001';
    const now = new Date().toISOString();
    db.member_sections.push({ id: '00000000-0000-4000-8000-00000000e0b1', product_id: P1, org_id: OWNER_ORG, title: 'PDFs', sort: 9, created_at: now });
    db.member_modules.push({ id: '00000000-0000-4000-8000-00000000f0b1', product_id: P1, org_id: OWNER_ORG, section_id: '00000000-0000-4000-8000-00000000e0b1', title: 'Vogais', sort: 0, created_at: now });
    try {
      const lesson = (att: unknown[]) => as('owner', 'POST', '/api/admin/members/modules/00000000-0000-4000-8000-00000000f0b1/lessons', { title: 'Aula PDF', attachments: att });
      const saved = await lesson([{ name: 'Apostila', url: 'https://drive.google.com/file/d/ArquivoPublico123/view', file: ok.body.file }, { name: 'Só PDF', url: '', file: ok.body.file }]);
      expect(saved.status).toBe(201);
      expect(saved.body.attachments[1]).toEqual({ name: 'Só PDF', url: null, file: ok.body.file });
      expect((await lesson([{ name: 'Outro', file: b.body.file }])).status).toBe(400); // arquivo do produtor B
      expect((await lesson([{ name: 'Inválido', file: '../segredo.pdf' }])).status).toBe(400);
      expect((await lesson([{ name: 'Vazio', url: '' }])).status).toBe(400);
    } finally {
      db.member_lessons = db.member_lessons.filter((x) => x.module_id !== '00000000-0000-4000-8000-00000000f0b1');
      db.member_modules = db.member_modules.filter((x) => x.id !== '00000000-0000-4000-8000-00000000f0b1');
      db.member_sections = db.member_sections.filter((x) => x.id !== '00000000-0000-4000-8000-00000000e0b1');
    }
  });

  it('segurança: cupom com limite não passa de N mesmo com Pix gerados juntos; cupom do link não vale digitado; links só https', async () => {
    const CID = '00000000-0000-4000-8000-0000000000c7';
    db.coupons.push({ id: CID, code: 'UMAVEZ', type: 'percent', value: 50, max_uses: 1, used_count: 0, min_cents: 0, active: true, org_id: OWNER_ORG, created_at: new Date().toISOString() });
    db.coupons.push({ id: '00000000-0000-4000-8000-0000000000c8', code: 'ULTIMA-ABCDEFGHJK', type: 'fixed', value: 400, used_count: 0, min_cents: 0, active: true, org_id: OWNER_ORG, created_at: new Date().toISOString() });
    try {
      const buy = (email: string, coupon: string) => api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Teste Cupom', email, phone: '11955550000' }, bump_ids: [], coupon_code: coupon, tracking: {} });
      const a = await buy('cupom1@x.com', 'UMAVEZ');
      expect(a.status).toBe(201);
      // 2ª pessoa com o Pix da 1ª ainda aberto: esgotado (antes passava até alguém pagar)
      const b = await buy('cupom2@x.com', 'UMAVEZ');
      expect(b.status).toBe(400);
      expect(b.body.error).toBe('Cupom esgotado');
      // cupom da última chamada: só pelo link, nunca digitado
      expect((await buy('cupom3@x.com', 'ULTIMA-ABCDEFGHJK')).status).toBe(400);
      expect((await api('POST', '/api/public/checkouts/8931442/quote', { coupon_code: 'ULTIMA-ABCDEFGHJK' })).body.coupon).toBeNull();
      // links com javascript: são recusados (produto e área de membros)
      const bad = await as('owner', 'POST', '/api/admin/products', { name: 'Ruim', price_cents: 990, delivery_type: 'link', delivery_url: 'javascript:alert(1)', active: true });
      expect(bad.status).toBe(400);
      expect((await as('owner', 'POST', '/api/admin/products', { name: 'Ruim2', price_cents: 990, image_url: 'javascript:alert(1)', active: true })).status).toBe(400);
    } finally {
      db.coupons = db.coupons.filter((c) => !['UMAVEZ', 'ULTIMA-ABCDEFGHJK'].includes(c.code));
    }
  });

  it('duplicar produto que está na loja: cópia sai sem endereço da loja e fora da vitrine', async () => {
    const P1 = '00000000-0000-4000-8000-000000000001';
    const p1 = db.products.find((x: any) => x.id === P1)!;
    Object.assign(p1, { store_slug: 'pack-original', store_visible: true, store_featured: true });
    const before = db.products.length;
    try {
      const r = await as('owner', 'POST', `/api/admin/products/${P1}/duplicate`);
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ name: `${p1.name} (cópia)`, store_slug: null, store_visible: false, store_featured: false });
      expect(r.body.checkout?.slug).toBeTruthy();
    } finally {
      for (const k of ['store_slug', 'store_visible', 'store_featured']) delete p1[k];
      const extra = db.products.slice(before).map((x: any) => x.id);
      db.products = db.products.filter((x: any) => !extra.includes(x.id));
      db.checkouts = db.checkouts.filter((c: any) => !extra.includes(c.product_id));
    }
  });

  it('loja (/loja): nichos, só produtos marcados, página do produto e compra pelo popup gerando o Pix', async () => {
    const P1 = '00000000-0000-4000-8000-000000000001';
    const P2 = '00000000-0000-4000-8000-000000000002';
    const { clearStoreCache } = await import('./services/store.js');
    clearStoreCache();
    // vazia até marcar "mostrar na loja"
    expect((await api('GET', '/api/public/store')).body).toEqual({ categories: [], products: [] });
    // só o Super Admin mexe na loja
    expect((await as('b', 'GET', '/api/admin/store/products')).status).toBe(403);
    const cat = await as('owner', 'POST', '/api/admin/store/categories', { name: 'Volta às Aulas', emoji: '🎒' });
    expect(cat.status).toBe(201);
    expect(cat.body.slug).toBe('volta-as-aulas');
    const put = await as('owner', 'PUT', `/api/admin/store/products/${P1}`, { store_visible: true, category_id: cat.body.id, short_description: 'Mais de 200 etiquetas editáveis', long_description: 'Linha 1\nLinha 2', gallery: ['https://img.test/2.webp'], store_featured: true });
    expect(put.status).toBe(200);
    expect((await as('owner', 'PUT', `/api/admin/store/products/${P2}`, { gallery: ['javascript:alert(1)'] })).status).toBe(400);
    // foto principal em alta pela loja (a mesma do checkout); só https
    expect((await as('owner', 'PUT', `/api/admin/store/products/${P2}`, { image_url: 'http://x.test/a.png' })).status).toBe(400);
    const oldImg = db.products.find((x) => x.id === P2)!.image_url;
    expect((await as('owner', 'PUT', `/api/admin/store/products/${P2}`, { image_url: 'https://img.test/alta.webp' })).status).toBe(200);
    expect(db.products.find((x) => x.id === P2)!.image_url).toBe('https://img.test/alta.webp');
    db.products.find((x) => x.id === P2)!.image_url = oldImg;
    const list = (await as('owner', 'GET', '/api/admin/store/products')).body;
    const p1 = list.products.find((p: any) => p.id === P1);
    expect(p1).toMatchObject({ store_visible: true, store_featured: true, has_checkout: true });
    expect(p1.store_slug).toMatch(/^[a-z0-9-]+$/);
    // outro produto com o mesmo endereço: recusado
    expect((await as('owner', 'PUT', `/api/admin/store/products/${P2}`, { store_slug: p1.store_slug })).status).toBe(400);

    // checkout com o preço em branco usa o preço do produto (como no checkout)
    const ck1 = db.checkouts.find((c) => c.slug === '8931442')!;
    const savedPrice = ck1.price_cents;
    ck1.price_cents = null;
    clearStoreCache();
    expect((await api('GET', '/api/public/store')).body.products[0].price_cents).toBe(db.products.find((x) => x.id === P1)!.price_cents);
    ck1.price_cents = savedPrice;
    clearStoreCache();
    const home = (await api('GET', '/api/public/store')).body;
    expect(home.categories).toEqual([{ slug: 'volta-as-aulas', name: 'Volta às Aulas', emoji: '🎒', count: 1 }]);
    expect(home.products).toHaveLength(1); // P2 não foi marcado
    expect(home.products[0]).toMatchObject({ slug: p1.store_slug, short: 'Mais de 200 etiquetas editáveis', featured: true, category: 'volta-as-aulas' });
    const page = (await api('GET', `/api/public/store/p/${p1.store_slug}`)).body;
    expect(page).toMatchObject({ name: p1.name, description: 'Linha 1\nLinha 2', checkout_slug: '8931442' });
    expect(page.images).toContain('https://img.test/2.webp');
    expect((await api('GET', '/api/public/store/p/nao-existe')).status).toBe(404);
    // produto sem entrega cadastrada some da loja (o cliente pagaria e não receberia nada)
    const prodP1 = db.products.find((x) => x.id === P1)!;
    const savedDel = { t: prodP1.delivery_type, u: prodP1.delivery_url, m: prodP1.members_enabled };
    Object.assign(prodP1, { delivery_type: 'none', delivery_url: null, members_enabled: false });
    clearStoreCache();
    expect((await api('GET', '/api/public/store')).body.products).toHaveLength(0);
    expect((await as('owner', 'GET', '/api/admin/store/products')).body.products.find((x: any) => x.id === P1).has_delivery).toBe(false);
    Object.assign(prodP1, { delivery_type: savedDel.t, delivery_url: savedDel.u, members_enabled: savedDel.m });
    clearStoreCache();
    // produto escondido não vende pela loja
    const hidden = await api('POST', '/api/public/store/p/qualquer-coisa/buy', { customer: { name: 'Ana Lima', email: 'ana.loja@x.com', phone: '11955554444' } });
    expect(hidden.status).toBe(404);
    // compra pelo popup: Pix gerado na hora, pedido marcado como venda da loja
    const buy = await api('POST', `/api/public/store/p/${p1.store_slug}/buy`, { customer: { name: 'Ana Lima', email: 'ana.loja@x.com', phone: '11955554444' }, tracking: { utm_source: 'loja' } });
    expect(buy.status).toBe(201);
    expect(buy.body.order.pix_code).toBeTruthy();
    const o = db.orders.find((x) => x.public_token === buy.body.token)!;
    expect(o.tracking).toMatchObject({ store: p1.store_slug, utm_source: 'loja' });
    expect(o.total_cents).toBe(home.products[0].price_cents); // preço do checkout, nunca do navegador
    expect((await api('POST', `/api/public/store/p/${p1.store_slug}/buy`, { customer: { name: 'A', email: 'x', phone: '1' } })).status).toBe(400);
    // limpa
    for (const p of db.products) { delete p.store_visible; delete p.store_slug; delete p.category_id; delete p.store_featured; delete p.gallery; delete p.short_description; delete p.long_description; }
    db.store_categories = [];
    clearStoreCache();
  });

  it('Google Drive: chave só no servidor, testada ao salvar, e leitura de pasta pelo link', async () => {
    const { DRIVE_API } = await import('./services/drive.js');
    DRIVE_API.base = `${ext}/gdrive`;
    expect((await as('b', 'PUT', '/api/admin/integrations/google', { driveApiKey: 'AIzaChaveBoa_123' })).status).toBe(403);
    const bad = await as('owner', 'PUT', '/api/admin/integrations/google', { driveApiKey: 'AIzaChaveRuim_9' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/Chave inválida/);
    expect((await as('owner', 'PUT', '/api/admin/integrations/google', { driveApiKey: 'AIzaChaveBoa_123' })).status).toBe(200);
    const st = (await as('owner', 'GET', '/api/admin/integrations/google')).body;
    expect(st.configured).toBe(true);
    expect(JSON.stringify(st)).not.toContain('AIzaChaveBoa_123'); // a chave nunca volta inteira
    const t = (await as('owner', 'POST', '/api/admin/integrations/google/test', { folder: 'https://drive.google.com/drive/folders/PASTA1234567?usp=sharing' })).body;
    expect(t).toEqual({ ok: true, message: 'Chave funcionando: a pasta tem 2 subpasta(s) e 1 arquivo(s)' });
    const nf = (await as('owner', 'POST', '/api/admin/integrations/google/test', { folder: 'https://drive.google.com/drive/folders/OUTRA1234567' })).body;
    expect(nf.ok).toBe(false);
    expect(nf.message).toMatch(/não encontrada ou não compartilhada/);
    expect((await as('owner', 'PUT', '/api/admin/integrations/google', { driveApiKey: '' })).status).toBe(200);
  });

  it('Clube automático: nichos da loja viram seções e os produtos viram módulos com o link (atualiza e remove sozinho)', async () => {
    const CLUB = '00000000-0000-4000-8000-000000000003';
    const P1 = '00000000-0000-4000-8000-000000000001';
    const P2 = '00000000-0000-4000-8000-000000000002';
    const now = new Date().toISOString();
    db.store_categories = [
      { id: '0d000000-0000-4000-8000-0000000000a1', name: 'Alfabetização', slug: 'alfabetizacao', emoji: '🔤', sort: 0, active: true, created_at: now },
      { id: '0d000000-0000-4000-8000-0000000000a2', name: 'Odontologia', slug: 'odonto', emoji: null, sort: 1, active: true, created_at: now },
    ];
    const p1 = db.products.find((x) => x.id === P1)!;
    const p2 = db.products.find((x) => x.id === P2)!;
    const saved = [{ ...p1 }, { ...p2 }];
    Object.assign(p1, { category_id: '0d000000-0000-4000-8000-0000000000a1', delivery_type: 'link', delivery_url: 'https://drive.google.com/drive/folders/ETIQUETAS1' });
    Object.assign(p2, { category_id: '0d000000-0000-4000-8000-0000000000a2', delivery_type: 'link', delivery_url: 'https://drive.google.com/drive/folders/ODONTO1' });
    db.settings = db.settings.filter((x) => x.key !== 'club_auto');
    try {
      expect((await as('b', 'PUT', '/api/admin/members/club-auto', { product_id: CLUB, category_ids: [] })).status).toBe(403);
      const r = await as('owner', 'PUT', '/api/admin/members/club-auto', { product_id: CLUB, category_ids: ['0d000000-0000-4000-8000-0000000000a1'] });
      expect(r.status).toBe(200);
      expect(r.body.last_sync).toMatchObject({ added: 1, removed: 0 });
      const sec = db.member_sections.find((x) => x.product_id === CLUB && x.title === '🔤 Alfabetização')!;
      expect(sec).toBeTruthy();
      const mod = db.member_modules.find((x) => x.section_id === sec.id)!;
      expect(mod).toMatchObject({ product_id: CLUB, title: p1.name });
      const les = db.member_lessons.find((x) => x.module_id === mod.id)!;
      expect(les.attachments).toEqual([{ name: `Abrir ${p1.name}`, url: 'https://drive.google.com/drive/folders/ETIQUETAS1' }]);
      expect(db.member_modules.some((x) => x.title === p2.name && x.product_id === CLUB)).toBe(false); // Odontologia não marcada
      // link novo: atualiza (sem duplicar)
      p1.delivery_url = 'https://drive.google.com/drive/folders/ETIQUETAS2';
      const s2 = await as('owner', 'POST', '/api/admin/members/club-auto/sync', {});
      expect(s2.body.last_sync).toMatchObject({ added: 0, updated: 1 });
      expect(db.member_lessons.find((x) => x.module_id === mod.id)!.attachments[0].url).toBe('https://drive.google.com/drive/folders/ETIQUETAS2');
      expect(db.member_modules.filter((x) => x.product_id === CLUB && x.section_id === sec.id)).toHaveLength(1);
      // sem link: fica de fora e aparece na lista
      p1.delivery_url = null;
      const s3 = await as('owner', 'POST', '/api/admin/members/club-auto/sync', {});
      expect(s3.body.last_sync).toMatchObject({ removed: 1, skipped: [p1.name] });
      // desmarcar o nicho: a seção automática sai; seções feitas à mão continuam
      const manual = db.member_sections.filter((x) => x.product_id === CLUB && x.id !== sec.id).length;
      await as('owner', 'PUT', '/api/admin/members/club-auto', { product_id: CLUB, category_ids: [] });
      expect(db.member_sections.some((x) => x.id === sec.id)).toBe(false);
      expect(db.member_sections.filter((x) => x.product_id === CLUB).length).toBe(manual);
    } finally {
      Object.assign(p1, saved[0]);
      Object.assign(p2, saved[1]);
      delete p1.category_id;
      delete p2.category_id;
      db.store_categories = [];
      db.settings = db.settings.filter((x) => x.key !== 'club_auto');
    }
  });

  it('oferta do Clube: order bump 30% (só com Pix Automático), página de obrigado/e-mail/membros com desconto pelo link do canal', async () => {
    const P3 = '00000000-0000-4000-8000-000000000003';
    const CKC = '00000000-0000-4000-8000-0000000000e9';
    const now = new Date().toISOString();
    const p3 = db.products.find((x) => x.id === P3)!;
    const saved = { ...p3 };
    Object.assign(p3, { club: true, members_enabled: true, price_cents: 1000, active: true, org_id: OWNER_ORG });
    db.checkouts.push({ id: CKC, product_id: P3, org_id: OWNER_ORG, slug: '7777790', name: 'Clube', price_cents: null, active: true, provider: 'woovi', pix_expires_minutes: 30, theme: {}, fields: { phone: true }, tracking: {}, created_at: now });
    db.upsell_pages = (db.upsell_pages ?? []).filter((x) => x.slug !== 'clube-teste');
    db.upsell_pages.push({ id: '0e000000-0000-4000-8000-0000000000c1', slug: 'clube-teste', checkout_id: CKC, title: 'Clube', headline: 'Entre no Clube', cta_text: 'Quero', bullets: [], button_delay_seconds: 0, active: true, created_at: now, updated_at: now });
    const { clearCheckoutCache } = await import('./services/orders.js');
    const co = await import('./services/clubOffer.js');
    db.settings = db.settings.filter((x) => x.key !== 'club_offer');
    co.clearClubOfferCache();
    try {
      // painel: só o Super Admin; salvar cria o order bump do Clube (1º mês com 30%, depois o preço cheio)
      expect((await as('b', 'PUT', '/api/admin/club-offer', { enabled: true })).status).toBe(403);
      const put = await as('owner', 'PUT', '/api/admin/club-offer', { enabled: true, product_id: P3, page_slug: 'clube-teste' });
      expect(put.status).toBe(200);
      const bump = db.order_bumps.find((b) => b.id === put.body.config.bump_id)!;
      expect(bump).toMatchObject({ product_id: P3, price_cents: 700, compare_at_cents: 1000, recurring: true, recurring_price_cents: 1000, active: true });
      const view = (await as('owner', 'GET', '/api/admin/club-offer')).body;
      expect(view.prices).toEqual({ bump: 700, thanks: 800, members: 1000, email: 650 });
      // order bump: só aparece com o Pix Automático ligado (senão viraria compra única com acesso para sempre)
      expect(await co.clubBumpFor({ product: { club: false }, org_id: OWNER_ORG }, false)).toBeNull();
      expect((await co.clubBumpFor({ product: { club: false }, org_id: OWNER_ORG }, true))?.id).toBe(bump.id);
      expect(await co.clubBumpFor({ product: { club: true }, org_id: OWNER_ORG }, true)).toBeNull(); // nunca no checkout do próprio Clube
      clearCheckoutCache();

      // compra paga de outro produto (sem upsell próprio: o do produto tem prioridade)
      const ownUps = (db.upsells ?? []).filter((u) => u.active);
      ownUps.forEach((u) => (u.active = false));
      const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Bia Clube', email: 'bia.clube@x.com', phone: '11955557777' }, bump_ids: [], tracking: {} });
      const o = db.orders.find((x) => x.public_token === r.body.token)!;
      charges.get(o.id)!.status = 'COMPLETED';
      await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o.id } });
      await settle();
      // página de obrigado: sem upsell próprio → página de vendas do Clube
      const pub = (await api('GET', `/api/public/orders/${r.body.token}`)).body;
      expect(pub.upsell?.page_slug).toBe('clube-teste');
      ownUps.forEach((u) => (u.active = true));
      // desconto da página de obrigado (?o= pedido pago): 20% no 1º mês
      const pre = (await api('GET', `/api/public/offers/clube-teste/prefill?o=${r.body.token}`)).body;
      expect(pre.discount).toMatchObject({ first_cents: 800, channel: 'thanks' });
      expect((await api('GET', '/api/public/offers/clube-teste/prefill?co=falso.e.123.abc')).body.discount).toBeNull();
      // link do e-mail (assinado): desconto + compra a um toque, com o cupom aplicado no servidor
      const tok = co.channelToken(o.customer_id, 'email');
      expect((await api('GET', `/api/public/offers/clube-teste/prefill?co=${tok}`)).body).toMatchObject({ customer: { email: 'bia.clube@x.com' }, discount: { first_cents: 650, channel: 'email' } });
      const buy = await api('POST', '/api/public/offers/clube-teste/buy', { co: tok, tracking: {} });
      expect(buy.status).toBe(201);
      const ob = db.orders.find((x) => x.public_token === buy.body.token)!;
      expect(ob.total_cents).toBe(650);
      // cupom do canal não vale digitado no checkout
      const code = db.coupons.find((c) => /^CLUBE-/.test(c.code))!.code;
      expect((await api('POST', '/api/public/orders', { checkout_slug: '7777790', customer: { name: 'Zé Silva', email: 'ze.cupom@x.com', phone: '11955550001' }, bump_ids: [], coupon_code: code, tracking: {} })).status).toBe(400);

      // e-mail: só para quem pagou há mais de 2 h (e uma vez só)
      const { sendClubOfferEmails } = co;
      expect(await sendClubOfferEmails(Date.now())).toBe(0);
      o.paid_at = new Date(Date.now() - 3 * 3600_000).toISOString();
      db.events = db.events.filter((e) => e.type !== 'club_offer_email');
      const prov = o.provider;
      o.provider = 'stripe'; // compra internacional: não oferece o Clube (português, Pix)
      await sendClubOfferEmails(Date.now());
      expect(db.events.filter((e) => e.type === 'club_offer_email' && e.session_id === o.customer_id)).toHaveLength(0);
      o.provider = prov;
      await sendClubOfferEmails(Date.now());
      expect(db.events.filter((e) => e.type === 'club_offer_email' && e.session_id === o.customer_id)).toHaveLength(1);
      expect(db.integration_logs.some((l) => l.event === 'club_offer' && l.order_id === o.id)).toBe(true);
      await sendClubOfferEmails(Date.now());
      expect(db.events.filter((e) => e.type === 'club_offer_email' && e.session_id === o.customer_id)).toHaveLength(1); // 1 a cada 7 dias

      // área de membros: o Clube em primeiro na vitrine, com o selo e o link do canal
      const { memberHome } = await import('./services/members.js');
      const home = await memberHome(o.customer_id);
      expect(home.extras[0]).toMatchObject({ id: P3, badge: '🔥 Mais vendido', price_cents: 1000 });
      expect(home.extras[0].checkout_url).toMatch(/\/oferta\/clube-teste\?co=/);
    } finally {
      Object.assign(p3, saved);
      delete p3.club;
      db.checkouts = db.checkouts.filter((c) => c.id !== CKC);
      db.upsell_pages = db.upsell_pages.filter((x) => x.slug !== 'clube-teste');
      db.settings = db.settings.filter((x) => x.key !== 'club_offer');
      // pedidos deste teste não entram nos testes seguintes (ex.: compradores antigos)
      const ids = new Set(db.customers.filter((c) => ['bia.clube@x.com', 'ze.cupom@x.com'].includes(c.email)).map((c) => c.id));
      db.orders = db.orders.filter((x) => !ids.has(x.customer_id));
      db.order_bumps = db.order_bumps.filter((b) => b.product_id !== P3 || !b.recurring);
      co.clearClubOfferCache();
      clearCheckoutCache();
    }
  });

  it('e-mail para contatos importados: produto da loja + Clube 35%, envio gradual (cota do dia, 1 por contato, horário), descadastro e link com desconto', async () => {
    const P1 = '00000000-0000-4000-8000-000000000001';
    const P3 = '00000000-0000-4000-8000-000000000003';
    const CKC = '00000000-0000-4000-8000-0000000000ea';
    const now0 = new Date().toISOString();
    const p1 = db.products.find((x) => x.id === P1)!;
    const p3 = db.products.find((x) => x.id === P3)!;
    const saved = { p1: { ...p1 }, p3: { ...p3 } };
    Object.assign(p1, { store_visible: true, store_slug: 'pack-etiquetas', delivery_type: 'link', delivery_url: 'https://drive.google.com/x', short_description: 'Etiquetas novas para 2026. Editáveis no Canva.' });
    Object.assign(p3, { club: true, members_enabled: true, price_cents: 1000, active: true, org_id: OWNER_ORG });
    db.checkouts.push({ id: CKC, product_id: P3, org_id: OWNER_ORG, slug: '7777791', name: 'Clube', price_cents: null, active: true, provider: 'woovi', pix_expires_minutes: 30, theme: {}, fields: { phone: true }, tracking: {}, created_at: now0 });
    db.upsell_pages = (db.upsell_pages ?? []).filter((x) => x.slug !== 'clube-imp');
    db.upsell_pages.push({ id: '0e000000-0000-4000-8000-0000000000c2', slug: 'clube-imp', checkout_id: CKC, title: 'Clube', headline: 'Entre no Clube', cta_text: 'Quero', bullets: [], button_delay_seconds: 0, active: true, created_at: now0, updated_at: now0 });
    const savedContacts = db.email_contacts;
    const mk = (n: number, product: string, date: string) => ({ id: `0f000000-0000-4000-8000-00000000000${n}`, phone: `55119000000${n}`, name: `Contato ${n}`, first_name: `Contato${n}`, email: `imp${n}@x.com`, last_product: product, last_purchase: date, status: 'pending', list_name: 'Woo', created_at: now0 });
    db.email_contacts = [mk(1, p1.name, '2026-11-01'), mk(2, 'Produto Antigo Que Não Existe', '2026-10-01'), mk(3, p1.name, '2026-09-01'), mk(4, p1.name, '2026-08-01')];
    db.events.push({ type: 'email_unsubscribe', session_id: 'imp3@x.com', data: {}, created_at: now0 });
    const co = await import('./services/clubOffer.js');
    db.settings = db.settings.filter((x) => x.key !== 'club_offer');
    co.clearClubOfferCache();
    db.events = db.events.filter((e) => e.type !== 'imported_email');
    const noon = Date.UTC(2026, 10, 28, 15, 0, 0); // 12h em São Paulo
    try {
      // desligado: nada sai; prévia/teste vai só para o e-mail informado
      expect(await co.sendImportedEmails(noon)).toBe(0);
      const putR = await as('owner', 'PUT', '/api/admin/club-offer', { enabled: false, product_id: P3, page_slug: 'clube-imp', imported: { enabled: true, startPerDay: 2, rampPerDay: 1, maxPerDay: 10 } });
      expect(putR.status, JSON.stringify(putR.body)).toBe(200);
      const mail = await co.returningEmailFor(db.email_contacts[0] as any);
      expect(mail!.product).toMatchObject({ name: p1.name, url: expect.stringMatching(/\/c\/[a-z0-9-]+\?ct=[^&]+&utm_source=email/), bullets: ['Etiquetas novas para 2026', 'Editáveis no Canva'] });
      // checkout já preenchido pelo código do link (sem dado pessoal na URL)
      const ckUrl = mail!.product!.url;
      expect(ckUrl).not.toContain('imp1');
      const ct = ckUrl.match(/ct=([^&]+)/)![1];
      const slug = ckUrl.match(/\/c\/([^?]+)/)![1];
      expect((await api('GET', `/api/public/checkouts/${slug}/prefill?ct=${ct}`)).body).toEqual({ customer: { name: 'Contato 1', email: 'imp1@x.com', phone: '1190000001' } });
      expect((await api('GET', `/api/public/checkouts/${slug}/prefill?ct=${ct.slice(0, -1)}${ct.endsWith('0') ? '1' : '0'}`)).body.customer).toBeNull(); // código adulterado
      expect((await api('GET', `/api/public/checkouts/${slug}/prefill?ct=${co.channelToken('0f000000-0000-4000-8000-000000000001', 'email')}`)).body.customer).toBeNull(); // só código de contato da lista
      expect(mail!.club).toMatchObject({ percent: 35, firstCents: 650, monthlyCents: 1000 });
      expect((await co.returningEmailFor(db.email_contacts[1] as any))!.product).toBeNull(); // produto que não existe mais: só o Clube
      // fora do horário: espera
      expect(await co.sendImportedEmails(Date.UTC(2026, 10, 28, 2, 0, 0))).toBe(0);
      // 1º dia: cota 2, mais recentes primeiro
      await co.sendImportedEmails(noon);
      const sentTo = () => db.events.filter((e) => e.type === 'imported_email').map((e) => e.session_id);
      expect(sentTo()).toEqual(['c:0f000000-0000-4000-8000-000000000001', 'c:0f000000-0000-4000-8000-000000000002']);
      expect(db.integration_logs.filter((l) => l.event === 'imported_email').length).toBe(2);
      await co.sendImportedEmails(noon + 600_000);
      expect(sentTo()).toHaveLength(2); // cota do dia cheia
      // dia seguinte: cota 3; o descadastrado é marcado mas não recebe
      await co.sendImportedEmails(noon + 86_400_000);
      expect(sentTo()).toHaveLength(4);
      expect(db.integration_logs.filter((l) => l.event === 'imported_email').length).toBe(3);
      // link do e-mail: dados do contato já preenchidos + 35% no 1º mês, mesmo com a oferta geral desligada
      const tok = mail!.club.url.match(/co=([^&]+)/)![1];
      const pre = (await api('GET', `/api/public/offers/clube-imp/prefill?co=${tok}`)).body;
      expect(pre).toMatchObject({ customer: { email: 'imp1@x.com', name: 'Contato 1' }, discount: { first_cents: 650, channel: 'email' } });
      const stats = (await as('owner', 'GET', '/api/admin/club-offer')).body.imported;
      expect(stats).toMatchObject({ sent: 4, contacts: 4, remaining: 0 });
      // sequência: quem não comprou recebe o 2º e, depois, o 3º e-mail (Clube com desconto maior, só pelo link)
      const cur = (await as('owner', 'GET', '/api/admin/club-offer')).body.config.imported;
      const putF = await as('owner', 'PUT', '/api/admin/email-list/sending', { ...cur, followup: { enabled: true, days2: 3, days3: 7, clubPercent: 50 } });
      expect(putF.status, JSON.stringify(putF.body)).toBe(200);
      co.clearClubOfferCache();
      const t2 = Date.now() + 4 * 86_400_000;
      const t2noon = t2 - (t2 % 86_400_000) + 15 * 3600_000; // 12h em Brasília, 4 dias depois
      const fsent = () => db.events.filter((e) => e.type === 'imported_followup' && !e.data?.skipped).map((e) => `${e.data.step}:${e.session_id.slice(-1)}`);
      expect(await co.sendImportedFollowups(t2noon)).toBe(3); // contatos 1, 2 e 4 (o 3 se descadastrou)
      expect(fsent().sort()).toEqual(['2:1', '2:2', '2:4']);
      expect(await co.sendImportedFollowups(t2noon)).toBe(0); // não repete e o 3º espera o intervalo
      expect(await co.sendImportedFollowups(t2noon + 4 * 86_400_000)).toBe(3);
      expect(fsent().filter((x) => x.startsWith('3:'))).toHaveLength(3);
      const tokF = co.channelToken('0f000000-0000-4000-8000-000000000001', 'email', 3, true, true);
      const preF = (await api('GET', `/api/public/offers/clube-imp/prefill?co=${tokF}`)).body;
      expect(preF).toMatchObject({ customer: { email: 'imp1@x.com' }, discount: { first_cents: 500 } }); // 50% no 1º mês
    } finally {
      Object.assign(p1, saved.p1);
      Object.assign(p3, saved.p3);
      for (const k of ['store_visible', 'store_slug', 'short_description']) if (!(k in saved.p1)) delete p1[k];
      delete p3.club;
      db.email_contacts = savedContacts;
      db.checkouts = db.checkouts.filter((c) => c.id !== CKC);
      db.upsell_pages = db.upsell_pages.filter((x) => x.slug !== 'clube-imp');
      db.settings = db.settings.filter((x) => x.key !== 'club_offer');
      db.events = db.events.filter((e) => e.type !== 'imported_email' && e.type !== 'imported_followup' && e.session_id !== 'imp3@x.com');
      co.clearClubOfferCache();
    }
  });

  it('produtor cria o próprio produto e não enxerga nada da Prime', async () => {
    const created = await as('b', 'POST', '/api/admin/products', { name: 'Curso do B', price_cents: 990, delivery_type: 'link', delivery_url: 'https://drive.google.com/b', active: true });
    expect(created.status).toBe(201);
    const p = db.products.find((x) => x.name === 'Curso do B')!;
    expect(p.org_id).toBe(B_ORG);
    bSlug = created.body.checkout.slug;
    expect(db.checkouts.find((c) => c.slug === bSlug)!.org_id).toBe(B_ORG);
    // bump do B (produto e bump dele)
    db.products.push({ id: B_BUMP_PRODUCT, org_id: B_ORG, number: 9001, name: 'Bônus do B', price_cents: 490, active: true, delivery_type: 'link', delivery_url: 'https://drive.google.com/b2', created_at: new Date().toISOString() });
    db.order_bumps.push({ id: B_BUMP, org_id: B_ORG, product_id: B_BUMP_PRODUCT, title: 'Bônus do B', price_cents: 490, active: true, created_at: new Date().toISOString() });
    db.checkout_bumps.push({ checkout_id: db.checkouts.find((c) => c.slug === bSlug)!.id, bump_id: B_BUMP, sort: 0, org_id: B_ORG });

    const mine = await as('b', 'GET', '/api/admin/products');
    expect(mine.body.map((x: any) => x.name).sort()).toEqual(['Bônus do B', 'Curso do B']);
    const ownerList = await as('owner', 'GET', '/api/admin/products');
    expect(ownerList.body.map((x: any) => x.name)).not.toContain('Curso do B');
    // ids da Prime na URL não funcionam para o produtor
    expect((await as('b', 'GET', '/api/admin/products/00000000-0000-4000-8000-000000000001')).status).toBe(404);
    const ownerOrder = db.orders.find((o) => o.org_id === OWNER_ORG)!;
    expect((await as('b', 'POST', `/api/admin/orders/${ownerOrder.id}/sync`)).status).toBe(404);
    expect((await as('b', 'GET', '/api/admin/orders')).body.data).toHaveLength(0);
    // configurações globais e da plataforma: só o Super Admin
    for (const path of ['/api/admin/gateways', '/api/admin/whatsapp', '/api/admin/platform/producers', '/api/admin/team', '/api/admin/integrations']) expect((await as('b', 'GET', path)).status).toBe(403);
    expect((await as('owner', 'GET', '/api/admin/platform/producers')).status).toBe(200);
    const me = await as('b', 'GET', '/api/admin/me');
    expect(me.body).toMatchObject({ superAdmin: false, org: { id: B_ORG, owner: false, sellingEnabled: false } });
    expect((await as('owner', 'GET', '/api/admin/me')).body).toMatchObject({ superAdmin: true, org: { id: OWNER_ORG, owner: true } });
  });

  it('venda do produtor fica bloqueada até o Super Admin liberar o recebimento', async () => {
    const r = await api('POST', '/api/public/orders', { checkout_slug: bSlug, customer: { name: 'Caio Lima', email: 'caio@x.com', phone: '11911112222' }, bump_ids: [], tracking: {} });
    expect(r.status).toBe(503);
    // liberar exige gateway + recebedor
    expect((await as('owner', 'PUT', `/api/admin/platform/producers/${B_ORG}`, { split_enabled: true })).status).toBe(400);
    const ok = await as('owner', 'PUT', `/api/admin/platform/producers/${B_ORG}`, { pix_provider: 'woovi', recipient: { pix_key: 'b@produtor.com', name: 'Produtor B' }, split_enabled: true });
    expect(ok.status).toBe(200);
    // a conta proprietária não pode ser suspensa
    expect((await as('owner', 'PUT', `/api/admin/platform/producers/${OWNER_ORG}`, { status: 'suspended' })).status).toBe(400);
    expect(db.audit_logs.some((a) => a.action === 'producer.update' && a.target === B_ORG)).toBe(true);
  });

  it('comissão: R$ 0,99 por venda + R$ 0,40 por bump para o produtor; webhook repetido não duplica', async () => {
    // PayTracking do produtor (tokens isolados): só ele recebe as vendas dele
    expect((await as('b', 'POST', '/api/admin/webhooks', { name: 'PT do B', preset: 'paytracking', url: `${ext}/paytracking-b`, token: 'tok-b', secret: '', events: ['sale.pending', 'sale.approved'], active: true })).status).toBeLessThan(300);
    expect(db.settings.find((x) => x.key === `webhooks@${B_ORG}`)).toBeTruthy();
    expect(db.settings.find((x) => x.key === 'webhooks')!.value.items.map((w: any) => w.url)).not.toContain(`${ext}/paytracking-b`);

    const ptOwnerBefore = ptCalls.length;
    const r = await api('POST', '/api/public/orders', { checkout_slug: bSlug, customer: { name: 'Caio Lima', email: 'caio@x.com', phone: '11911112222' }, bump_ids: [B_BUMP], tracking: {} });
    expect(r.status).toBe(201);
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    expect(o.org_id).toBe(B_ORG);
    expect(o.total_cents).toBe(1480);
    expect(o.platform_fee_cents).toBe(99 + 40);
    expect(o.fee_snapshot).toMatchObject({ owner_exempt: false, fixedCents: 99, bumpCents: 40 });
    // split na Woovi: a parte do produtor (total − comissão) vai direto para a chave Pix dele
    expect(charges.get(o.id)!.body.splits).toEqual([{ pixKey: 'b@produtor.com', value: 1480 - 139 }]);
    expect(o.split_status).toBe('pending');
    expect(o.split_info).toMatchObject({ gateway: 'woovi' });
    charges.get(o.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o.id } });
    await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o.id } }); // repetido
    await settle();
    expect(o.status).toBe('paid');
    const led = db.ledger_entries.filter((l) => l.order_id === o.id);
    expect(led.map((l) => [l.type, l.amount_cents]).sort()).toEqual([['platform_fee', -139], ['sale', 1480]]);
    // rastreamento: foi para o PayTracking do B e não para o da Prime
    expect(ptB.some((p) => p.event === 'sale.approved' && p.body.transaction_id === o.id)).toBe(true);
    expect(ptCalls.slice(ptOwnerBefore).some((p) => p.body.transaction_id === o.id)).toBe(false);
    // WhatsApp da plataforma não é usado para vendas de produtores
    expect(waSent.some((w) => String(w.body?.number ?? '').includes('911112222'))).toBe(false);

    const fin = await as('b', 'GET', '/api/admin/finance');
    expect(fin.body).toMatchObject({ owner: false, gross_cents: 1480, platform_fees_cents: 139, net_estimated_cents: 1341 });
  });

  it('reembolso pela plataforma: devolve no gateway (Woovi) e marca; não repete; venda de produtor fica de fora', async () => {
    const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Lia Reembolso', email: 'lia.reemb@x.com', phone: '11977776666' }, bump_ids: [], tracking: {} });
    expect(r.status).toBe(201);
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    expect(o.provider).toBe('woovi');
    // pedido pendente: não reembolsa
    expect((await as('owner', 'POST', `/api/admin/orders/${o.id}/refund-gateway`, {})).status).toBe(400);
    charges.get(o.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o.id } });
    await settle();
    expect(o.status).toBe('paid');
    // como no banco real: venda comum da Prime vem com split_info {} e split_status "none" (não é repasse)
    o.split_info = {};
    o.split_status = 'none';
    const before = refundCalls.length;
    const ok = await as('owner', 'POST', `/api/admin/orders/${o.id}/refund-gateway`, { reason: 'pediu na garantia' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, gateway: 'woovi', status: 'IN_PROCESSING' });
    expect(refundCalls.slice(before)).toEqual([{ gateway: 'woovi', id: o.id, body: { correlationID: o.id.replace(/-/g, ''), comment: 'pediu na garantia' } }]);
    expect(o.status).toBe('refunded');
    expect(db.ledger_entries.filter((l) => l.order_id === o.id && l.type === 'refund')).toHaveLength(1);
    expect(db.events.some((e) => e.order_id === o.id && e.type === 'refund' && e.data.gateway === 'woovi')).toBe(true);
    expect(db.audit_logs.some((a) => a.action === 'order.refund' && a.target === o.id)).toBe(true);
    // de novo: já reembolsado, nada vai ao gateway
    expect((await as('owner', 'POST', `/api/admin/orders/${o.id}/refund-gateway`, {})).status).toBe(400);
    expect(refundCalls.length).toBe(before + 1);
    // venda só MARCADA (botão antigo) e ainda não devolvida: o "Devolver o dinheiro" devolve agora, sem lançar o estorno de novo
    const r2 = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Lia Reembolso', email: 'lia.reemb@x.com', phone: '11977776666' }, bump_ids: [], tracking: {} });
    const o2 = db.orders.find((x) => x.public_token === r2.body.token)!;
    charges.get(o2.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o2.id } });
    await settle();
    expect((await as('owner', 'POST', `/api/admin/orders/${o2.id}/refund`)).status).toBe(200); // só marcou
    expect(o2.status).toBe('refunded');
    expect(refundCalls.length).toBe(before + 1); // marcar não devolve nada
    const back = await as('owner', 'POST', `/api/admin/orders/${o2.id}/refund-gateway`, {});
    expect(back.status).toBe(200);
    expect(refundCalls.length).toBe(before + 2);
    expect(db.ledger_entries.filter((l) => l.order_id === o2.id && l.type === 'refund')).toHaveLength(1);
    expect((await as('owner', 'POST', `/api/admin/orders/${o2.id}/refund-gateway`, {})).body.error).toMatch(/já foi devolvido/);
    expect(refundCalls.length).toBe(before + 2);

    // venda de produtor (com split): recusada, sem chamar o gateway
    const bPaid = db.orders.find((x) => x.org_id === B_ORG && x.status === 'paid')!;
    const rb = await as('b', 'POST', `/api/admin/orders/${bPaid.id}/refund-gateway`, {});
    expect(rb.status).toBe(400);
    expect(rb.body.error).toMatch(/repasse/);
    expect(bPaid.status).toBe('paid');
    expect(refundCalls.length).toBe(before + 2);
  });

  it('reembolso Efí Pix: pega o endToEndId da cobrança, id fixo por pedido; pedido repetido consulta em vez de devolver de novo', async () => {
    const { efi } = await import('./providers/index.js');
    const calls: string[] = [];
    const realAuthed = (efi as any).authed;
    let first = true;
    (efi as any).authed = async (method: string, path: string, body?: any) => {
      calls.push(`${method} ${path}${body ? ` ${JSON.stringify(body)}` : ''}`);
      if (method === 'GET' && path.startsWith('/v2/cob/')) return { status: 'CONCLUIDA', pix: [{ endToEndId: 'E123', valor: '19.90' }] };
      if (method === 'PUT' && path.includes('/devolucao/')) {
        if (first) return (first = false), { id: 'abc', rtrId: 'D999', valor: '19.90', status: 'EM_PROCESSAMENTO' };
        throw Object.assign(new Error('Efí respondeu 409'), { efiStatus: 409, efiName: 'devolucao_id_duplicado' });
      }
      if (method === 'GET' && path.includes('/devolucao/')) return { id: 'abc', rtrId: 'D999', valor: '19.90', status: 'DEVOLVIDO' };
      throw new Error(`inesperado ${path}`);
    };
    try {
      expect(await efi.refundPix('txid123', 'pedidoabc')).toEqual({ id: 'D999', status: 'EM_PROCESSAMENTO', valorCents: 1990 });
      expect(calls).toContain('PUT /v2/pix/E123/devolucao/pedidoabc {"valor":"19.90"}');
      // segunda vez: a Efí diz "id já usado" → consulta a mesma devolução (não devolve de novo)
      expect(await efi.refundPix('txid123', 'pedidoabc')).toMatchObject({ id: 'D999', status: 'DEVOLVIDO' });
      expect(calls.at(-1)).toBe('GET /v2/pix/E123/devolucao/pedidoabc');
      // recusada pelo banco
      (efi as any).authed = async (method: string, path: string) => (path.startsWith('/v2/cob/') ? { pix: [{ endToEndId: 'E1', valor: '5.00' }] } : { status: 'NAO_REALIZADO', motivo: 'Saldo insuficiente' });
      await expect(efi.refundPix('t', 'x')).rejects.toThrow(/Saldo insuficiente/);
      // venda só marcada que você já devolveu à mão no painel da Efí: confere antes e NÃO devolve de novo
      const MID = '0d000000-0000-4000-8000-0000000000e1';
      db.orders.push({ id: MID, number: 99001, org_id: OWNER_ORG, status: 'refunded', provider: 'efi', payment_method: 'pix', provider_charge_id: 'txidjafeito', total_cents: 990, split_info: {}, split_status: 'none', checkout_id: null, created_at: new Date().toISOString() });
      const seen: string[] = [];
      (efi as any).authed = async (method: string, path: string) => {
        seen.push(`${method} ${path}`);
        return { status: 'CONCLUIDA', pix: [{ endToEndId: 'E9', valor: '9.90', devolucoes: [{ id: 'm1', status: 'DEVOLVIDO' }] }] };
      };
      const ra = await as('owner', 'POST', `/api/admin/orders/${MID}/refund-gateway`, {});
      expect(ra.status).toBe(400);
      expect(ra.body.error).toMatch(/já foi devolvida no painel/);
      expect(seen.some((x) => x.startsWith('PUT'))).toBe(false);
      expect(db.events.some((e) => e.order_id === MID && e.type === 'refund' && e.data.status === 'devolvido_por_fora')).toBe(true);
      db.orders = db.orders.filter((x) => x.id !== MID);
    } finally {
      (efi as any).authed = realAuthed;
    }
  });
  it('produtor: ofertas gerais da Prime (sequência, funil padrão, cupom de saída geral) não aparecem para ele', async () => {
    const r = await api('POST', '/api/public/orders', { checkout_slug: bSlug, customer: { name: 'Dora Reis', email: 'dora@x.com', phone: '11933334444' }, bump_ids: [], tracking: {} });
    expect(r.status).toBe(201);
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    charges.get(o.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o.id } });
    await settle();
    expect(o.status).toBe('paid');
    const offer = { active: true, offer_product_id: '00000000-0000-4000-8000-000000000003', price_cents: 990, compare_at_cents: null, headline: 'Espere!', title: '', description: '', image_url: null, cta_text: 'Quero' };
    db.settings.push({ key: 'funnel_sequence', value: { enabled: true, offers: [offer, null, null] } });
    db.settings.push({ key: 'exit_offer_all', value: { enabled: true, percent: 10, minutes: 15 } });
    const fn = await import('./services/funnels.js');
    const ex = await import('./services/exitOffer.js');
    fn.resetSequenceCache();
    ex.resetExitOfferAllCache();
    try {
      // pedido do produtor: nenhuma oferta da Prime na página de obrigado
      const pub = await api('GET', `/api/public/orders/${o.public_token}`);
      expect(pub.body.upsell).toBeNull();
      // cupom de saída "todos os checkouts" não vale no checkout do produtor
      expect((await api('POST', `/api/public/checkouts/${bSlug}/exit-offer`, {})).status).toBe(404);
    } finally {
      db.settings = db.settings.filter((x) => x.key !== 'funnel_sequence' && x.key !== 'exit_offer_all');
      fn.resetSequenceCache();
      ex.resetExitOfferAllCache();
    }
  });

  it('Prime (proprietária) não paga comissão em nenhum cenário', async () => {
    const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Dona Prime', email: 'cliente-prime@x.com', phone: '11933334444' }, bump_ids: ['00000000-0000-4000-8000-0000000000b1'], tracking: {} });
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    expect(o.org_id).toBe(OWNER_ORG);
    expect(o.platform_fee_cents).toBe(0);
    expect(o.fee_snapshot.owner_exempt).toBe(true);
    charges.get(o.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o.id } });
    await settle();
    expect(db.ledger_entries.filter((l) => l.order_id === o.id).map((l) => l.type)).toEqual(['sale']);
    expect(charges.get(o.id)!.body.splits).toBeUndefined(); // venda da Prime: sem split, recebe como sempre
    const fin = await as('owner', 'GET', '/api/admin/finance');
    expect(fin.body.owner).toBe(true);
    expect(fin.body.platform_fees_cents).toBe(0);
    // ninguém cria tabela de taxas para a conta proprietária
    expect((await as('owner', 'POST', '/api/admin/platform/fees', { org_id: OWNER_ORG, fixed_cents: 500, percent_bps: 0, bump_cents: 0 })).status).toBe(400);
    // produtor não cria taxas nem mexe em produtores
    expect((await as('b', 'POST', '/api/admin/platform/fees', { org_id: null, fixed_cents: 0, percent_bps: 0, bump_cents: 0 })).status).toBe(403);
  });

  it('nova tabela de taxas vale para as próximas vendas; as antigas mantêm a taxa da época', async () => {
    const before = db.orders.filter((x) => x.org_id === B_ORG).map((x) => [x.id, x.platform_fee_cents]);
    expect((await as('owner', 'POST', '/api/admin/platform/fees', { org_id: null, fixed_cents: 150, percent_bps: 100, bump_cents: 50 })).status).toBe(201);
    const r = await api('POST', '/api/public/orders', { checkout_slug: bSlug, customer: { name: 'Bia Nova', email: 'bia-nova@x.com', phone: '11955556666' }, bump_ids: [], tracking: {} });
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    expect(o.platform_fee_cents).toBe(150 + Math.round(990 * 0.01)); // R$ 1,50 + 1%
    for (const [id, fee] of before) expect(db.orders.find((x) => x.id === id)!.platform_fee_cents).toBe(fee);
  });

  it('cupom vale só no produtor que o criou', async () => {
    db.coupons.push({ id: '0b000000-0000-4000-8000-0000000000c9', org_id: B_ORG, code: 'BFIVE', type: 'fixed', value: 500, used_count: 0, min_cents: 0, active: true, created_at: new Date().toISOString() });
    expect((await api('POST', `/api/public/checkouts/${bSlug}/quote`, { bump_ids: [], coupon_code: 'BFIVE' })).body.discount_cents).toBe(500);
    expect((await api('POST', '/api/public/checkouts/8931442/quote', { bump_ids: [], coupon_code: 'BFIVE' })).body.coupon_error).toBeTruthy();
    expect((await api('POST', `/api/public/checkouts/${bSlug}/quote`, { bump_ids: [], coupon_code: 'DEZ' })).body.coupon_error).toBeTruthy();
  });

  it('cartão de crédito (Woovi): só quando o Super Admin liga; CPF obrigatório; página segura da Woovi; produtor sem split de cartão não vende no cartão', async () => {
    // desligado: não aparece e não é aceito
    expect((await api('GET', '/api/public/checkouts/8931442')).body.payment.card).toBeNull();
    expect((await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Lia Card', email: 'lia-card@x.com', phone: '11944445555', document: '52998224725' }, bump_ids: [], tracking: {}, payment_method: 'card' })).status).toBe(400);
    // produtor não liga o cartão
    expect((await as('b', 'PUT', '/api/admin/gateways/card', { enabled: true, provider: 'woovi', maxInstallments: 3 })).status).toBe(403);
    const on = await as('owner', 'PUT', '/api/admin/gateways/card', { enabled: true, provider: 'woovi', maxInstallments: 3 });
    expect(on.status).toBe(200);
    expect((await api('GET', '/api/public/checkouts/8931442')).body.payment.card).toEqual({ maxInstallments: 3, provider: 'woovi', efi: null });
    expect((await api('GET', `/api/public/checkouts/${bSlug}`)).body.payment.card).toBeNull(); // produtor: sem split de cartão
    // sem CPF: recusado
    expect((await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Lia Card', email: 'lia-card@x.com', phone: '11944445555' }, bump_ids: [], tracking: {}, payment_method: 'card' })).status).toBe(400);
    const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Lia Card', email: 'lia-card@x.com', phone: '11944445555', document: '529.982.247-25' }, bump_ids: [], tracking: {}, payment_method: 'card' });
    expect(r.status).toBe(201);
    expect(r.body.order).toMatchObject({ payment_method: 'card', pix_code: null });
    expect(r.body.order.card_url).toBe(`https://woovi.test/card/${db.orders.find((x) => x.public_token === r.body.token)!.id}`);
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    expect(charges.get(o.id)!.body).toMatchObject({ type: 'CREDIT_CARD', cardInstallments: 3, customer: { taxID: '52998224725' } });
    expect((await api('GET', `/api/public/orders/${r.body.token}`)).body).toMatchObject({ payment_method: 'card', card_url: o.card_checkout_url });
    charges.get(o.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { charge: { correlationID: o.id } });
    await settle();
    expect(o.status).toBe('paid');
    expect(db.ledger_entries.find((l) => l.order_id === o.id && l.type === 'sale')!.data).toMatchObject({ method: 'card' });
    // produtor no cartão: recusado (sem split de cartão)
    expect((await api('POST', '/api/public/orders', { checkout_slug: bSlug, customer: { name: 'Rui Card', email: 'rui-card@x.com', phone: '11944446666', document: '52998224725' }, bump_ids: [], tracking: {}, payment_method: 'card' })).status).toBe(400);
    await as('owner', 'PUT', '/api/admin/gateways/card', { enabled: false, provider: 'woovi', maxInstallments: 1 });
  });

  it('Stripe (internacional): só a chave no painel → conta conferida e webhook criado sozinhos; pedido sem CPF em dólar; webhook assinado; estorno; valor menor não aprova; produtor não usa', async () => {
    const buyer = { name: 'John Smith', email: 'john@usa.com' }; // cliente de fora: sem CPF e sem telefone brasileiro
    const intl = (slug: string, email = buyer.email, extra: Record<string, unknown> = { currency: 'usd', lang: 'en' }) => api('POST', '/api/public/orders', { checkout_slug: slug, customer: { ...buyer, email }, bump_ids: [], tracking: {}, payment_method: 'stripe', ...extra });
    const send = async (event: unknown, secret: string) => {
      const raw = JSON.stringify(event);
      const t = Math.floor(Date.now() / 1000);
      const sig = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
      return (await fetch(`${base}/api/webhooks/stripe`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${t},v1=${sig}` }, body: raw })).status;
    };
    // desligada: não aparece e não é aceita
    expect((await api('GET', '/api/public/checkouts/8931442')).body.payment.stripe).toBeNull();
    expect((await intl('8931442')).status).toBe(400);
    // produtor não mexe na Stripe; chave errada ou publicável é recusada sem salvar nada
    expect((await as('b', 'PUT', '/api/admin/gateways/stripe', { secretKey: 'sk_test_ChaveBoa1234567890', enabled: true })).status).toBe(403);
    expect((await as('owner', 'PUT', '/api/admin/gateways/stripe', { secretKey: 'pk_test_123456789012345', enabled: true })).status).toBe(400);
    const wrong = await as('owner', 'PUT', '/api/admin/gateways/stripe', { secretKey: 'sk_test_ChaveRuim1234567890', enabled: true });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toMatch(/Chave da Stripe inválida/);
    // cotação digitada à mão (só dólar) e margem 0 (o preço convertido é exatamente reais ÷ cotação)
    const on = await as('owner', 'PUT', '/api/admin/gateways/stripe', { secretKey: 'sk_test_ChaveBoa1234567890', enabled: true, rates: { usd: 5.4 }, margin: 0, autoRates: false });
    expect(on.status).toBe(200);
    expect(on.body.message).toMatch(/Conta Stripe conectada: Pacotes Premium \(BR, teste\).*Webhook criado/);
    expect(stripeHooks).toHaveLength(1);
    expect(stripeHooks[0].url).toBe('https://checkout.loja.com/api/webhooks/stripe');
    const secret = stripeHooks[0].secret;
    // painel: nunca devolve a chave nem o segredo do webhook
    const gw = await as('owner', 'GET', '/api/admin/gateways');
    expect(gw.body.stripe).toMatchObject({ configured: true, enabled: true, ready: true, live: false, rates: { usd: 5.4, eur: null }, margin: 0, autoRates: false, ratesSource: 'manual', hasWebhook: true, key_hint: '••••7890', account: { country: 'BR', name: 'Pacotes Premium' } });
    expect(JSON.stringify(gw.body)).not.toContain('ChaveBoa');
    expect(JSON.stringify(gw.body)).not.toContain(secret);
    // configurar o webhook de novo troca o antigo (sem duplicar na Stripe)
    expect((await as('owner', 'POST', '/api/admin/gateways/stripe/webhook')).status).toBe(200);
    expect(stripeHooks).toHaveLength(1);
    const secret2 = stripeHooks[0].secret;
    expect((await as('owner', 'POST', '/api/admin/gateways/stripe/test')).body).toMatchObject({ ok: true });

    // produto NÃO marcado como internacional: Stripe ligada, mas não aparece nem é aceita
    const P1 = '00000000-0000-4000-8000-000000000001';
    expect((await api('GET', '/api/public/checkouts/8931442')).body).toMatchObject({ international: false, payment: { stripe: null } });
    expect((await intl('8931442')).status).toBe(400);
    // marca como internacional no painel (editar produto)
    expect((await as('owner', 'PUT', `/api/admin/products/${P1}`, { international: true })).status).toBe(200);
    expect(db.products.find((x) => x.id === P1)!.international).toBe(true);
    // produtor com produto internacional continua sem Stripe (a conta Stripe é da Prime)
    const bProd = db.products.find((x) => x.id === db.checkouts.find((c) => c.slug === bSlug)!.product_id)!;
    bProd.international = true;

    // checkout: opção "Internacional" (com moeda e cotação para mostrar o preço em US$) só nos produtos da Prime
    expect((await api('GET', '/api/public/checkouts/8931442')).body).toMatchObject({ international: true, payment: { stripe: { rates: { usd: 5.4, eur: null }, margin: 0, default: 'auto', prices: { usd: null, eur: null } } } });
    expect((await api('GET', `/api/public/checkouts/${bSlug}`)).body.payment.stripe).toBeNull();
    expect((await intl(bSlug, 'john-b@usa.com')).status).toBe(400);

    // pedido: sem CPF/telefone, página da Stripe em dólar (R$ 19,99 ÷ 5,40 = US$ 3,71)
    const r = await intl('8931442');
    expect(r.status).toBe(201);
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    expect(o).toMatchObject({ provider: 'stripe', payment_method: 'card', status: 'pending', total_cents: 1999 });
    expect(r.body.order).toMatchObject({ payment_method: 'card', pix_code: null, card_url: `https://stripe.test/pay/${o.provider_charge_id}` });
    const sess = stripeSessions.get(o.provider_charge_id)!;
    expect(sess.form.get('line_items[0][price_data][currency]')).toBe('usd');
    expect(sess.form.get('line_items[0][price_data][unit_amount]')).toBe('371');
    expect(sess.form.get('success_url')).toBe(`https://checkout.loja.com/pedido/${o.public_token}`);
    expect(sess.form.get('metadata[order_id]')).toBe(o.id);
    expect(sess.form.get('customer_email')).toBe('john@usa.com');
    expect(sess.form.has('payment_method_types[0]')).toBe(false); // recusado pelas versões novas da API da Stripe

    // aviso sem assinatura certa: recusado e nada muda
    sess.status = 'complete';
    sess.payment_status = 'paid';
    const ev = { type: 'checkout.session.completed', data: { object: { id: o.provider_charge_id } } };
    expect(await send(ev, 'whsec_falso')).toBe(400);
    expect(await send(ev, secret)).toBe(400); // segredo antigo (webhook recriado)
    await settle();
    expect(o.status).toBe('pending');
    // aviso assinado → reconsulta na Stripe → pago, entregue e no livro-razão
    expect(await send(ev, secret2)).toBe(200);
    await settle();
    expect(o.status).toBe('paid');
    expect(db.ledger_entries.some((l) => l.order_id === o.id && l.type === 'sale')).toBe(true);
    // página do pedido: idioma do comprador (produto internacional), valores em US$ e sem upsell no Pix
    const page = (await api('GET', `/api/public/orders/${o.public_token}`)).body;
    expect(page).toMatchObject({ status: 'paid', checkout: { international: true }, intl: { currency: 'usd', lang: 'en', total: 371, discount: 0, lines: [{ name: 'Pack Etiquetas', cents: 371 }] }, upsell: null });
    expect(o.fx).toMatchObject({ currency: 'usd', total: 371 });
    // estorno feito na Stripe → pedido estornado
    sess.refunded = true;
    expect(await send({ type: 'charge.refunded', data: { object: { id: 'ch_1', payment_intent: `pi_${o.provider_charge_id}` } } }, secret2)).toBe(200);
    await settle();
    expect(o.status).toBe('refunded');

    // valor pago menor que o pedido: não aprova
    const r2 = await intl('8931442', 'mary@uk.com');
    const o2 = db.orders.find((x) => x.public_token === r2.body.token)!;
    const s2 = stripeSessions.get(o2.provider_charge_id)!;
    Object.assign(s2, { status: 'complete', payment_status: 'paid', amount_total: 100 });
    await send({ type: 'checkout.session.completed', data: { object: { id: o2.provider_charge_id } } }, secret2);
    await settle();
    expect(o2.status).toBe('pending');

    // ---------- moeda do comprador: euro sem cotação nem preço fixo é recusado
    expect((await intl('8931442', 'eu1@de.com', { currency: 'eur', lang: 'en' })).body.error).toMatch(/Moeda indisponível/);
    // "Buscar cotação de hoje" (Banco Central): dólar 5,40 e euro 6,00 (boletim de fechamento)
    const bcbR = await as('owner', 'POST', '/api/admin/gateways/stripe/rates');
    expect(bcbR.status).toBe(200);
    expect(bcbR.body.rates).toEqual({ usd: 5.4, eur: 6 });
    expect(bcbR.body.message).toMatch(/2 moedas locais atualizadas/);
    // margem 5%: o preço convertido fica 5% maior. Produto em € com preço fixo, bump convertido
    expect((await as('owner', 'PUT', '/api/admin/gateways/stripe', { margin: 5 })).status).toBe(200);
    expect((await as('owner', 'PUT', `/api/admin/products/${P1}`, { intl_currency: 'eur', price_eur_cents: 900 })).status).toBe(200);
    const pub2 = (await api('GET', '/api/public/checkouts/8931442')).body;
    expect(pub2.payment.stripe).toMatchObject({ rates: { usd: 5.4, eur: 6 }, margin: 5, default: 'eur', prices: { usd: null, eur: 900 } });
    expect(pub2.bumps[0]).toMatchObject({ price_cents: 990, prices: { usd: null, eur: null } });
    const BUMP = '00000000-0000-4000-8000-0000000000b1';
    // bump traduzido no painel: o espanhol vê o título em espanhol (no checkout e no pedido)
    expect((await as('owner', 'PUT', `/api/admin/bumps/${BUMP}`, { i18n: { es: { title: 'Bono Portadas', description: 'Portadas listas.' } } })).status).toBe(200);
    expect((await api('GET', '/api/public/checkouts/8931442')).body.bumps[0].i18n).toEqual({ es: { title: 'Bono Portadas', description: 'Portadas listas.' } });
    const eu = await intl('8931442', 'eu2@es.com', { currency: 'eur', lang: 'es', bump_ids: [BUMP] });
    expect(eu.status).toBe(201);
    const oEu = db.orders.find((x) => x.public_token === eu.body.token)!;
    // produto: € 9,00 (fixo) + bump: R$ 9,90 ÷ 6,00 × 1,05 = € 1,74 (arredondado para cima) = € 10,74; no painel continua em reais
    expect(oEu).toMatchObject({ total_cents: 1999 + 990, fx: { currency: 'eur', lang: 'es', subtotal: 1074, total: 1074, lines: [{ cents: 900 }, { name: 'Bono Portadas', cents: 174 }] } });
    const sEu = stripeSessions.get(oEu.provider_charge_id)!;
    expect(sEu.form.get('line_items[0][price_data][currency]')).toBe('eur');
    expect(sEu.form.get('line_items[0][price_data][unit_amount]')).toBe('1074');
    expect(eu.body.order.intl).toMatchObject({ currency: 'eur', total: 1074 });
    // preço fixo do bump em dólar vale no lugar da conversão; produto em dólar convertido: 1999 ÷ 5,40 × 1,05 = US$ 3,89
    expect((await as('owner', 'PUT', `/api/admin/bumps/${BUMP}`, { price_usd_cents: 199 })).status).toBe(200);
    const us = await intl('8931442', 'us2@usa.com', { currency: 'usd', lang: 'en', bump_ids: [BUMP] });
    const oUs = db.orders.find((x) => x.public_token === us.body.token)!;
    expect(oUs.fx).toMatchObject({ currency: 'usd', lines: [{ cents: 389 }, { cents: 199 }], total: 588 });
    expect(stripeSessions.get(oUs.provider_charge_id)!.form.get('line_items[0][price_data][unit_amount]')).toBe('588');
    // ---------- moeda local: México paga em peso mexicano, Chile em peso chileno (preço "redondo", arredondado para cima)
    expect((await api('GET', '/api/public/checkouts/8931442')).body.payment.stripe.local.sort()).toEqual(['clp', 'mxn']);
    const mx = await intl('8931442', 'mx@mx.com', { currency: 'mxn', lang: 'es' });
    expect(mx.status).toBe(201);
    const oMx = db.orders.find((x) => x.public_token === mx.body.token)!;
    // R$ 19,99 × 3,4 × 1,05 = MX$ 71,36 → MX$ 72 (peso inteiro)
    expect(oMx.fx).toMatchObject({ currency: 'mxn', total: 7200 });
    expect(stripeSessions.get(oMx.provider_charge_id)!.form.get('line_items[0][price_data][currency]')).toBe('mxn');
    expect(stripeSessions.get(oMx.provider_charge_id)!.form.get('line_items[0][price_data][unit_amount]')).toBe('7200');
    const cl = await intl('8931442', 'cl@cl.com', { currency: 'clp', lang: 'es', customer: { ...buyer, email: 'cl@cl.com', phone: '+56 9 3456 7812' } }); // celular do Chile
    const oCl = db.orders.find((x) => x.public_token === cl.body.token)!;
    // R$ 19,99 × 170 × 1,05 = CLP 3.568,2 → CLP 3.570; a Stripe recebe sem centavos
    expect(oCl.fx).toMatchObject({ currency: 'clp', total: 357000 });
    expect(stripeSessions.get(oCl.provider_charge_id)!.form.get('line_items[0][price_data][unit_amount]')).toBe('3570');
    // página de vendas: o mesmo preço do checkout (margem embutida) na moeda do país do visitante, liberado para outro site
    const lp = async (pais: string) => api('GET', `/api/public/precios?c=8931442,naoexiste&pais=${pais}`);
    // produto com moeda fixa (euro) no painel: todos veem em euro, como no checkout
    expect((await lp('MX')).body).toMatchObject({ currency: 'eur', prices: { '8931442': 9 } });
    const p1 = db.products.find((x) => x.id === P1)!;
    p1.intl_currency = 'auto'; // automático: moeda do país
    (await import('./services/orders.js')).clearCheckoutCache();
    const pMx = await lp('MX');
    expect((await fetch(`${base}/api/public/precios?c=8931442`, { headers: { Origin: 'https://etiquetas.exemplo.com' } })).headers.get('access-control-allow-origin')).toBe('*');
    expect(pMx.body).toMatchObject({ currency: 'mxn', decimals: 0, locale: 'es-MX', prices: { '8931442': 72 } }); // R$ 19,99 × 3,4 × 1,05 = 71,36 → 72 (igual ao pedido)
    expect((await lp('CL')).body).toMatchObject({ currency: 'clp', decimals: 0, step: 10, prices: { '8931442': 3570 } });
    expect((await lp('ES')).body).toMatchObject({ currency: 'eur', prices: { '8931442': 9 } }); // Espanha: euro (preço fixo)
    expect((await lp('US')).body).toMatchObject({ currency: 'usd', perUsd: 1, prices: { '8931442': 3.89 } }); // 19,99 ÷ 5,40 × 1,05
    expect((await lp('AR')).body.currency).toBe('usd'); // peso argentino sem cotação: dólar, como no checkout
    expect((await api('GET', '/api/public/precios?c=naoexiste')).status).toBe(404);
    p1.intl_currency = 'eur';
    (await import('./services/orders.js')).clearCheckoutCache();
    // checkout internacional: quem preencheu e saiu sem clicar em pagar recebe 1 lembrete (idioma e moeda dele) 1 h depois
    {
      const lr = await import('./services/leadRecovery.js');
      const lead = (b: Record<string, unknown>) => api('POST', '/api/public/checkouts/8931442/lead', b);
      expect((await lead({ session_id: 'sess-lead-0001', name: 'Ana', email: 'Ana.Lead@Mx.com', lang: 'es', currency: 'mxn' })).status).toBe(204);
      await lead({ session_id: 'sess-lead-0001', name: 'Ana Pérez', email: 'Ana.Lead@Mx.com', lang: 'es', currency: 'mxn' }); // corrigiu o nome: atualiza
      const ev = db.events.filter((e) => e.type === 'intl_lead' && e.session_id === 'sess-lead-0001');
      expect(ev).toHaveLength(1);
      expect(ev[0].data).toEqual({ email: 'ana.lead@mx.com', name: 'Ana Pérez', lang: 'es', currency: 'mxn' });
      await lead({ session_id: 'sess-lead-0002', name: 'Zé', email: 'ze.lead@x.com', lang: 'pt', currency: 'brl' }); // Brasil: não guarda
      expect(db.events.some((e) => e.type === 'intl_lead' && e.session_id === 'sess-lead-0002')).toBe(false);
      expect((await lead({ session_id: 'sess-lead-0003', email: 'nao-e-email', lang: 'es', currency: 'mxn' })).status).toBe(204); // inválido: ignora
      // outra pessoa preencheu e depois clicou em pagar (o pedido pendente tem a recuperação dele): não recebe este
      await lead({ session_id: 'sess-lead-0004', name: 'Luis', email: 'luis.lead@mx.com', lang: 'es', currency: 'mxn' });
      expect((await intl('8931442', 'luis.lead@mx.com', { currency: 'mxn', lang: 'es' })).status).toBe(201);
      expect(await lr.sendLeadRecoveries(Date.now())).toBe(0); // antes de 1 hora: espera
      const later = Date.now() + 61 * 60_000;
      await lr.sendLeadRecoveries(later);
      // 1 e-mail (o teste não tem SMTP: fica registrada a tentativa, sem pedido)
      expect(db.integration_logs.filter((l) => l.integration === 'email' && l.event === 'lead_recovery')).toEqual([expect.objectContaining({ order_id: null })]);
      expect(db.events.find((e) => e.type === 'intl_lead_email' && e.session_id === 'sess-lead-0001')!.data).toMatchObject({ lang: 'es', currency: 'mxn' });
      expect(db.events.find((e) => e.type === 'intl_lead_email' && e.session_id === 'sess-lead-0004')!.data.skipped).toBe('comprou');
      expect(await lr.sendLeadRecoveries(later)).toBe(0); // nunca repete
      // estatística do cartão: etapas aceitas (sem dado do cartão)
      expect((await api('POST', '/api/public/events', { checkout_slug: '8931442', type: 'pay_error', session_id: 'sess-lead-0001', data: { stage: 'confirm', code: 'card_declined', decline_code: 'insufficient_funds' } })).status).toBe(204);
      expect(db.events.some((e) => e.type === 'pay_error' && e.data.decline_code === 'insufficient_funds')).toBe(true);
    }
    // conta Stripe sem peso mexicano: o pedido é refeito em dólar na hora (o comprador segue pagando)
    stripeRejectCurrencies.add('mxn');
    const mx2 = await intl('8931442', 'mx2@mx.com', { currency: 'mxn', lang: 'es' });
    expect(mx2.status).toBe(201);
    const oMx2 = db.orders.find((x) => x.public_token === mx2.body.token)!;
    expect(oMx2.fx).toMatchObject({ currency: 'usd', total: 389 }); // R$ 19,99 ÷ 5,40 × 1,05
    expect(mx2.body.order.intl).toMatchObject({ currency: 'usd', total: 389 });
    expect(stripeSessions.get(oMx2.provider_charge_id)!.form.get('line_items[0][price_data][currency]')).toBe('usd');
    expect(db.integration_logs.some((l) => l.order_id === oMx2.id && l.event === 'currency_fallback' && /MXN/.test(l.message))).toBe(true);
    stripeRejectCurrencies.clear();
    // moeda sem cotação (peso argentino) ou inventada: recusa
    expect((await intl('8931442', 'ar@ar.com', { currency: 'ars', lang: 'es' })).body.error).toMatch(/Moeda indisponível/);
    expect((await intl('8931442', 'xx@xx.com', { currency: 'xyz', lang: 'es' })).status).toBe(400);
    // pago em peso chileno: o valor da Stripe (sem centavos) bate com o pedido → aprovado
    Object.assign(stripeSessions.get(oCl.provider_charge_id)!, { status: 'complete', payment_status: 'paid', amount_total: 3570 });
    await send({ type: 'checkout.session.completed', data: { object: { id: oCl.provider_charge_id } } }, secret2);
    await settle();
    expect(oCl.status).toBe('paid');
    const ptCl = ptCalls.find((c) => c.body?.transaction_id === oCl.id && c.event === 'sale.approved')!;
    expect(ptCl.body).toMatchObject({ currency: 'CLP', value: 3570, customer: { country: expect.any(String) } });
    // acesso pelo WhatsApp no idioma do comprador, valor na moeda paga e número do Chile como está
    const waCl = waSent.filter((w) => w.body?.number === '56934567812');
    expect(waCl).toHaveLength(1);
    expect(waCl[0].body.text).toMatch(/\$3\.570 CLP/);
    expect(waCl[0].body.text).toMatch(/SALIR/);
    expect(waCl[0].body.text).toMatch(/\*hola\*/);
    expect(waCl[0].body.text).not.toMatch(/Pix|Olá|Oi,|R\$/);
    // recuperação da compra internacional pendente: WhatsApp em espanhol, link de volta ao checkout dele, sem Pix
    {
      const mxp = await intl('8931442', 'mxrec@mx.com', { currency: 'mxn', lang: 'es', customer: { ...buyer, email: 'mxrec@mx.com', phone: '+52 55 1234 9876' } });
      const oMxp = db.orders.find((x) => x.public_token === mxp.body.token)!;
      const rec = await as('owner', 'POST', `/api/admin/orders/${oMxp.id}/recovery-email`);
      expect(rec.body.message).toMatch(/WhatsApp enviado \(1º lembrete\)/);
      const m = waSent.filter((w) => w.body?.number === '525512349876');
      expect(m).toHaveLength(1); // só o lembrete (sem mensagem de código Pix)
      expect(m[0].body.text).toMatch(/\/c\/8931442\?lang=es&moeda=mxn&utm_source=recovery&utm_medium=whatsapp/);
      expect(m[0].body.text).toMatch(/MXN/);
      expect(m[0].body.text).toMatch(/SALIR/);
      expect(m[0].body.text).not.toMatch(/Pix|Olá|Oi,|R\$/);
    }
    // pago na moeda certa: aprova e registra o total em reais
    Object.assign(sEu, { status: 'complete', payment_status: 'paid', amount_total: 1074 });
    await send({ type: 'checkout.session.completed', data: { object: { id: oEu.provider_charge_id } } }, secret2);
    await settle();
    expect(oEu.status).toBe('paid');
    expect(oEu.tracking).toMatchObject({ paid_currency: 'EUR', paid_amount_minor: 1074 });
    // venda internacional paga: sem nota fiscal automática
    expect((db.invoices ?? []).filter((i) => i.order_id === oEu.id || i.order_id === oCl.id)).toHaveLength(0);
    // preço local da Stripe (Adaptive Pricing): pedido em US$ 5,88, cliente do México pagou MX$ 105,00 → aprova
    // (o valor original vem em currency_conversion) e a venda vai para a PayTracking/Meta na moeda paga (MXN)
    const sUs = stripeSessions.get(oUs.provider_charge_id)!;
    Object.assign(sUs, { status: 'complete', payment_status: 'paid', currency: 'mxn', amount_total: 10500, currency_conversion: { source_currency: 'usd', amount_total: 588, fx_rate: '17.85' } });
    await send({ type: 'checkout.session.completed', data: { object: { id: oUs.provider_charge_id } } }, secret2);
    await settle();
    expect(oUs.status).toBe('paid');
    expect(oUs.tracking).toMatchObject({ paid_currency: 'MXN', paid_amount_minor: 10500 });
    expect(ptCalls.filter((c) => c.body?.transaction_id === oUs.id).find((c) => c.event === 'sale.approved')!.body).toMatchObject({ currency: 'MXN', value: 105, value_brl: oUs.total_cents / 100 });
    expect((await api('GET', `/api/public/orders/${oUs.public_token}`)).body.paid).toEqual({ currency: 'MXN', value: 105 }); // Pixel do navegador manda o mesmo
    // pedido sem moeda (versão antiga do checkout): cobra em reais
    const old = await intl('8931442', 'old@x.com', {});
    expect(stripeSessions.get(db.orders.find((x) => x.public_token === old.body.token)!.provider_charge_id)!.form.get('line_items[0][price_data][currency]')).toBe('brl');

    // ---------- checkout transparente: chave publicável no painel → cartão confirmado no próprio checkout
    expect((await as('owner', 'PUT', '/api/admin/gateways/stripe', { publishableKey: 'pk_live_Publica1234567890' })).body.error).toMatch(/mesmo modo/);
    expect((await as('owner', 'PUT', '/api/admin/gateways/stripe', { publishableKey: 'sk_test_Errada1234567890' })).status).toBe(400);
    const pkOn = await as('owner', 'PUT', '/api/admin/gateways/stripe', { publishableKey: 'pk_test_Publica1234567890' });
    expect(pkOn.status).toBe(200);
    expect(pkOn.body.message).toMatch(/Webhook criado.*Checkout transparente ligado/);
    // Apple Pay / Google Pay: domínio do checkout cadastrado sozinho na Stripe ao ligar o transparente
    expect(pkOn.body.message).toMatch(/Apple Pay ainda não ativo \(domínio ainda em verificação\)/);
    expect(stripeDomains.map((d) => d.domain_name)).toEqual([new URL(process.env.PUBLIC_URL!).hostname]);
    expect((await as('owner', 'GET', '/api/admin/gateways')).body.stripe.wallets).toMatchObject({ applePay: 'inactive', googlePay: 'active' });
    expect((await as('b', 'POST', '/api/admin/gateways/stripe/wallets')).status).toBe(403); // produtor não mexe na Stripe
    const wal = await as('owner', 'POST', '/api/admin/gateways/stripe/wallets'); // "Ativar Apple Pay": confere de novo, sem duplicar
    expect(wal.body).toMatchObject({ ok: true, wallets: { applePay: 'active', googlePay: 'active' } });
    expect(wal.body.message).toBe('Apple Pay e Google Pay ativo no checkout.');
    expect(stripeDomains).toHaveLength(1);
    expect(stripeDomains[0].checks).toBe(1);
    expect((await as('owner', 'GET', '/api/admin/gateways')).body.stripe.wallets.applePay).toBe('active');
    const secret3 = stripeHooks[0].secret; // webhook recriado com os avisos da cobrança direta
    expect(secret3).not.toBe(secret2);
    expect((await as('owner', 'GET', '/api/admin/gateways')).body.stripe.publishableKey).toBe('pk_test_Publica1234567890');
    expect((await api('GET', '/api/public/checkouts/8931442')).body.payment.stripe.pk).toBe('pk_test_Publica1234567890');
    // estrangeiro: o HTML já manda o navegador baixar o cartão da Stripe junto com a página; brasileiro não
    const fsx = await import('node:fs');
    const pathx = await import('node:path');
    if (fsx.existsSync(pathx.resolve(__dirname, '../../web/dist/index.html'))) {
      const htmlFrom = (ip: string) => fetch(`${base}/checkout?produto_id=8931442`, { headers: { 'X-Forwarded-For': ip } }).then((r) => r.text());
      expect(await htmlFrom('8.8.8.8')).toContain('<link rel="preload" as="script" href="https://js.stripe.com/v3/" />');
      expect(await htmlFrom('2804:14c:5b81:8b1c::1')).not.toContain('js.stripe.com');
    }
    // telefone opcional do estrangeiro: chega completo com o país (+1)
    const em = await intl('8931442', 'direct@usa.com', { currency: 'usd', lang: 'en', embedded: true, customer: { ...buyer, email: 'direct@usa.com', phone: '+1 212 555 1234' } });
    expect(em.status).toBe(201);
    const oEm = db.orders.find((x) => x.public_token === em.body.token)!;
    expect(oEm.provider_charge_id).toMatch(/^pi_direct_/);
    expect(em.body.order).toMatchObject({ card_url: null, stripe_client_secret: `${oEm.provider_charge_id}_secret_abc`, intl: { currency: 'usd', total: 389 } });
    const pi = stripeIntents.get(oEm.provider_charge_id)!;
    expect(pi.form.get('amount')).toBe('389');
    expect(pi.form.get('currency')).toBe('usd');
    expect(pi.form.get('metadata[order_id]')).toBe(oEm.id);
    expect(pi.form.get('automatic_payment_methods[enabled]')).toBe('true');
    // a página pública do pedido nunca devolve o segredo da cobrança
    expect(JSON.stringify((await api('GET', `/api/public/orders/${oEm.public_token}`)).body)).not.toContain('_secret_');
    // cartão recusado: o pedido continua aberto (o comprador tenta outro cartão na mesma cobrança)
    Object.assign(pi, { status: 'requires_payment_method', error: 'Your card was declined.' });
    expect(await send({ type: 'payment_intent.payment_failed', data: { object: { id: oEm.provider_charge_id, last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds', payment_method: { card: { funding: 'debit', country: 'AR', brand: 'visa', last4: '4242' } } } } } }, secret3)).toBe(200);
    await settle();
    expect(oEm.status).toBe('pending');
    // motivo e tipo do cartão guardados no pedido (painel + dica na recuperação); nada do número do cartão
    expect(oEm.fx.decline).toMatchObject({ code: 'insufficient_funds', funding: 'debit', country: 'AR', brand: 'visa' });
    expect(oEm.fx.declines).toBe(1);
    expect(JSON.stringify(oEm.fx)).not.toContain('4242');
    // aprovado: aviso assinado → reconsulta → pago
    Object.assign(pi, { status: 'succeeded', amount_received: 389, error: undefined });
    expect(await send({ type: 'payment_intent.succeeded', data: { object: { id: oEm.provider_charge_id } } }, secret3)).toBe(200);
    await settle();
    expect(oEm.status).toBe('paid');
    // venda aprovada: país de quem pagou vem da Stripe (cartão emitido na Espanha), não do IP brasileiro do teste;
    // valor e moeda vão como o comprador pagou (US$), com os reais em campo extra
    expect(oEm.tracking.pay_country).toBe('ES');
    expect(oEm.tracking).toMatchObject({ paid_currency: 'USD', paid_amount_minor: 389 });
    const ptEm = ptCalls.filter((c) => c.body?.transaction_id === oEm.id);
    expect(ptEm.find((c) => c.event === 'sale.approved')!.body).toMatchObject({ currency: 'USD', value: oEm.fx.total / 100, value_brl: oEm.total_cents / 100, language: 'en', customer: { country: 'ES', phone: '12125551234' } });
    // gravado com "+" (não é número do Brasil: o WhatsApp automático ignora)
    expect(db.customers.find((c) => c.email === 'direct@usa.com')!.phone).toBe('+12125551234');
    expect(ptEm.find((c) => c.event === 'sale.pending')!.body).toMatchObject({ currency: 'USD', customer: { country: 'BR' } }); // antes de pagar: país pelo IP
    // estorno da cobrança direta → pedido estornado
    pi.refunded = true;
    expect(await send({ type: 'charge.refunded', data: { object: { id: 'ch_9', payment_intent: oEm.provider_charge_id } } }, secret3)).toBe(200);
    await settle();
    expect(oEm.status).toBe('refunded');
    // valor recebido menor que o pedido: não aprova
    const em2 = await intl('8931442', 'direct2@usa.com', { currency: 'usd', lang: 'en', embedded: true });
    const oEm2 = db.orders.find((x) => x.public_token === em2.body.token)!;
    Object.assign(stripeIntents.get(oEm2.provider_charge_id)!, { status: 'succeeded', amount_received: 100 });
    await send({ type: 'payment_intent.succeeded', data: { object: { id: oEm2.provider_charge_id } } }, secret3);
    await settle();
    expect(oEm2.status).toBe('pending');
    // ---- upsell de 1 clique no internacional (cartão guardado na Stripe) ----
    const KIT = db.products.find((x) => x.id === '00000000-0000-4000-8000-000000000003')!;
    expect((await api('GET', '/api/public/checkouts/8931442')).body.payment.stripe.saveCard).toBe(false); // oferta em português: não guarda cartão
    KIT.international = true;
    (await import('./services/orders.js')).clearCheckoutCache();
    try {
      expect((await api('GET', '/api/public/checkouts/8931442')).body.payment.stripe.saveCard).toBe(true);
      // compra sem guardar o cartão (checkout antigo/aberto antes): sem upsell, como antes
      const nc = await intl('8931442', 'nocard@es.com', { currency: 'usd', lang: 'es', embedded: true });
      const oNc = db.orders.find((x) => x.public_token === nc.body.token)!;
      Object.assign(stripeIntents.get(oNc.provider_charge_id)!, { status: 'succeeded', amount_received: oNc.fx.total });
      await api('POST', `/api/public/orders/${oNc.public_token}/refresh`);
      expect(oNc.status).toBe('paid');
      expect((await api('GET', `/api/public/orders/${oNc.public_token}`)).body.upsell).toBeNull();
      // compra guardando o cartão: cliente na Stripe + setup_future_usage
      const sc = await intl('8931442', 'oneclick@es.com', { currency: 'usd', lang: 'es', embedded: true, save_card: true });
      const oSc = db.orders.find((x) => x.public_token === sc.body.token)!;
      const piSc = stripeIntents.get(oSc.provider_charge_id)!;
      expect(piSc.form.get('setup_future_usage')).toBe('on_session');
      expect(piSc.form.get('customer')).toMatch(/^cus_/);
      expect(oSc.fx.save_card).toBe(true);
      // antes de pagar: nada de oferta
      expect((await api('GET', `/api/public/orders/${oSc.public_token}`)).body.upsell).toBeNull();
      Object.assign(piSc, { status: 'succeeded', amount_received: oSc.fx.total });
      await api('POST', `/api/public/orders/${oSc.public_token}/refresh`);
      expect(oSc.status).toBe('paid');
      const pg = (await api('GET', `/api/public/orders/${oSc.public_token}`)).body;
      expect(pg.upsell).toMatchObject({ id: 'seq-0', title: 'Kit Convites', page_slug: null, pending_token: null, intl: { currency: 'usd', lang: 'es', one_click: true } });
      expect(pg.upsell.intl.price).toBeGreaterThan(0);
      // banco recusa: nada cobrado, mensagem em espanhol, a compra principal segue paga
      stripeUpsellMode = 'decline';
      const dec = await api('POST', `/api/public/orders/${oSc.public_token}/upsell`);
      expect(dec.status).toBe(402);
      expect(dec.body.error).toMatch(/No se te cobró nada/);
      expect(oSc.status).toBe('paid');
      // banco pede confirmação (3DS): devolve o client_secret para a janela do banco
      stripeUpsellMode = '3ds';
      const tds = await api('POST', `/api/public/orders/${oSc.public_token}/upsell`);
      expect(tds.body).toMatchObject({ status: 'requires_action', client_secret: expect.stringMatching(/_secret_/) });
      const oTds = db.orders.find((x) => x.public_token === tds.body.token)!;
      expect(oTds.status).toBe('pending');
      // aprovado de primeira: mesmo cartão, mesma moeda, já pago; a tentativa aberta (3DS) é cancelada
      stripeUpsellMode = 'ok';
      const ok = await api('POST', `/api/public/orders/${oSc.public_token}/upsell`);
      expect(ok.body.status).toBe('paid');
      const oUp = db.orders.find((x) => x.public_token === ok.body.token)!;
      expect(oTds.status).toBe('canceled');
      expect(oUp).toMatchObject({ status: 'paid', provider: 'stripe', total_cents: 790, tracking: expect.objectContaining({ upsell_of: oSc.id, seq_step: '0' }) });
      expect(oUp.fx).toMatchObject({ currency: 'usd', lang: 'es', total: pg.upsell.intl.price });
      const piUp = stripeIntents.get(oUp.provider_charge_id)!;
      expect(piUp.form.get('payment_method')).toBe(`pm_card_${oSc.provider_charge_id}`);
      expect(piUp.form.get('customer')).toBe(piSc.form.get('customer'));
      expect(piUp.form.get('amount')).toBe(String(pg.upsell.intl.price));
      // comprou o upsell 1 e não há upsell 2: acabou
      expect((await api('GET', `/api/public/orders/${oUp.public_token}`)).body.upsell).toBeNull();
      // recusar (outro comprador) também não mostra nada em português depois
      const sc2 = await intl('8931442', 'oneclick2@es.com', { currency: 'usd', lang: 'es', embedded: true, save_card: true });
      const oSc2 = db.orders.find((x) => x.public_token === sc2.body.token)!;
      Object.assign(stripeIntents.get(oSc2.provider_charge_id)!, { status: 'succeeded', amount_received: oSc2.fx.total });
      await api('POST', `/api/public/orders/${oSc2.public_token}/refresh`);
      await api('POST', `/api/public/orders/${oSc2.public_token}/upsell/decline`, { offer_id: 'seq-0' });
      expect((await api('GET', `/api/public/orders/${oSc2.public_token}`)).body.upsell).toBeNull();
      // produto oferecido sem versão internacional: oferta some
      KIT.international = false;
      expect((await api('GET', `/api/public/orders/${oSc.public_token}`)).body.upsell).toBeNull();
    } finally {
      KIT.international = false;
      stripeUpsellMode = 'ok';
      (await import('./services/orders.js')).clearCheckoutCache();
    }

    // página da Stripe (sem transparente) abre no idioma do checkout
    const es = await intl('8931442', 'es@es.com', { currency: 'usd', lang: 'es' });
    expect(stripeSessions.get(db.orders.find((x) => x.public_token === es.body.token)!.provider_charge_id)!.form.get('locale')).toBe('es');
    expect((await as('owner', 'PUT', '/api/admin/gateways/stripe', { publishableKey: '' })).body.message).toMatch(/transparente desligado/);
    expect((await api('GET', '/api/public/checkouts/8931442')).body.payment.stripe.pk).toBeNull();

    for (const k of ['intl_currency', 'price_eur_cents']) delete db.products.find((x) => x.id === P1)![k];
    delete db.order_bumps.find((b) => b.id === BUMP)!.price_usd_cents;
    delete db.order_bumps.find((b) => b.id === BUMP)!.i18n;

    await as('owner', 'PUT', '/api/admin/gateways/stripe', { enabled: false });
    expect((await api('GET', '/api/public/checkouts/8931442')).body.payment.stripe).toBeNull();
    db.products.find((x) => x.id === P1)!.international = false;
    bProd.international = false;
  });

  it('cartão pela Efí: token do navegador, aprovado na hora, recusado com motivo, verificação do banco + notificação, repasse ao produtor', async () => {
    process.env.EFI_COBRANCAS_URL = `${ext}/cob`;
    const g = db.settings.find((x) => x.key === 'gateways')!;
    g.value = { ...g.value, efi: { clientId: 'cid', clientSecret: 'csec', payeeCode: 'PAYEE-PRIME' } };
    const { refreshGateways } = await import('./services/gateways.js');
    await refreshGateways(true);
    expect((await as('owner', 'PUT', '/api/admin/gateways/card', { enabled: true, provider: 'efi', maxInstallments: 6 })).status).toBe(200);
    const pub = await api('GET', '/api/public/checkouts/8931442');
    expect(pub.body.payment.card).toEqual({ maxInstallments: 6, provider: 'efi', efi: { payeeCode: 'PAYEE-PRIME', sandbox: false } });
    const buy = (email: string, token: string, extra: any = {}) =>
      api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Bruno Efí', email, phone: '11955554444', document: '52998224725' }, bump_ids: [], tracking: {}, payment_method: 'card', card: { payment_token: token, tds_identifier: 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6', installments: 3 }, ...extra });
    // sem o token do cartão: recusado (o número do cartão nunca vem para o servidor)
    expect((await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Bruno Efí', email: 'b1@x.com', phone: '11955554444', document: '52998224725' }, bump_ids: [], tracking: {}, payment_method: 'card' })).status).toBe(400);

    // aprovado na hora → pago, entregue e no livro-razão como cartão
    const ok = await buy('b-ok@x.com', 'tok-approve-1234567890', { tracking: { utm_source: 'facebook', utm_campaign: 'cartao-camp', utm_medium: 'cpc', fbclid: 'FBCARD1' } });
    expect(ok.status).toBe(201);
    expect(ok.body.order.status).toBe('paid');
    const o1 = db.orders.find((x) => x.public_token === ok.body.token)!;
    expect(o1).toMatchObject({ status: 'paid', provider: 'efi', payment_method: 'card' });
    const sent = efiCharges.get(o1.provider_charge_id)!.body;
    expect(sent).toMatchObject({ installments: 3, payment_token: 'tok-approve-1234567890', customer: { cpf: '52998224725', email: 'b-ok@x.com', phone_number: '11955554444' }, metadata: { custom_id: o1.id, notification_url: 'https://checkout.loja.com/api/webhooks/efi-card' }, tds_info: { tds_identifier: 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6', challenge_callback_url: `https://checkout.loja.com/api/public/orders/${o1.public_token}/3ds-return` } });
    expect(sent.items[0].marketplace).toBeUndefined(); // venda da Prime: sem repasse
    expect(db.ledger_entries.find((l) => l.order_id === o1.id && l.type === 'sale')!.data).toMatchObject({ method: 'card' });
    // UTMs no cartão: ficam no pedido, vão para a PayTracking como cartão e aparecem em Vendas com "Cartão"
    expect(o1.tracking).toMatchObject({ utm_source: 'facebook', utm_campaign: 'cartao-camp', fbclid: 'FBCARD1', geo_city: 'Sao Caetano do Sul', geo_state: 'sp', geo_country: 'BR' });
    await settle();
    const ptCard = ptCalls.filter((c) => c.body?.transaction_id === o1.id);
    expect(ptCard.map((c) => c.event)).toEqual(expect.arrayContaining(['sale.approved']));
    for (const c of ptCard) expect(c.body).toMatchObject({ payment_method: 'credit_card', gateway: 'efi', customer: { city: 'Sao Caetano do Sul', state: 'sp', country: 'BR' }, tracking: { utm_source: 'facebook', utm_campaign: 'cartao-camp', utm_medium: 'cpc', fbclid: 'FBCARD1' } });
    const list = (await as('owner', 'GET', '/api/admin/orders?status=paid&pageSize=100')).body.data as any[];
    expect(list.find((x) => x.id === o1.id)).toMatchObject({ payment_method: 'card', tracking: { utm_source: 'facebook' } });
    const csv = await fetch(`${base}/api/admin/orders/export.csv?status=paid`, { headers: { Authorization: 'Bearer tok-owner' } }).then((r) => r.text());
    expect(csv).toContain('Pagamento');
    expect(csv.split('\n').find((l) => l.startsWith(`"${o1.number}"`))).toContain('"Cartão"');

    // recusado → 402 com o motivo; pedido falhou
    const no = await buy('b-no@x.com', 'tok-refuse-1234567890');
    expect(no.status).toBe(402);
    expect(no.body.error).toMatch(/G4 - Transação não autorizada/);
    expect(db.orders.filter((x) => db.customers.find((c) => c.id === x.customer_id)?.email === 'b-no@x.com').every((x) => x.status === 'failed')).toBe(true);

    // Efí fora do ar → aviso claro com código card_unavailable (o checkout oferece o Pix); o motivo técnico fica no pedido
    const down = await buy('b-down@x.com', 'tok-efi500-1234567890');
    expect(down.status).toBe(503);
    expect(down.body).toMatchObject({ code: 'card_unavailable', error: expect.stringMatching(/Pague com Pix/) });
    expect(down.body.error).not.toMatch(/Efí|aborted/);
    const oDown = db.orders.find((x) => db.customers.find((c) => c.id === x.customer_id)?.email === 'b-down@x.com')!;
    expect(oDown).toMatchObject({ status: 'failed', error: expect.stringMatching(/Cartão Efí indisponível: Efí: Não conseguimos/) });

    // banco pede verificação (3DS) → pendente com os dados do desafio; a notificação da Efí aprova
    const ch = await buy('b-3ds@x.com', 'tok-challenge-1234567890');
    expect(ch.status).toBe(201);
    expect(ch.body.order).toMatchObject({ status: 'pending', tds_challenge: { action_url: 'https://acs.banco.test/3ds', creq: 'CREQ123', threeDSSessionData: 'SESS456' } });
    const o3 = db.orders.find((x) => x.public_token === ch.body.token)!;
    const back = await fetch(`${base}/api/public/orders/${o3.public_token}/3ds-return`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'cres=abc' });
    expect(back.status).toBe(303);
    expect(back.headers.get('location')).toBe(`/pedido/${o3.public_token}`);
    // notificação falsa (token que a Efí não conhece): nada muda
    await fetch(`${base}/api/webhooks/efi-card`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'notification=notif-999999' });
    await settle();
    expect(o3.status).toBe('pending');
    efiCharges.get(o3.provider_charge_id)!.status = 'paid';
    await fetch(`${base}/api/webhooks/efi-card`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `notification=notif-${o3.provider_charge_id}` });
    await settle();
    expect(o3.status).toBe('paid');

    // estorno/chargeback na Efí depois de pago → reembolsado + livro-razão
    efiCharges.get(o1.provider_charge_id)!.status = 'contested';
    await fetch(`${base}/api/webhooks/efi-card`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `notification=notif-${o1.provider_charge_id}` });
    await settle();
    expect(o1.status).toBe('refunded');
    expect(db.ledger_entries.some((l) => l.order_id === o1.id && l.type === 'chargeback')).toBe(true);

    // produtor: cartão só com o repasse para a conta Efí dele liberado pelo Super Admin
    expect((await api('GET', `/api/public/checkouts/${bSlug}`)).body.payment.card).toBeNull();
    expect((await as('owner', 'PUT', `/api/admin/platform/producers/${B_ORG}`, { card_split_enabled: true })).status).toBe(400); // sem payee_code
    expect((await as('owner', 'PUT', `/api/admin/platform/producers/${B_ORG}`, { recipient: { pix_key: 'b@produtor.com', name: 'Produtor B', payee_code: 'PAYEE-B' }, card_split_enabled: true })).status).toBe(200);
    expect((await api('GET', `/api/public/checkouts/${bSlug}`)).body.payment.card).toMatchObject({ provider: 'efi' });
    const pb = await api('POST', '/api/public/orders', { checkout_slug: bSlug, customer: { name: 'Tina Cartão', email: 'tina@x.com', phone: '11966665555', document: '52998224725' }, bump_ids: [], tracking: {}, payment_method: 'card', card: { payment_token: 'tok-approve-b-1234567', tds_identifier: 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6', installments: 1 } });
    expect(pb.status).toBe(201);
    const ob = db.orders.find((x) => x.public_token === pb.body.token)!;
    expect(efiCharges.get(ob.provider_charge_id)!.body.items[0].marketplace).toEqual({ mode: 1, repasses: [{ payee_code: 'PAYEE-B', fixed: ob.total_cents - ob.platform_fee_cents }] });
    expect(ob.status).toBe('paid');

    await as('owner', 'PUT', '/api/admin/gateways/card', { enabled: false, provider: 'woovi', maxInstallments: 1 });
    delete process.env.EFI_COBRANCAS_URL;
  });

  it('editar o preço do produto muda o preço do checkout (mesmo com "preço neste checkout" antigo)', async () => {
    const ck = db.checkouts.find((c) => c.slug === '8931442')!;
    ck.price_cents = 100; // preço próprio antigo no checkout (R$ 1,00)
    expect((await api('GET', '/api/public/checkouts/8931442')).body.price_cents).toBe(100);
    const r = await as('owner', 'PUT', '/api/admin/products/00000000-0000-4000-8000-000000000001', { name: 'Pack Etiquetas', price_cents: 390 });
    expect(r.status).toBe(200);
    expect(ck.price_cents).toBeNull();
    expect((await api('GET', '/api/public/checkouts/8931442')).body.price_cents).toBe(390);
    expect((await api('POST', '/api/public/checkouts/8931442/quote', { bump_ids: [] })).body.total_cents).toBe(390);
    // salvar o produto sem mudar o preço não mexe num preço próprio definido depois
    ck.price_cents = 250;
    await as('owner', 'PUT', '/api/admin/products/00000000-0000-4000-8000-000000000001', { name: 'Pack Etiquetas', price_cents: 390 });
    expect(ck.price_cents).toBe(250);
    ck.price_cents = null;
    await as('owner', 'PUT', '/api/admin/products/00000000-0000-4000-8000-000000000001', { name: 'Pack Etiquetas', price_cents: 1999 });
  });

  it('produtor suspenso perde o acesso na hora', async () => {
    expect((await as('owner', 'PUT', `/api/admin/platform/producers/${B_ORG}`, { status: 'suspended' })).status).toBe(200);
    const me = await as('b', 'GET', '/api/admin/me');
    expect(me.status).toBe(403);
    expect(me.body.error).toMatch(/suspensa/);
    expect((await api('POST', '/api/public/orders', { checkout_slug: bSlug, customer: { name: 'José Souza', email: 'ze@x.com', phone: '11977778888' }, bump_ids: [], tracking: {} })).status).toBe(403);
  });
  it('SMTP pelo painel: só o Super Admin altera, testa a conexão antes de salvar e mantém a senha quando o campo vem vazio', async () => {
    const net = await import('node:net');
    const auths: string[] = [];
    let accept = true;
    let dropMail = 0; // >0: derruba a conexão no próximo envio (como a Hostinger fazendo "Connection closed")
    const smtp = net.createServer((sock) => {
      sock.write('220 fake ESMTP\r\n');
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (/^(EHLO|HELO)/i.test(line)) sock.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n');
          else if (/^AUTH PLAIN/i.test(line)) {
            auths.push(Buffer.from(line.split(' ')[2] ?? '', 'base64').toString().split('\0').pop()!);
            sock.write(accept ? '235 ok\r\n' : '535 senha incorreta\r\n');
          } else if (/^MAIL FROM/i.test(line) && dropMail > 0) {
            dropMail--;
            sock.destroy();
            return;
          } else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n');
          else sock.write('250 ok\r\n');
        }
      });
    });
    await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', () => r()));
    const port = (smtp.address() as AddressInfo).port;
    try {
      const cfg = { host: '127.0.0.1', port, secure: false, user: 'vendas@loja.com', pass: 'senha-1', from: 'contato@loja.com', fromName: 'Loja' };
      expect((await as('b', 'GET', '/api/admin/integrations/email/smtp')).status).toBe(403);
      expect((await as('b', 'PUT', '/api/admin/integrations/email/smtp', cfg)).status).toBe(403);

      accept = false;
      const bad = await as('owner', 'PUT', '/api/admin/integrations/email/smtp', cfg);
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/recusou/);
      expect((await as('owner', 'GET', '/api/admin/integrations/email/smtp')).body.source).not.toBe('painel');

      accept = true;
      expect((await as('owner', 'PUT', '/api/admin/integrations/email/smtp', cfg)).status).toBe(200);
      const got = (await as('owner', 'GET', '/api/admin/integrations/email/smtp')).body;
      expect(got).toMatchObject({ source: 'painel', host: '127.0.0.1', port, user: 'vendas@loja.com', from: 'contato@loja.com', fromName: 'Loja', hasPassword: true });
      expect(JSON.stringify(got)).not.toContain('senha-1');

      // senha em branco: mantém a salva
      expect((await as('owner', 'PUT', '/api/admin/integrations/email/smtp', { ...cfg, pass: '', fromName: 'Loja Nova' })).status).toBe(200);
      expect(auths.slice(-1)[0]).toBe('senha-1');
      expect((await as('owner', 'GET', '/api/admin/integrations/email/smtp')).body.fromName).toBe('Loja Nova');

      // conexão caiu no meio do envio: tenta de novo na hora (conexão nova) e o cliente recebe, sem esperar o reenvio
      const { sendSubscriptionEmail } = await import('./services/email.js');
      const mail = { to: 'cai@x.com', name: 'Ana', orderId: null, subject: 'Teste', title: 'Teste', paragraphs: ['oi'] };
      // (dependendo de quando cai, a biblioteca devolve "Connection closed unexpectedly" na hora, igual na produção)
      dropMail = 1;
      expect(await sendSubscriptionEmail({ ...mail, event: 'teste_conexao_1' })).toBe(true);
      expect(dropMail).toBe(0);
      expect(db.integration_logs.filter((l) => l.event === 'teste_conexao_1').map((l) => l.ok)).toEqual([true]);
      // caiu de novo na 2ª tentativa: registra a falha (o reenvio automático de sempre cuida depois)
      dropMail = 99;
      expect(await sendSubscriptionEmail({ ...mail, event: 'teste_conexao_2' })).toBe(false);
      dropMail = 0;
      expect(db.integration_logs.filter((l) => l.event === 'teste_conexao_2').map((l) => l.ok)).toEqual([false]);

      expect((await as('owner', 'DELETE', '/api/admin/integrations/email/smtp')).status).toBe(200);
      expect((await as('owner', 'GET', '/api/admin/integrations/email/smtp')).body.source).not.toBe('painel');
    } finally {
      smtp.close();
    }
  });
  it('cidade/estado do visitante pelo IP: no HTML do checkout e do pedido (Pixel), nunca no painel; a CDN tem prioridade', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    if (!fs.existsSync(path.resolve(__dirname, '../../web/dist/index.html'))) return; // sem build do site
    const page = (p: string, headers: Record<string, string> = {}) => fetch(`${base}${p}`, { headers: { 'X-Forwarded-For': '2804:14c:5b81:8b1c::1', ...headers } }).then((r) => r.text());
    const geo = (html: string) => {
      const m = html.match(/<script type="application\/json" id="ck-geo">([^<]*)<\/script>/);
      return m ? JSON.parse(m[1]) : null;
    };
    expect(geo(await page('/checkout?produto_id=8931442'))).toEqual({ ct: 'Belo Horizonte', st: 'mg', country: 'BR' });
    expect(geo(await page('/pedido/abc'))).toMatchObject({ ct: 'Belo Horizonte' });
    expect(geo(await page('/admin'))).toBeNull();
    expect(geo(await page('/checkout?produto_id=8931442', { 'X-Forwarded-For': '8.8.8.8' }))).toEqual({ ct: null, st: null, country: 'US' }); // fora do Brasil: só o país
    expect(geo(await page('/checkout?produto_id=8931442', { 'cf-ipcity': 'Curitiba', 'cf-region-code': 'PR' }))).toMatchObject({ ct: 'Curitiba', st: 'PR' });
  });
  it('página do Pix aberta pelo link: pedido já vem no HTML (sem esperar a API) e o código da página baixa junto', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    if (!fs.existsSync(path.resolve(__dirname, '../../web/dist/index.html'))) return; // sem build do site
    const o = db.orders.find((x) => x.status === 'pending' && x.pix_code)!;
    const html = await fetch(`${base}/pedido/${o.public_token}`).then((r) => r.text());
    const m = html.match(/<script type="application\/json" id="ck-order">([^<]*)<\/script>/);
    expect(m).not.toBeNull();
    const emb = JSON.parse(m![1]);
    const api = await fetch(`${base}/api/public/orders/${o.public_token}`).then((r) => r.json());
    expect(emb.token).toBe(o.public_token);
    expect(emb.data).toEqual(api); // exatamente o que a API devolve
    expect(emb.data.pix_code).toBe(o.pix_code);
    expect(emb.data).not.toHaveProperty("_id"); // id interno não vaza
    expect(html).toMatch(/<link rel="modulepreload" href="\/assets\/PaymentPage-[\w-]+\.js" \/>/);
    expect(html).toContain('noindex');
    // token inexistente: página normal, sem dados
    const none = await fetch(`${base}/pedido/${'0'.repeat(48)}`).then((r) => r.text());
    expect(none).not.toContain('id="ck-order"');
  });
  it('PayTracking recusou (403): reenvia sozinho depois, só o que faltou, com intervalos crescentes', async () => {
    const { retryFailedTracking, retryDelayMs } = await import('./services/orders.js');
    ptStatus = 403;
    const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Rita Retry', email: 'rita.retry@x.com', phone: '11966660000' }, bump_ids: [], tracking: { utm_source: 'FB', purchase_event_id: 'purchase_rita' } });
    expect(r.status).toBe(201);
    const o = db.orders.find((x) => x.public_token === r.body.token)!;
    charges.get(o.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: o.id } });
    await settle();
    expect(o.status).toBe('paid');
    const logs = () => db.integration_logs.filter((l) => l.order_id === o.id && String(l.integration).startsWith('webhook:'));
    expect(logs().filter((l) => !l.ok).map((l) => l.event).sort()).toEqual(['sale.approved', 'sale.pending']);
    ptStatus = 200;
    const before = ptCalls.length;
    const t = Date.now();
    // logo depois: ainda não (espera 5 min)
    expect(await retryFailedTracking(t + 60_000)).toBe(0);
    // 5 min depois: reenvia só a compra (o "pendente" não volta: o pedido já está pago)
    expect(await retryFailedTracking(t + retryDelayMs(1) + 1000)).toBe(1);
    const sent = ptCalls.slice(before);
    expect(sent.map((c) => c.event)).toEqual(['sale.approved']);
    expect(sent[0].body).toMatchObject({ transaction_id: o.id, tracking: { purchase_event_id: 'purchase_rita', utm_source: 'FB' } });
    expect(logs().some((l) => l.ok && l.event === 'sale.approved' && /nova tentativa 1/.test(l.message))).toBe(true);
    // entregue: não manda de novo
    expect(await retryFailedTracking(t + 3 * 3600_000)).toBe(0);
    expect(ptCalls.length).toBe(before + 1);

    // destino continua recusando: tenta 6 vezes no total e desiste
    ptStatus = 403;
    const r2 = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Rui Recusa', email: 'rui.recusa@x.com', phone: '11966661111' }, bump_ids: [], tracking: {} });
    const o2 = db.orders.find((x) => x.public_token === r2.body.token)!;
    await settle();
    let clock = Date.now();
    for (let i = 1; i <= 8; i++) {
      clock += retryDelayMs(i) + 1000;
      await retryFailedTracking(clock);
    }
    const fails2 = db.integration_logs.filter((l) => l.order_id === o2.id && l.event === 'sale.pending' && !l.ok);
    expect(fails2).toHaveLength(6);
    ptStatus = 200;
  });
  it('assinatura mensal (Pix Automático): 1 QR paga e autoriza, débito do mês, tolerância de 3 dias, renovação pelo link, cancelamento', async () => {
    const { efi } = await import('./providers/index.js');
    const { refreshGateways } = await import('./services/gateways.js');
    const { clearCheckoutCache, syncOrderWithProvider } = await import('./services/orders.js');
    const subs = await import('./services/subscriptions.js');
    const { ownedProductIds, memberHome } = await import('./services/members.js');
    const DAY = 86_400_000;

    // Efí Pix configurada + Pix Automático ligado (Super Admin)
    const g = db.settings.find((x) => x.key === 'gateways')!;
    const before = g.value;
    g.value = { ...g.value, efi: { ...(g.value.efi ?? {}), clientId: 'cid', clientSecret: 'csec', pixKey: 'pix@prime.com', certBase64: Buffer.from('cert').toString('base64'), webhookSecret: 'whsec123' }, pixAuto: { enabled: true, account: '7654321' } };
    await refreshGateways(true);

    // Efí falsa (API Pix): cobrança imediata, recorrência (Jornada 3) e cobranças do mês
    const calls: { method: string; path: string; body?: any }[] = [];
    const cob = new Map<string, { status: string; valor: string }>();
    const rec = new Map<string, string>();
    const cobr = new Map<string, { status: string; valor: string }>();
    let recSeq = 0;
    let locrecDown = false;
    const realAuthed = (efi as any).authed;
    (efi as any).authed = async (method: string, path: string, body?: any) => {
      calls.push({ method, path, body });
      const [p, qs] = path.split('?');
      let m;
      if ((m = p.match(/^\/v2\/cob\/(\w+)$/)) && method === 'PUT') return cob.set(m[1], { status: 'ATIVA', valor: body.valor.original }), { txid: m[1], pixCopiaECola: `000201COB${m[1]}`, loc: { id: 1 } };
      if ((m = p.match(/^\/v2\/cob\/(\w+)$/)) && method === 'GET') { const c = cob.get(m[1])!; return { status: c.status, pix: c.status === 'CONCLUIDA' ? [{ valor: c.valor }] : [] }; }
      if (p === '/v2/locrec' && method === 'POST') { if (locrecDown) throw new Error('Efí respondeu 403: escopo locrec não liberado'); return { id: 900 + recSeq }; }
      if (p === '/v2/rec' && method === 'POST') { const id = `RR${++recSeq}`; rec.set(id, 'CRIADA'); return { idRec: id }; }
      if ((m = p.match(/^\/v2\/rec\/(\w+)$/)) && method === 'GET') return { idRec: m[1], status: rec.get(m[1]), ...(qs ? { dadosQR: { pixCopiaECola: `000201REC${m[1]}${new URLSearchParams(qs).get('txid')}` } } : {}) };
      if ((m = p.match(/^\/v2\/rec\/(\w+)$/)) && method === 'PATCH') return rec.set(m[1], body.status), { idRec: m[1], status: body.status };
      if ((m = p.match(/^\/v2\/cobr\/(\w+)$/)) && method === 'PUT') return cobr.set(m[1], { status: 'CRIADA', valor: body.valor.original }), { txid: m[1], status: 'CRIADA' };
      if ((m = p.match(/^\/v2\/cobr\/(\w+)$/)) && method === 'GET') { const c = cobr.get(m[1])!; return { txid: m[1], status: c.status, valor: { original: c.valor } }; }
      throw new Error(`Efí falsa: ${method} ${path}`);
    };
    const ck = db.checkouts.find((c) => c.slug === '8931442')!;
    const CLUB = '0c000000-0000-4000-8000-0000000000c1';
    const SUB_BUMP = '0c000000-0000-4000-8000-0000000000b9';
    db.products.push({ id: CLUB, number: 4242, name: 'Clube de Artes', price_cents: 990, active: true, members_enabled: true, delivery_type: 'members', org_id: OWNER_ORG, created_at: new Date().toISOString() });
    // bump comum (sem marcação): a assinatura é escolhida no PRODUTO, na aba Produtos
    db.order_bumps.push({ id: SUB_BUMP, product_id: CLUB, title: 'Clube de Artes (mensal)', description: 'Artes novas toda semana.', price_cents: 490, active: true, org_id: OWNER_ORG, created_at: new Date().toISOString() });
    db.checkout_bumps.push({ checkout_id: ck.id, bump_id: SUB_BUMP, sort: 9, org_id: OWNER_ORG });
    clearCheckoutCache();
    expect((await api('GET', '/api/public/checkouts/8931442')).body.bumps.find((b: any) => b.id === SUB_BUMP).recurring).toBeUndefined(); // produto ainda não é assinatura
    // só o Super Admin marca o produto como assinatura
    expect((await as('b', 'PUT', `/api/admin/products/${CLUB}`, { recurring: true })).status).toBe(403);
    const marked = await as('owner', 'PUT', `/api/admin/products/${CLUB}`, { recurring: true, recurring_price_cents: 990 });
    expect(marked.status).toBe(200);
    expect(db.products.find((x) => x.id === CLUB)).toMatchObject({ recurring: true, recurring_price_cents: 990 });
    clearCheckoutCache();
    const buy = (email: string, extra: any = {}) =>
      fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.44.10.9' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Sara Assinante', email, phone: '11987651234', ...extra.customer }, bump_ids: [SUB_BUMP], tracking: { utm_source: 'FB' }, ...extra.body }) }).then(async (r) => ({ status: r.status, body: await r.json() }));
    try {
      // checkout mostra o bump como assinatura (1º mês R$ 4,90, depois R$ 9,90/mês)
      const pub = (await api('GET', '/api/public/checkouts/8931442')).body;
      expect(pub.bumps.find((b: any) => b.id === SUB_BUMP)).toMatchObject({ recurring: true, monthly_cents: 990, price_cents: 490 });

      // sem CPF: não dá para autorizar o Pix Automático
      const noCpf = await buy('sara@x.com');
      expect(noCpf.status).toBe(400);
      expect(noCpf.body.error).toMatch(/CPF/);

      // 1 QR Code: paga o pedido e autoriza R$ 9,90/mês (Jornada 3)
      const r = await buy('sara@x.com', { customer: { document: '529.982.247-25' } });
      expect(r.status).toBe(201);
      const o = db.orders.find((x) => x.public_token === r.body.token)!;
      const txid = o.provider_charge_id;
      expect(o).toMatchObject({ provider: 'efi', rec_id: 'RR1', total_cents: 1999 + 490 });
      expect(r.body.order.pix_code).toBe(`000201RECRR1${txid}`); // o copia e cola da recorrência (paga + autoriza)
      expect(calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toEqual([`PUT /v2/cob/${txid}`, 'POST /v2/locrec', 'POST /v2/rec', 'GET /v2/rec/RR1']);
      expect(calls[0].body).toMatchObject({ devedor: { cpf: '52998224725', nome: 'Sara Assinante' }, valor: { original: '24.89' }, chave: 'pix@prime.com' });
      expect(calls[2].body).toMatchObject({
        vinculo: { devedor: { cpf: '52998224725', nome: 'Sara Assinante' } },
        calendario: { periodicidade: 'MENSAL', dataInicial: subs.spDate(subs.addMonths(Date.now(), 1)) },
        valor: { valorRec: '9.90' },
        politicaRetentativa: 'PERMITE_3R_7D',
        loc: 900,
        ativacao: { dadosJornada: { txid } },
      });
      expect(calls[3].path).toBe(`/v2/rec/RR1?txid=${txid}`);
      expect(db.order_items.filter((i) => i.order_id === o.id).find((i) => i.product_id === CLUB)).toMatchObject({ recurring: true, price_cents: 490 });
      // produto avulso no mesmo pedido: vai com recurring=false (NULL o banco recusa e o pedido ficava sem itens)
      expect(db.order_items.find((i) => i.order_id === o.id && i.kind === 'main')).toMatchObject({ recurring: false });
      const sub = db.subscriptions.find((x) => x.origin_order_id === o.id)!;
      expect(sub).toMatchObject({ status: 'pending', price_cents: 990, rec_id: 'RR1', rec_status: 'CRIADA', product_ids: [CLUB] });
      expect(o.subscription_id).toBe(sub.id);
      const page = (await api('GET', `/api/public/orders/${r.body.token}`)).body;
      expect(page.subscription).toMatchObject({ monthly_cents: 990, auto: true, names: ['Clube de Artes (mensal)'] });

      // pagou: acesso por 1 mês (o produto da assinatura entra na área de membros)
      cob.get(txid)!.status = 'CONCLUIDA';
      expect(await syncOrderWithProvider(o.id)).toBe('paid');
      expect(sub.status).toBe('active');
      const until1 = new Date(sub.paid_until).getTime();
      expect(Math.abs(until1 - subs.addMonths(new Date(o.paid_at), 1).getTime())).toBeLessThan(5000);
      const cust = o.customer_id;
      expect((await ownedProductIds(cust)).has(CLUB)).toBe(true);

      // aviso da Efí: autorização aprovada no banco (o sistema reconsulta a Efí, não confia no corpo)
      expect((await fetch(`${base}/api/webhooks/efi-auto?hmac=errado&ignorar=`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recs: [{ idRec: 'RR1', status: 'APROVADA' }] }) })).status).toBe(401);
      rec.set('RR1', 'APROVADA');
      await fetch(`${base}/api/webhooks/efi-auto?hmac=whsec123&ignorar=`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recs: [{ idRec: 'RR1', status: 'qualquer' }] }) });
      await settle();
      expect(sub.rec_status).toBe('APROVADA');

      // 9 dias antes de vencer: agenda o débito do mês na autorização (regra: 10 a 2 dias antes)
      await subs.runSubscriptionJobs(until1 - 12 * DAY);
      expect(sub.cobr_txid).toBeNull(); // ainda cedo
      await subs.runSubscriptionJobs(until1 - 9 * DAY);
      const cobrCall = calls.find((c) => c.method === 'PUT' && c.path.startsWith('/v2/cobr/'))!;
      expect(cobrCall.body).toMatchObject({ idRec: 'RR1', calendario: { dataDeVencimento: subs.spDate(until1) }, valor: { original: '9.90' }, ajusteDiaUtil: true, recebedor: { conta: '7654321', tipoConta: 'PAGAMENTO' } });
      expect(sub.cobr_txid).toHaveLength(32);

      // débito feito: aviso da Efí → venda de renovação (financeiro + nota), acesso +1 mês, sem PayTracking de venda
      const ptBefore = ptCalls.length;
      cobr.get(sub.cobr_txid)!.status = 'CONCLUIDA';
      const cobrTxid = sub.cobr_txid;
      await fetch(`${base}/api/webhooks/efi-auto?hmac=whsec123&ignorar=`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cobsr: [{ txid: cobrTxid, idRec: 'RR1', status: 'CONCLUIDA' }] }) });
      await settle();
      const renewal = db.orders.find((x) => x.provider_charge_id === cobrTxid)!;
      expect(renewal).toMatchObject({ kind: 'renewal', status: 'paid', total_cents: 990, subscription_id: sub.id });
      expect(db.ledger_entries.some((l) => l.order_id === renewal.id && l.type === 'sale' && l.amount_cents === 990)).toBe(true);
      expect(new Date(sub.paid_until).getTime()).toBe(subs.addMonths(until1, 1).getTime());
      expect(sub.cobr_txid).toBeNull();
      expect(ptCalls.slice(ptBefore).some((c) => c.body?.transaction_id === renewal.id)).toBe(false);
      // aviso repetido não gera outra venda
      await fetch(`${base}/api/webhooks/efi-auto?hmac=whsec123&ignorar=`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cobsr: [{ txid: cobrTxid }] }) });
      await settle();
      expect(db.orders.filter((x) => x.provider_charge_id === cobrTxid)).toHaveLength(1);

      // cliente cancelou o Pix Automático no banco → sem débito: lembrete com link, venceu (3 dias de tolerância), depois pausa
      rec.set('RR1', 'CANCELADA');
      await subs.syncRec('RR1');
      const waBefore = waSent.length;
      sub.paid_until = new Date(Date.now() + 2 * DAY).toISOString();
      await subs.runSubscriptionJobs();
      expect(waSent.slice(waBefore).some((m) => /vence em/.test(m.body?.text ?? '') && (m.body?.text ?? '').includes(`/assinatura/${sub.id}?s=`))).toBe(true);
      await subs.runSubscriptionJobs(); // não repete o lembrete
      expect(waSent.slice(waBefore).filter((m) => /vence em/.test(m.body?.text ?? ''))).toHaveLength(1);
      sub.paid_until = new Date(Date.now() - 1 * DAY).toISOString();
      await subs.runSubscriptionJobs();
      expect(sub.status).toBe('past_due');
      expect((await ownedProductIds(cust)).has(CLUB)).toBe(true); // tolerância
      sub.paid_until = new Date(Date.now() - 4 * DAY).toISOString();
      await subs.runSubscriptionJobs();
      expect(sub.status).toBe('expired');
      expect((await ownedProductIds(cust)).has(CLUB)).toBe(false); // pausado
      const home = await memberHome(cust);
      expect(home.extras[0]).toMatchObject({ id: CLUB, badge: 'Renovar assinatura' });
      expect(home.extras[0].checkout_url).toContain(`/assinatura/${sub.id}?s=`);
      // compra única do mesmo cliente continua liberada para sempre (só a assinatura pausa)
      expect((await ownedProductIds(cust)).has(ck.product_id)).toBe(true);

      // renovação pelo link: link adulterado não abre; o certo gera o Pix (que pede a autorização de novo)
      expect((await fetch(`${base}/assinatura/${sub.id}?s=errado`, { redirect: 'manual' })).headers.get('location')).toBe('/');
      const link = new URL(subs.renewUrl(sub.id));
      // dois cliques juntos (toque duplo / prévia do WhatsApp): um Pix só, os dois vão para ele
      const renewalsBefore = db.orders.filter((x) => x.subscription_id === sub.id && x.kind === 'renewal').length;
      const [go, go2] = await Promise.all([fetch(`${base}${link.pathname}${link.search}`, { redirect: 'manual' }), fetch(`${base}${link.pathname}${link.search}`, { redirect: 'manual' })]);
      expect(go.status).toBe(302);
      expect(go2.headers.get('location')).toBe(go.headers.get('location'));
      expect(db.orders.filter((x) => x.subscription_id === sub.id && x.kind === 'renewal').length).toBe(renewalsBefore + 1);
      // dois servidores ao mesmo tempo (sem a trava em memória): a trava do banco deixa só um Pix
      const firstRenewal = db.orders.find((x) => x.public_token === go.headers.get('location')!.split('/pedido/')[1])!;
      const keepExp = firstRenewal.expires_at;
      const keepRec = { rec_id: sub.rec_id, rec_status: sub.rec_status };
      firstRenewal.expires_at = new Date(Date.now() - 60_000).toISOString(); // venceu: o próximo clique gera outro
      const [t1, t2] = await Promise.all([subs.renewalOrderOnce(sub.id), subs.renewalOrderOnce(sub.id)]);
      expect(t2).toBe(t1);
      expect(db.orders.filter((x) => x.subscription_id === sub.id && x.kind === 'renewal').length).toBe(renewalsBefore + 2);
      firstRenewal.expires_at = keepExp;
      Object.assign(sub, keepRec, { renewal_order_id: firstRenewal.id }); // o resto do teste segue com o primeiro Pix
      db.orders = db.orders.filter((x) => x.public_token !== t1);
      const rtoken = go.headers.get('location')!.split('/pedido/')[1];
      const ro = db.orders.find((x) => x.public_token === rtoken)!;
      expect(ro).toMatchObject({ kind: 'renewal', status: 'pending', total_cents: 990, subscription_id: sub.id, rec_id: 'RR2' });
      // abrir o link de novo reaproveita o mesmo Pix
      expect((await fetch(`${base}${link.pathname}${link.search}`, { redirect: 'manual' })).headers.get('location')).toBe(`/pedido/${rtoken}`);
      cob.get(ro.provider_charge_id)!.status = 'CONCLUIDA';
      expect(await syncOrderWithProvider(ro.id)).toBe('paid');
      expect(sub.status).toBe('active');
      expect(new Date(sub.paid_until).getTime()).toBeGreaterThan(Date.now() + 27 * DAY); // venceu há muito: conta a partir de hoje
      expect((await ownedProductIds(cust)).has(CLUB)).toBe(true);

      // painel: só o Super Admin vê e cancela; cancelar para os débitos e mantém o mês pago
      expect((await as('b', 'GET', '/api/admin/subscriptions')).status).toBe(403);
      const list = (await as('owner', 'GET', '/api/admin/subscriptions')).body;
      expect(list.find((x: any) => x.id === sub.id)).toMatchObject({ status: 'active', price_cents: 990, payments: 3, received_cents: 2489 + 990 + 990 });
      expect((await as('owner', 'POST', `/api/admin/subscriptions/${sub.id}/cancel`)).status).toBe(200);
      expect(calls.some((c) => c.method === 'PATCH' && c.path === '/v2/rec/RR2' && c.body.status === 'CANCELADA')).toBe(true);
      expect(sub.status).toBe('canceled');
      expect((await ownedProductIds(cust)).has(CLUB)).toBe(true); // até o fim do mês pago

      // cartão não aceita assinatura; Pix Automático indisponível na conta: a venda sai com Pix normal (renova pelo link)
      locrecDown = true;
      const fb = await buy('fabio@x.com', { customer: { name: 'Fabio Lima', document: '52998224725' } });
      expect(fb.status).toBe(201);
      const fo = db.orders.find((x) => x.public_token === fb.body.token)!;
      expect(fb.body.order.pix_code).toBe(`000201COB${fo.provider_charge_id}`);
      expect(db.subscriptions.find((x) => x.origin_order_id === fo.id)).toMatchObject({ rec_id: null, status: 'pending' });
      // o motivo da recusa fica registrado (Integrações → Testar Pix Automático mostra a última)
      expect(db.events.filter((e) => e.type === 'pix_auto_error' && e.order_id === fo.id).map((e) => e.data.error)).toEqual(['Efí respondeu 403: escopo locrec não liberado']);
      // teste do Pix Automático: 6 verificações, todas só de consulta (nada é criado na Efí)
      const before = calls.length;
      const diag = await (efi as any).diagnoseAuto();
      expect(diag).toHaveLength(6);
      expect(calls.slice(before).every((c) => c.method === 'GET')).toBe(true);
      expect(calls.slice(before).map((c) => c.path.split('?')[0])).toEqual(['/v2/cob', '/v2/locrec', '/v2/rec', '/v2/cobr', '/v2/webhookrec']);

      // Pix Automático desligado: o mesmo bump vira compra única (sem CPF, sem assinatura)
      g.value = { ...g.value, pixAuto: { enabled: false } };
      await refreshGateways(true);
      clearCheckoutCache();
      expect((await api('GET', '/api/public/checkouts/8931442')).body.bumps.find((b: any) => b.id === SUB_BUMP).recurring).toBeUndefined();
      const once = await buy('olga@x.com', { customer: { name: 'Olga Souza' } });
      expect(once.status).toBe(201);

      // compra com assinatura SEM CPF (feita com o Pix Automático desligado) e Pix vencido; depois o Pix Automático
      // é ligado: gerar o Pix de novo sai com Pix normal (renova pelo link), sem falhar com "Informe um CPF válido"
      g.value = { ...g.value, pixAuto: { enabled: true, account: '7654321' } };
      await refreshGateways(true);
      locrecDown = false;
      db.customers.find((c) => c.id === fo.customer_id)!.document = null;
      fo.expires_at = new Date(Date.now() - 60_000).toISOString();
      const rn = await api('POST', `/api/public/orders/${fb.body.token}/renew`);
      expect(rn.status).toBe(200);
      const no = db.orders.find((x) => x.public_token === rn.body.token)!;
      expect(no.id).not.toBe(fo.id);
      expect(no.status).toBe('pending');
      expect(no.pix_code).toBe(`000201COB${no.provider_charge_id}`);
    } finally {
      (efi as any).authed = realAuthed;
      g.value = before;
      await refreshGateways(true);
      db.checkout_bumps = db.checkout_bumps.filter((x) => x.bump_id !== SUB_BUMP);
      clearCheckoutCache();
    }
  });
  it('recuperação manual (botão em Vendas): e-mail + WhatsApp na hora; conta como o próximo lembrete e o automático segue a partir dele', async () => {
    const { sendWhatsAppRecoveries } = await import('./services/whatsapp.js');
    const r = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.55.1.2' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Rosa Manual', email: 'rosa.manual@x.com', phone: '11971234567' }, bump_ids: [], tracking: {} }) }).then((x) => x.json());
    const o = db.orders.find((x) => x.public_token === r.token)!;
    const mine = () => waSent.filter((w) => String(w.body?.number ?? '').includes('71234567') && w.body.text !== o.pix_code);
    const evs = () => db.events.filter((e) => e.type === 'wa_recovery' && e.order_id === o.id);
    o.created_at = new Date(Date.now() - 25 * 60_000).toISOString();
    await sendWhatsAppRecoveries();
    expect(mine()).toHaveLength(1); // 1º automático

    // botão: manda e-mail + WhatsApp agora e vira o 2º lembrete
    expect((await as('b', 'POST', `/api/admin/orders/${o.id}/recovery-email`)).status).not.toBe(200); // pedido da Prime: produtor não acessa
    const m = await as('owner', 'POST', `/api/admin/orders/${o.id}/recovery-email`);
    expect(m.status).toBe(200);
    expect(m.body).toMatchObject({ ok: true, whatsapp: true });
    expect(m.body.message).toMatch(/WhatsApp enviado \(2º lembrete\)/);
    expect(mine()).toHaveLength(2);
    expect(waSent.some((w) => String(w.body?.number ?? '').includes('71234567') && w.body.text === o.pix_code)).toBe(true); // + código Pix
    expect(evs().map((e) => e.data)).toEqual([{ attempt: 1 }, { attempt: 2, manual: true }]);
    expect(o.recovery_sent_at).toBeTruthy();

    // o automático NÃO manda logo depois do manual; o 3º conta a partir do manual (12 h − 3 h = 9 h)
    await sendWhatsAppRecoveries();
    expect(mine()).toHaveLength(2);
    evs().forEach((e) => (e.created_at = new Date(Date.now() - 8 * 60 * 60_000).toISOString()));
    await sendWhatsAppRecoveries();
    expect(mine()).toHaveLength(2); // 8 h depois do manual: ainda não
    evs().forEach((e) => (e.created_at = new Date(Date.now() - 9.2 * 60 * 60_000).toISOString()));
    await sendWhatsAppRecoveries();
    expect(mine()).toHaveLength(3);
    expect(evs().at(-1)!.data).toEqual({ attempt: 3 });

    // limite de 3 por cliente: o botão manual não manda o 4º no WhatsApp (o e-mail ainda vai)
    const m4 = await as('owner', 'POST', `/api/admin/orders/${o.id}/recovery-email`);
    expect(m4.status).toBe(200);
    expect(m4.body.whatsapp).toBe(false);
    expect(m4.body.message).toMatch(/limite de 3 lembretes/);
    expect(mine()).toHaveLength(3);
    expect(evs()).toHaveLength(3);
    // Pix novo do mesmo cliente: também não recebe (a contagem soma todos os pedidos dele em 7 dias)
    const r2 = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.55.1.2' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Rosa Manual', email: 'rosa.manual@x.com', phone: '11971234567' }, bump_ids: [], tracking: {} }) }).then((x) => x.json());
    const o2 = db.orders.find((x) => x.public_token === r2.token)!;
    expect(o2.customer_id).toBe(o.customer_id);
    o2.created_at = new Date(Date.now() - 25 * 60_000).toISOString();
    await sendWhatsAppRecoveries();
    expect(waSent.filter((w) => String(w.body?.number ?? '').includes('71234567') && w.body.text !== o.pix_code && w.body.text !== o2.pix_code)).toHaveLength(3);
    expect((await as('owner', 'POST', `/api/admin/orders/${o2.id}/recovery-email`)).body.whatsapp).toBe(false);
  }, 20_000);
  it('WhatsApp desconectou: a verificação mostra "desconectada" e o Reconectar gera QR Code novo e o código (sem derrubar instância conectada)', async () => {
    const wa = db.settings.find((x) => x.key === 'whatsapp')!;
    const before = wa.value;
    wa.value = { ...wa.value, instances: [...wa.value.instances, { name: 'caiu', token: 't3', active: true }] };
    const { saveWhatsAppConfig, getWhatsAppConfig } = await import('./services/whatsapp.js');
    await saveWhatsAppConfig({ ...(await getWhatsAppConfig()), instances: wa.value.instances }); // limpa o cache da configuração
    evoState.caiu = 'close';
    try {
      const st = (await as('owner', 'GET', '/api/admin/whatsapp/status')).body as any[];
      expect(st.find((x) => x.name === 'caiu')).toMatchObject({ ok: false, disconnected: true });
      expect(st.find((x) => x.name === 'checkout1')).toMatchObject({ ok: true });
      expect(st.find((x) => x.name === 'checkout1').disconnected).toBeUndefined();

      // só o Super Admin
      expect((await as('b', 'POST', '/api/admin/whatsapp/instances/caiu/reconnect', {})).status).toBe(403);
      evoCalls.length = 0;
      const r = await as('owner', 'POST', '/api/admin/whatsapp/instances/caiu/reconnect', { number: '(11) 98888-7777' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ok: true, connected: false, qr: 'data:image/png;base64,QRNOVO', pairingCode: 'WZYX1234' });
      expect(evoCalls).toEqual(['logout caiu', 'connect caiu 5511988887777']); // limpa a sessão travada e pede QR + código
      // reconectou: o número volta aquecendo (sem 1ª mensagem para desconhecidos por 3 dias)
      const wu = (await as('owner', 'GET', '/api/admin/whatsapp/warmup')).body;
      expect(wu.instances.caiu).toMatchObject({ reason: 'reconectado' });
      expect(new Date(wu.instances.caiu.until).getTime()).toBeGreaterThan(Date.now() + 2.9 * 86_400_000);

      // leu o QR: a consulta seguinte mostra conectado
      evoState.caiu = 'open';
      expect((await as('owner', 'GET', '/api/admin/whatsapp/instances/caiu/connect')).body).toMatchObject({ ok: true, connected: true });

      // instância conectada: reconectar não derruba nada
      evoCalls.length = 0;
      expect((await as('owner', 'POST', '/api/admin/whatsapp/instances/checkout1/reconnect', {})).body).toMatchObject({ ok: true, connected: true });
      expect(evoCalls.some((c) => c.startsWith('logout'))).toBe(false);
      expect((await as('owner', 'POST', '/api/admin/whatsapp/instances/naoexiste/reconnect', {})).status).toBe(404);
    } finally {
      delete evoState.caiu;
      wa.value = before;
      await saveWhatsAppConfig({ ...(await getWhatsAppConfig()), instances: before.instances });
    }
  });
  it('Clube (área de membros recorrente): planos fundador/padrão com preço travado, compra só no Pix, acesso com tolerância e cancelar pelo perfil', async () => {
    const { efi } = await import('./providers/index.js');
    const { refreshGateways } = await import('./services/gateways.js');
    const { clearCheckoutCache, syncOrderWithProvider } = await import('./services/orders.js');
    const subs = await import('./services/subscriptions.js');
    const { ownedProductIds, createMemberSession } = await import('./services/members.js');
    const DAY = 86_400_000;
    const g = db.settings.find((x) => x.key === 'gateways')!;
    const before = g.value;
    g.value = { ...g.value, efi: { ...(g.value.efi ?? {}), clientId: 'cid', clientSecret: 'csec', pixKey: 'pix@prime.com', certBase64: Buffer.from('cert').toString('base64'), webhookSecret: 'whsec123' }, pixAuto: { enabled: true, account: '7654321' } };
    await refreshGateways(true);
    const cob = new Map<string, string>();
    let recSeq = 100;
    const realAuthed = (efi as any).authed;
    (efi as any).authed = async (method: string, path: string, body?: any) => {
      const [p, qs] = path.split('?');
      let m;
      if ((m = p.match(/^\/v2\/cob\/(\w+)$/)) && method === 'PUT') return cob.set(m[1], 'ATIVA'), { txid: m[1], pixCopiaECola: `000201COB${m[1]}` };
      if ((m = p.match(/^\/v2\/cob\/(\w+)$/)) && method === 'GET') return { status: cob.get(m[1]), pix: cob.get(m[1]) === 'CONCLUIDA' ? [{ valor: body?.valor ?? '999.00' }] : [] };
      if (p === '/v2/locrec') return { id: 7 };
      if (p === '/v2/rec' && method === 'POST') return { idRec: `RC${++recSeq}` };
      if ((m = p.match(/^\/v2\/rec\/(\w+)$/)) && method === 'GET') return { idRec: m[1], status: 'CRIADA', ...(qs ? { dadosQR: { pixCopiaECola: `000201REC${m[1]}` } } : {}) };
      if ((m = p.match(/^\/v2\/rec\/(\w+)$/)) && method === 'PATCH') return { idRec: m[1], status: 'CANCELADA' };
      throw new Error(`Efí falsa: ${method} ${path}`);
    };
    const member = (session: string, method: string, path: string, body?: unknown) =>
      fetch(`${base}/api/members${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Member ${session}` }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    const buy = (email: string, slug: string, doc: string | null = '52998224725') =>
      fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.66.1.1' }, body: JSON.stringify({ checkout_slug: slug, customer: { name: 'Professora Ana', email, phone: '11987650000', ...(doc ? { document: doc } : {}) }, bump_ids: [], tracking: {} }) }).then(async (r) => ({ status: r.status, body: await r.json() }));
    try {
      // produto do Clube (área de membros por mensalidade): só o Super Admin cria
      const created = await as('owner', 'POST', '/api/admin/products', { name: 'Clube de Atividades', price_cents: 1990, delivery_type: 'members', active: true });
      expect(created.status).toBe(201);
      const CLUB = created.body.id;
      const slug = created.body.checkout.slug;
      expect((await as('b', 'PUT', `/api/admin/products/${CLUB}`, { club: true })).status).not.toBe(200);
      expect((await as('owner', 'POST', '/api/admin/club/plans', { product_id: CLUB, name: 'Fundador', price_cents: 990, on_sale: true })).status).toBe(400); // ainda não é Clube
      expect((await as('owner', 'PUT', `/api/admin/products/${CLUB}`, { club: true })).status).toBe(200);
      expect(db.products.find((x) => x.id === CLUB)).toMatchObject({ club: true, members_enabled: true }); // salvar só "club" não muda a entrega
      const fundador = (await as('owner', 'POST', '/api/admin/club/plans', { product_id: CLUB, name: 'Fundador', price_cents: 990, on_sale: true })).body;
      const padrao = (await as('owner', 'POST', '/api/admin/club/plans', { product_id: CLUB, name: 'Padrão', price_cents: 1990 })).body;
      expect((await as('b', 'GET', `/api/admin/club/plans?product_id=${CLUB}`)).status).toBe(403);
      clearCheckoutCache();

      // checkout do Clube: preço do plano à venda, mensal, só Pix
      const pub = (await api('GET', `/api/public/checkouts/${slug}`)).body;
      expect(pub.price_cents).toBe(990);
      expect(pub.club).toMatchObject({ monthly_cents: 990, plan: 'Fundador', auto: true });
      expect(pub.payment.card).toBeNull();
      expect((await buy('sem.cpf@x.com', slug, null)).status).toBe(400); // Pix Automático exige CPF

      // fundadora assina por R$ 9,90 (1 QR: paga e autoriza)
      const r = await buy('ana.fundadora@x.com', slug);
      expect(r.status).toBe(201);
      const o = db.orders.find((x) => x.public_token === r.body.token)!;
      expect(o).toMatchObject({ total_cents: 990, provider: 'efi' });
      expect(db.order_items.find((i) => i.order_id === o.id && i.kind === 'main')).toMatchObject({ product_id: CLUB, recurring: true });
      const sub = db.subscriptions.find((x) => x.origin_order_id === o.id)!;
      expect(sub).toMatchObject({ price_cents: 990, plan_id: fundador.id, plan_name: 'Fundador', method: 'pix_automatico', status: 'pending' });
      cob.set(o.provider_charge_id, 'CONCLUIDA');
      expect(await syncOrderWithProvider(o.id)).toBe('paid');
      expect(sub.status).toBe('active');
      expect(sub.started_at).toBeTruthy();
      expect((await ownedProductIds(o.customer_id)).has(CLUB)).toBe(true);

      // plano à venda agora é o Padrão: novos pagam R$ 19,90; a fundadora continua em R$ 9,90
      expect((await as('owner', 'POST', `/api/admin/club/plans/${padrao.id}/on-sale`)).status).toBe(200);
      expect((await api('GET', `/api/public/checkouts/${slug}`)).body.price_cents).toBe(1990);
      const r2 = await buy('bia.padrao@x.com', slug);
      const sub2 = db.subscriptions.find((x) => x.origin_order_id === db.orders.find((y) => y.public_token === r2.body.token)!.id)!;
      expect(sub2).toMatchObject({ price_cents: 1990, plan_name: 'Padrão' });
      expect(sub.price_cents).toBe(990);
      const plans = (await as('owner', 'GET', `/api/admin/club/plans?product_id=${CLUB}`)).body;
      expect(plans.find((p: any) => p.id === fundador.id)).toMatchObject({ on_sale: false, active_subscribers: 1 });

      // em atraso há 2 dias: acesso continua (tolerância); há 4 dias: pausa
      sub.paid_until = new Date(Date.now() - 2 * DAY).toISOString();
      sub.status = 'past_due';
      expect((await ownedProductIds(o.customer_id)).has(CLUB)).toBe(true);
      sub.paid_until = new Date(Date.now() - 4 * DAY).toISOString();
      await subs.runSubscriptionJobs();
      expect(sub.status).toBe('expired');
      expect((await ownedProductIds(o.customer_id)).has(CLUB)).toBe(false);

      // perfil do membro: vê a assinatura e cancela em 2 cliques (motivo opcional)
      sub.status = 'active';
      sub.paid_until = new Date(Date.now() + 20 * DAY).toISOString();
      const session = createMemberSession(o.customer_id);
      const mine = await member(session, 'GET', '/subscriptions');
      expect(mine.body[0]).toMatchObject({ id: sub.id, status_label: 'ativa', plan: 'Fundador', price_cents: 990, can_cancel: true });
      const other = createMemberSession(db.orders.find((y) => y.public_token === r2.body.token)!.customer_id);
      expect((await member(other, 'POST', `/subscriptions/${sub.id}/cancel`, {})).status).toBe(404); // só a própria assinatura
      expect((await member(session, 'POST', `/subscriptions/${sub.id}/cancel`, { reason: 'Está caro no momento' })).status).toBe(200);
      expect(sub).toMatchObject({ status: 'canceled', canceled_by: 'cliente', cancel_reason: 'Está caro no momento', rec_status: 'CANCELADA' });
      expect((await ownedProductIds(o.customer_id)).has(CLUB)).toBe(true); // segue até o fim do mês pago
      sub.paid_until = new Date(Date.now() - 1000).toISOString();
      expect((await ownedProductIds(o.customer_id)).has(CLUB)).toBe(false);

      // voltou depois de cancelar: entra no plano à venda (Padrão)
      const back = await buy('ana.fundadora@x.com', slug);
      expect(db.subscriptions.find((x) => x.origin_order_id === db.orders.find((y) => y.public_token === back.body.token)!.id)).toMatchObject({ price_cents: 1990, plan_name: 'Padrão' });
    } finally {
      (efi as any).authed = realAuthed;
      g.value = before;
      await refreshGateways(true);
      clearCheckoutCache();
    }
  });
  it('áudios no WhatsApp: 1º e 3º lembretes com texto → áudio → link + Pix, link rastreável, upsell texto → áudio → link (2 h depois, 1 a cada 7 dias), SAIR descadastra e relatório por áudio', async () => {
    const wa = await import('./services/waAudio.js');
    const { sendWhatsAppRecoveries } = await import('./services/whatsapp.js');
    const now = new Date().toISOString();
    const REC = '0c000000-0000-4000-8000-0000000000a1';
    const UPS = '0c000000-0000-4000-8000-0000000000a2';
    const CLUBE = '00000000-0000-4000-8000-000000000003'; // Kit Convites faz o papel do produto oferecido
    db.wa_audios = [
      { id: REC, kind: 'recovery', name: 'Lembrete final', file_url: 'https://fake.supabase.co/storage/v1/object/public/media/wa-audio/rec.mp3', active: true, created_at: now },
      { id: UPS, kind: 'upsell', name: 'Convite Clube', file_url: 'https://fake.supabase.co/storage/v1/object/public/media/wa-audio/ups.mp3', active: true, created_at: now },
    ];
    db.checkouts.push({ id: '0c000000-0000-4000-8000-0000000000c9', product_id: CLUBE, org_id: OWNER_ORG, slug: '8931499', name: 'Clube', price_cents: 990, active: true, provider: 'woovi', pix_expires_minutes: 30, theme: {}, fields: { phone: true, document: false }, tracking: {}, created_at: now });
    // painel: só o dono da plataforma configura; janela 0h–24h para o teste rodar a qualquer hora
    expect((await as('b', 'PUT', '/api/admin/whatsapp/audio/config', {})).status).toBe(403);
    const P1 = '00000000-0000-4000-8000-000000000001'; // Pack Etiquetas (produto do checkout 8931442)
    const P2 = '00000000-0000-4000-8000-000000000002';
    // sem produto marcado: nem recuperação por áudio nem upsell
    expect((await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config).toMatchObject({ recovery: { product_ids: [] }, upsell: { product_ids: [] } });
    expect((await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.products.map((p: any) => p.id)).toEqual(expect.arrayContaining([P1, P2, CLUBE]));
    const put = await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { windowStart: 0, windowEnd: 24, safety: { replyGate: false, recoveryGateFirst: false, waitHours: 24, dailyCapPerNumber: 500, coldGapMinutes: 0 }, recovery: { enabled: true, product_ids: [P1], openers: ['Oi {nome}, tudo bem? Vi que você não finalizou a compra, posso falar com você um segundo?'], openersLast: ['Oi {nome}, tudo bem? Seu pedido do {produto} ainda está reservado. Posso falar com você um segundo?'] }, upsell: { enabled: true, checkout_slug: '8931499', product_ids: [P2, P1], openers: ['Oi {nome}, tudo bem? Posso falar com você um segundo?'] } });
    expect(put.status).toBe(200);
    expect(put.body.upsell).toMatchObject({ delayMinutes: 120, validityHours: 48, opener: 'Oi {nome}, tudo bem? Posso falar com você um segundo?' });
    const buy = (name: string, email: string, phone: string, slug = '8931442', tracking: Record<string, string> = {}) =>
      fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `187.66.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}` }, body: JSON.stringify({ checkout_slug: slug, customer: { name, email, phone }, bump_ids: [], tracking }) }).then((x) => x.json());
    const pay = async (orderId: string) => {
      charges.get(orderId)!.status = 'COMPLETED';
      await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: orderId } });
      await settle();
      await settle();
    };
    const drain = async () => {
      for (const q of db.wa_queue ?? []) if (q.status === 'pending') q.run_at = new Date(Date.now() - 1000).toISOString();
      await wa.processWaQueue();
    };

    // ---------- recuperação: 1º e 3º lembretes = texto curto → áudio → link + Pix; o 2º segue em texto
    const r = await buy('Joana Audio', 'joana.audio@x.com', '11943215555');
    const o = db.orders.find((x) => x.public_token === r.token)!;
    o.created_at = new Date(Date.now() - 13 * 3600_000).toISOString();
    const texts = () => waSent.filter((w) => String(w.body?.number ?? '').includes('43215555'));
    const audios = () => waAudioSent.filter((w) => String(w.body?.number ?? '').includes('43215555'));
    const ago = (min: number) => db.events.filter((e) => e.type === 'wa_recovery' && e.order_id === o.id).forEach((e) => (e.created_at = new Date(Date.now() - min * 60_000).toISOString()));
    const rq = (n: number) => db.wa_queue.find((q) => q.order_id === o.id && q.kind === 'recovery' && q.attempt === n)!;
    // 1º lembrete: entra na fila (nada de texto comum)
    await sendWhatsAppRecoveries();
    expect(texts()).toHaveLength(0);
    expect(rq(1)).toMatchObject({ status: 'pending', step: 0, audio_id: REC });
    await wa.processWaQueue(); // passo 1: texto curto
    expect(texts()).toHaveLength(1);
    expect(texts()[0].body.text).toBe('Oi Joana, tudo bem? Vi que você não finalizou a compra, posso falar com você um segundo?');
    expect(audios()).toHaveLength(0);
    expect(new Date(rq(1).run_at).getTime() - Date.now()).toBeGreaterThan(35_000); // o áudio sai ~40 s depois
    await drain(); // passo 2: áudio, do mesmo número
    expect(audios()).toHaveLength(1);
    expect(audios()[0].body.audio).toContain('rec.mp3');
    expect(audios()[0].instance).toBe(texts()[0].instance);
    await drain(); // passo 3: link + Pix
    expect(rq(1).status).toBe('done');
    expect(texts().some((w) => /^Joana, segue aqui o link que a gente acabou de falar 👇\n/.test(w.body.text))).toBe(true);
    expect(texts().some((w) => w.body.text === o.pix_code)).toBe(true);
    // 2º lembrete: texto comum (como antes)
    ago(200);
    const before2 = texts().length;
    await sendWhatsAppRecoveries();
    expect(texts().length).toBeGreaterThan(before2);
    expect(db.wa_queue.filter((q) => q.order_id === o.id && q.kind === 'recovery')).toHaveLength(1);
    expect(audios()).toHaveLength(1);
    // 3º (último): a sequência de novo, com a 1ª mensagem do último lembrete
    ago(600);
    const before3 = texts().length;
    await sendWhatsAppRecoveries();
    expect(texts()).toHaveLength(before3);
    expect(rq(3)).toMatchObject({ status: 'pending', step: 0 });
    await wa.processWaQueue();
    expect(texts().at(-1)!.body.text).toBe('Oi Joana, tudo bem? Seu pedido do Pack Etiquetas ainda está reservado. Posso falar com você um segundo?');
    await drain();
    await drain();
    expect(rq(3).status).toBe('done');
    expect(audios()).toHaveLength(2);
    const linkMsg = texts().slice(before3).find((w) => /segue aqui o link/.test(w.body.text))!;
    expect(linkMsg.instance).toBe(audios()[1].instance); // mesma conversa, mesmo número
    expect(linkMsg.body.text).toMatch(/toque e segure/); // aviso do Pix copia e cola que vem logo abaixo
    const tok = linkMsg.body.text.match(/https:\/\/checkout\.loja\.com\/r\/([0-9A-Za-z]{20,})/)![1];
    expect(texts().slice(before3).some((w) => w.body.text === o.pix_code)).toBe(true); // + o Pix copia e cola
    await sendWhatsAppRecoveries();
    expect(audios()).toHaveLength(2); // nunca um 4º
    // fora do horário: o lembrete vai em texto na hora (não espera)
    const { inWindow } = wa;
    expect(inWindow(wa.waAudioSchema.parse({}), Date.parse('2026-11-20T02:00:00Z'))).toBe(false);
    // clique: conta, leva ao Pix com as UTMs whatsapp/audio/recuperacao/{audio_id} e marca o pedido
    const go = await fetch(`${base}/r/${tok}`, { redirect: 'manual' });
    expect(go.status).toBe(302);
    expect(go.headers.get('location')).toBe(`/pedido/${r.token}?utm_source=whatsapp&utm_medium=audio&utm_campaign=recuperacao&utm_content=${REC}`);
    expect(db.wa_links.find((l) => l.token === tok)!.clicks).toBe(1);
    expect(o).toMatchObject({ audio_id: REC, wa_link_token: tok });
    expect((await fetch(`${base}/r/AAAAAAAAAAAAAAAAAAAAAA`, { redirect: 'manual' })).headers.get('location')).toBe('/'); // inventado
    await pay(o.id);
    const ap = ptCalls.filter((c) => c.event === 'sale.approved' && c.body.transaction_id === o.id);
    expect(ap[0].body).toMatchObject({ content_category: 'whatsapp_audio_recuperacao', audio_id: REC });
    const pub = await api('GET', `/api/public/orders/${r.token}`);
    expect(pub.body).toMatchObject({ content_category: 'whatsapp_audio_recuperacao', audio_id: REC }); // Purchase do Pixel também

    // ---------- upsell: comprou → 2 h depois, texto curto → áudio → link com a validade
    const b = await buy('Bruno Clube', 'bruno.clube@x.com', '11955556666');
    const bo = db.orders.find((x) => x.public_token === b.token)!;
    await pay(bo.id);
    const uq = db.wa_queue.find((q) => q.order_id === bo.id && q.kind === 'upsell')!;
    expect(uq.status).toBe('pending');
    const wait = new Date(uq.run_at).getTime() - Date.now();
    expect(wait).toBeGreaterThan(119 * 60_000); // ~2 h depois da compra
    await wa.processWaQueue();
    const bt = () => waSent.filter((w) => String(w.body?.number ?? '').includes('55556666'));
    const ba = () => waAudioSent.filter((w) => String(w.body?.number ?? '').includes('55556666'));
    const deliveryMsgs = bt().length; // a entrega da compra (já existia)
    await drain(); // passo 1: texto
    expect(bt()).toHaveLength(deliveryMsgs + 1);
    expect(bt().at(-1)!.body.text).toBe('Oi Bruno, tudo bem? Posso falar com você um segundo?');
    expect(ba()).toHaveLength(0);
    expect(new Date(uq.run_at).getTime() - Date.now()).toBeGreaterThan(40_000); // o áudio sai ~45 s depois
    await drain(); // passo 2: áudio, do mesmo número
    expect(ba()).toHaveLength(1);
    expect(ba()[0].body.audio).toContain('ups.mp3');
    expect(ba()[0].instance).toBe(bt().at(-1)!.instance);
    await drain(); // passo 3: link
    expect(uq.status).toBe('done');
    const up = bt().at(-1)!.body.text as string;
    expect(up).toMatch(/^Bruno, segue aqui o link que a gente acabou de falar 👇\n/); // cita o áudio que acabou de ir
    expect(up).toMatch(/vale até \d\d\/\d\d às \d\d:\d\d/);
    const utok = up.match(/\/r\/([0-9A-Za-z]{20,})/)![1];
    const ugo = await fetch(`${base}/r/${utok}`, { redirect: 'manual' });
    const loc = new URL(ugo.headers.get('location')!, 'https://x');
    expect(loc.pathname).toBe('/checkout');
    expect(Object.fromEntries(loc.searchParams)).toMatchObject({ produto_id: '8931499', utm_source: 'whatsapp', utm_medium: 'audio', utm_campaign: 'upsell', utm_content: UPS, wa: utok });
    // compra pelo link: o pedido guarda de qual áudio veio
    const c = await buy('Bruno Clube', 'bruno.clube@x.com', '11955556666', '8931499', Object.fromEntries(loc.searchParams));
    const co = db.orders.find((x) => x.public_token === c.token)!;
    expect(co).toMatchObject({ audio_id: UPS, wa_link_token: utok });
    expect(co.tracking).toMatchObject({ content_category: 'whatsapp_audio_upsell', wa_audio_id: UPS });
    await pay(co.id);
    // "wa" sem utm de áudio (link antigo guardado no navegador) não marca a venda
    const d = await buy('Dani Outro', 'dani.outro@x.com', '11966667777', '8931499', { utm_source: 'facebook', wa: utok });
    expect(db.orders.find((x) => x.public_token === d.token)!.tracking.wa_audio_id).toBeUndefined();

    // no máximo 1 upsell a cada 7 dias; quem já comprou o produto oferecido não recebe
    const b2 = await buy('Bruno Clube', 'bruno.clube@x.com', '11955556666');
    await pay(db.orders.find((x) => x.public_token === b2.token)!.id);
    expect(db.wa_queue.filter((q) => q.kind === 'upsell' && q.phone === '5511955556666')).toHaveLength(1);
    expect(await wa.upsellBlocked({ customerId: bo.customer_id, phone: '5511955556666', productId: CLUBE })).toBe('já comprou o produto');
    expect(db.wa_queue.some((q) => q.kind === 'upsell' && q.order_id === o.id)).toBe(true); // a Joana pagou pela recuperação: também recebe o convite
    const dani = db.orders.find((x) => x.public_token === d.token)!;
    expect(await wa.upsellBlocked({ customerId: dani.customer_id, phone: '5511966667777', productId: CLUBE })).toBeNull(); // nunca recebeu e não comprou

    // só os produtos marcados no painel: upsell para quem pagou um deles; recuperação por áudio só desses produtos
    const cfgNow = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...cfgNow, recovery: { enabled: true, product_ids: [P2] }, upsell: { ...cfgNow.upsell, product_ids: [P2] } });
    const f = await buy('Fabio Outro', 'fabio.outro@x.com', '11988887777');
    const fo = db.orders.find((x) => x.public_token === f.token)!;
    expect(await wa.queueRecoveryAudio({ ...fo, customer: { phone: '11988887777' }, items: [{ kind: 'main', product_id: P1 }] })).toBe(false); // Pack Etiquetas não marcado: 3º em texto
    expect(await wa.queueRecoveryAudio({ ...fo, customer: { phone: '11988887777' }, items: [{ kind: 'main', product_id: P2 }] })).toBe(true);
    db.wa_queue = db.wa_queue.filter((q) => q.order_id !== fo.id);
    await pay(fo.id); // comprou só o Pack Etiquetas (não marcado no upsell)
    expect(db.wa_queue.some((q) => q.order_id === fo.id)).toBe(false);
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', cfgNow);

    // ---------- SAIR pelo WhatsApp: descadastra (só com o endereço assinado) e cancela o que estava na fila
    const e = await buy('Elisa Sair', 'elisa.sair@x.com', '11977778888');
    await pay(db.orders.find((x) => x.public_token === e.token)!.id);
    const eq = db.wa_queue.find((q) => q.phone === '5511977778888')!;
    expect(eq.status).toBe('pending');
    const msg = { event: 'messages.upsert', instance: 'checkout1', data: { key: { remoteJid: '5511977778888@s.whatsapp.net', fromMe: false }, message: { conversation: 'Sair.' } } };
    expect((await api('POST', '/api/webhooks/evolution/0123456789abcdef0123456789abcdef', msg)).status).toBe(401);
    expect(await wa.handleEvolutionEvent({ ...msg, data: { ...msg.data, message: { conversation: 'quero saber mais' } } })).toBe(0);
    const hook = await as('owner', 'POST', '/api/admin/whatsapp/instances/checkout1/optout-webhook', {});
    expect(hook.body).toMatchObject({ ok: true });
    expect(evoHooks.checkout1).toMatchObject({ enabled: true, events: ['MESSAGES_UPSERT'] });
    const sig = String(evoHooks.checkout1.url).split('/').pop();
    expect((await api('POST', `/api/webhooks/evolution/${sig}`, msg)).status).toBe(200);
    await settle();
    expect(db.wa_optouts.map((x) => x.phone)).toEqual(expect.arrayContaining(['5511977778888', '551177778888']));
    expect(eq).toMatchObject({ status: 'canceled' });
    // instância que já manda as mensagens para outro sistema (ex.: um robô): não troca sem confirmar
    evoHooks.checkout2 = { enabled: true, url: 'https://meu-robo.com/hook' };
    const keep = await as('owner', 'POST', '/api/admin/whatsapp/instances/checkout2/optout-webhook', {});
    expect(keep.body).toMatchObject({ ok: false, current: 'https://meu-robo.com/hook' });
    expect(evoHooks.checkout2.url).toBe('https://meu-robo.com/hook');

    // ---------- fora do horário (8h–20h de Brasília): espera a próxima abertura
    const cfg = wa.waAudioSchema.parse({});
    expect(wa.inWindow(cfg, Date.parse('2026-11-20T23:30:00Z'))).toBe(false); // 20h30 em Brasília
    expect(wa.inWindow(cfg, Date.parse('2026-11-20T11:05:00Z'))).toBe(true); // 8h05
    const next = wa.nextWindowStart(cfg, Date.parse('2026-11-20T23:30:00Z'));
    expect(next).toBeGreaterThanOrEqual(Date.parse('2026-11-21T11:00:00Z'));
    expect(next).toBeLessThan(Date.parse('2026-11-21T11:15:00Z'));

    // ---------- relatório por áudio (painel)
    const rep = await as('owner', 'GET', '/api/admin/whatsapp/audio');
    expect(rep.status).toBe(200);
    expect(rep.body.webhook_url).not.toMatch(/[0-9a-f]{32}/); // a assinatura não aparece no painel
    const ru = rep.body.audios.find((x: any) => x.id === UPS);
    expect(ru).toMatchObject({ sent: 2, clicks: 1, orders: 1, paid: 1, revenue_cents: 990, conversion: 50 }); // Joana e Bruno receberam; o Bruno comprou
    expect(rep.body.audios.find((x: any) => x.id === REC)).toMatchObject({ sent: 2, clicks: 1, paid: 1 }); // 1º e 3º lembretes
    expect(rep.body.optouts.length).toBeGreaterThan(0);
  }, 30_000);
  it('página de vendas de upsell: painel cria, /oferta/slug abre com os dados no HTML, já preenchido pelo link do áudio/pedido, Pix na própria página e números por página', async () => {
    const now = new Date().toISOString();
    const CK = '0c000000-0000-4000-8000-0000000000c9'; // checkout 8931499 (Kit Convites) criado no teste dos áudios
    if (!db.checkouts.some((c) => c.id === CK)) db.checkouts.push({ id: CK, product_id: '00000000-0000-4000-8000-000000000003', org_id: OWNER_ORG, slug: '8931499', name: 'Clube', price_cents: 990, active: true, provider: 'woovi', pix_expires_minutes: 30, theme: {}, fields: { phone: true, document: false }, tracking: {}, created_at: now });
    // só o dono da plataforma
    expect((await as('b', 'GET', '/api/admin/upsell-pages')).status).toBe(403);
    const bad = await as('owner', 'POST', '/api/admin/upsell-pages', { slug: 'Clube VIP!', checkout_id: CK, title: 'x', headline: 'y' });
    expect(bad.status).toBe(400);
    const created = await as('owner', 'POST', '/api/admin/upsell-pages', {
      slug: 'clube', checkout_id: CK, title: 'Clube — upsell', headline: 'Entre no Clube de Atividades', subheadline: 'Atividades novas toda semana',
      video_url: 'https://fake.supabase.co/storage/v1/object/public/media/offer/hd.mp4', video_sd_url: 'https://fake.supabase.co/storage/v1/object/public/media/offer/sd.mp4', poster_url: 'https://fake.supabase.co/storage/v1/object/public/media/offer/poster.jpg',
      cta_text: 'Quero entrar no Clube', bullets: ['Atividades prontas', 'Cancele quando quiser'], button_delay_seconds: 0,
    });
    expect(created.status).toBe(201);
    expect((await as('owner', 'POST', '/api/admin/upsell-pages', { slug: 'clube', checkout_id: CK, title: 'Outra', headline: 'Outra' })).status).toBe(409); // endereço repetido

    // página pública: dados + checkout que cobra; HTML já traz tudo (abre sem esperar a API)
    const pub = await api('GET', '/api/public/offers/clube');
    expect(pub.body).toMatchObject({ headline: 'Entre no Clube de Atividades', cta_text: 'Quero entrar no Clube', checkout_slug: '8931499', video: { hd: expect.stringContaining('hd.mp4'), sd: expect.stringContaining('sd.mp4') } });
    expect(pub.body.checkout).toMatchObject({ slug: '8931499', price_cents: 990 });
    expect(pub.body).not.toHaveProperty('checkout_id');
    expect((await api('GET', '/api/public/offers/nao-existe')).status).toBe(404);
    // já preenchido: pelo pedido pago (?o=) — e nada com token inventado
    const paidOrder = db.orders.find((o) => o.status === 'paid' && o.customer_id)!;
    const pre = await api('GET', `/api/public/offers/clube/prefill?o=${paidOrder.public_token}`);
    expect(pre.body.customer.email).toBe(db.customers.find((c) => c.id === paidOrder.customer_id)!.email);
    expect((await api('GET', '/api/public/offers/clube/prefill?o=abc&wa=AAAAAAAAAAAAAAAAAAAAAA')).body.customer).toBeNull();

    // visita + clique (estatística) e compra pela página: o pedido guarda de qual página veio
    for (const type of ['offer_view', 'offer_view', 'offer_click']) await api('POST', '/api/public/events', { checkout_slug: '8931499', type, session_id: 's-offer-1', data: { offer: 'clube' } });
    await settle();
    const r = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.77.1.9' }, body: JSON.stringify({ checkout_slug: '8931499', customer: { name: 'Olga Oferta', email: 'olga.oferta@x.com', phone: '11912340000' }, bump_ids: [], tracking: { offer: 'clube' } }) }).then((x) => x.json());
    expect(r.order.pix_code).toBeTruthy(); // o Pix aparece na própria página
    const oo = db.orders.find((x) => x.public_token === r.token)!;
    expect(oo.tracking.offer).toBe('clube');
    charges.get(oo.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: oo.id } });
    await settle();
    await settle();
    const list = await as('owner', 'GET', '/api/admin/upsell-pages');
    expect(list.body.ready).toBe(true);
    expect(list.body.pages[0]).toMatchObject({ slug: 'clube', url: 'https://checkout.loja.com/oferta/clube', stats: { views: 1, clicks: 1, orders: 1, paid: 1, revenue_cents: 990 } });

    // HTML da página: título, dados embutidos, capa pré-carregada e fora do Google
    const html = await fetch(`${base}/oferta/clube`).then((x) => x.text());
    if (html.includes('<div id="root">')) {
      expect(html).toContain('id="ck-offer"');
      expect(html).toContain('<title>Entre no Clube de Atividades</title>');
      expect(html).toContain('poster.jpg');
      expect(html).toContain('noindex');
    }

    // link do áudio de upsell leva para a página de vendas (com as UTMs e o token)
    const wa = await import('./services/waAudio.js');
    const cfg = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body;
    expect(cfg.pages.map((p: any) => p.slug)).toContain('clube');
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...cfg.config, upsell: { ...cfg.config.upsell, enabled: true, page_slug: 'clube', product_ids: ['00000000-0000-4000-8000-000000000001'] } });
    const g = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.77.1.10' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Gina Pagina', email: 'gina.pagina@x.com', phone: '11912349999' }, bump_ids: [], tracking: {} }) }).then((x) => x.json());
    const go = db.orders.find((x) => x.public_token === g.token)!;
    charges.get(go.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: go.id } });
    await settle();
    await settle();
    const q = db.wa_queue.find((x) => x.order_id === go.id && x.kind === 'upsell')!;
    expect(q).toBeTruthy();
    for (let i = 0; i < 3; i++) {
      q.run_at = new Date(Date.now() - 1000).toISOString();
      await wa.processWaQueue();
    }
    expect(q.status).toBe('done');
    const link = db.wa_links.find((l) => l.token === q.link_token)!;
    expect(link.target_url).toBe('/oferta/clube');
    const red = await fetch(`${base}/r/${link.token}`, { redirect: 'manual' });
    const loc = new URL(red.headers.get('location')!, 'https://x');
    expect(loc.pathname).toBe('/oferta/clube');
    expect(loc.searchParams.get('wa')).toBe(link.token);
    expect(loc.searchParams.get('utm_medium')).toBe('audio');
    // e a página já vem preenchida com os dados de quem recebeu o áudio
    expect((await api('GET', `/api/public/offers/clube/prefill?wa=${link.token}`)).body.customer).toMatchObject({ email: 'gina.pagina@x.com', name: 'Gina Pagina' });

    // produto com upsell por PÁGINA: depois de pagar, a página do pedido manda para /oferta/clube (no lugar do popup)
    const P1 = '00000000-0000-4000-8000-000000000001';
    const before = db.upsells.find((u) => u.product_id === P1) ? { ...db.upsells.find((u) => u.product_id === P1) } : null;
    expect((await as('owner', 'PUT', `/api/admin/products/${P1}/upsell`, { page_id: created.body.id, active: true })).status).toBe(200);
    expect(db.upsells.find((u) => u.product_id === P1)).toMatchObject({ page_id: created.body.id, offer_product_id: '00000000-0000-4000-8000-000000000003', price_cents: 990 });
    expect((await as('owner', 'PUT', `/api/admin/products/00000000-0000-4000-8000-000000000003/upsell`, { page_id: created.body.id })).status).toBe(400); // página que vende o próprio produto
    const h = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.77.1.11' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Helena Redireciona', email: 'helena.redir@x.com', phone: '11912348888' }, bump_ids: [], tracking: {} }) }).then((x) => x.json());
    const ho = db.orders.find((x) => x.public_token === h.token)!;
    charges.get(ho.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: ho.id } });
    await settle();
    await settle();
    const paidView = await api('GET', `/api/public/orders/${h.token}`);
    expect(paidView.body.upsell).toMatchObject({ page_slug: 'clube' });
    // compra a um toque na página (dados do pedido, nada para preencher)
    expect((await api('GET', `/api/public/offers/clube/prefill?o=${h.token}`)).body.customer).toMatchObject({ name: 'Helena Redireciona', has_document: false });
    expect((await api('POST', '/api/public/offers/clube/buy', {})).status).toBe(400); // sem pedido/áudio: usa o formulário
    const one = await api('POST', '/api/public/offers/clube/buy', { o: h.token, tracking: { utm_source: 'pagina' } });
    expect(one.status).toBe(201);
    expect(one.body.order.pix_code).toBeTruthy();
    const no = db.orders.find((x) => x.public_token === one.body.token)!;
    expect(no).toMatchObject({ customer_id: ho.customer_id });
    expect(no.tracking).toMatchObject({ offer: 'clube', utm_source: 'pagina' });
    charges.get(no.id)!.status = 'COMPLETED';
    await api('POST', '/api/webhooks/woovi', { event: 'OPENPIX:CHARGE_COMPLETED', charge: { correlationID: no.id } });
    await settle();
    await settle();
    expect((await api('GET', `/api/public/orders/${h.token}`)).body.upsell).toBeNull(); // já comprou pela página: não redireciona de novo
    // volta ao popup quando a página sai do upsell
    if (before) {
      await as('owner', 'PUT', `/api/admin/products/${P1}/upsell`, { page_id: null, offer_product_id: before.offer_product_id, price_cents: before.price_cents, active: true });
      expect(db.upsells.find((u) => u.product_id === P1)!.page_id).toBeNull();
    }

    // modelo "Destaque": salva e a página pública recebe os dados do modelo; endereço que não é https é recusado
    const sp = await as('owner', 'PUT', `/api/admin/upsell-pages/${created.body.id}`, { ...created.body, checkout: undefined, design: { template: 'spotlight', bg_url: 'https://fake.supabase.co/storage/v1/object/public/media/bg.webp#w=1600&h=900', logo_url: null, marquee: 'CONDIÇÃO ÚNICA, SOMENTE AGORA!', price_note: '' } });
    expect(sp.status).toBe(200);
    expect((await api('GET', '/api/public/offers/clube')).body.design).toMatchObject({ template: 'spotlight', marquee: 'CONDIÇÃO ÚNICA, SOMENTE AGORA!', bg_url: expect.stringContaining('bg.webp'), price_note: null });
    expect((await as('owner', 'PUT', `/api/admin/upsell-pages/${created.body.id}`, { ...created.body, checkout: undefined, design: { template: 'spotlight', bg_url: 'http://inseguro.com/x.jpg' } })).status).toBe(400);
    expect((await as('owner', 'GET', '/api/admin/upsell-pages')).body.design_ready).toBe(true);

    // página pausada sai do ar
    await as('owner', 'PUT', `/api/admin/upsell-pages/${created.body.id}`, { ...created.body, checkout: undefined, active: false });
    expect((await api('GET', '/api/public/offers/clube')).status).toBe(404);
  }, 30_000);
  it('upsell por áudio para compradores antigos: 1 pessoa a cada 30 min, mais recentes primeiro, uma vez por pessoa, só no horário', async () => {
    const wa = await import('./services/waAudio.js');
    const P1 = '00000000-0000-4000-8000-000000000001';
    const DAY = 24 * 3600_000;
    const mk = (n: number, daysAgo: number, product = P1) => {
      const cid = `0f000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
      if (!db.customers.some((c) => c.id === cid)) db.customers.push({ id: cid, name: `Antigo ${n}`, email: `antigo${n}@x.com`, phone: `1198000${String(n).padStart(4, '0')}`, created_at: new Date().toISOString() });
      const oid = crypto.randomUUID();
      const at = new Date(Date.now() - daysAgo * DAY).toISOString();
      db.orders.push({ id: oid, number: 9000 + n * 10 + daysAgo, public_token: crypto.randomBytes(24).toString('hex'), status: 'paid', paid_at: at, created_at: at, customer_id: cid, checkout_id: '00000000-0000-4000-8000-0000000000c1', org_id: OWNER_ORG, total_cents: 1999, tracking: {}, kind: 'sale' });
      db.order_items.push({ id: crypto.randomUUID(), order_id: oid, kind: 'main', product_id: product, name: 'Pack', price_cents: 1999 });
      return { oid, cid };
    };
    const a = mk(61, 2); // mais recente
    mk(61, 20); // mesma pessoa, compra antiga: não recebe duas vezes
    const b = mk(62, 5);
    mk(63, 200); // fora do período (90 dias)
    mk(64, 3, '00000000-0000-4000-8000-000000000002'); // produto não marcado
    const cfg = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...cfg, windowStart: 0, windowEnd: 24, upsell: { ...cfg.upsell, enabled: true, page_slug: '', checkout_slug: '8931499', product_ids: [P1] }, backfill: { enabled: true, daysBack: 90, intervalMinutes: 30 } });
    db.settings = db.settings.filter((x) => x.key !== 'wa_audio_backfill');
    const queuedFor = (cid: string) => (db.wa_queue ?? []).filter((q) => q.customer_id === cid && q.kind === 'upsell');
    const t0 = Date.now();
    const first = await wa.runUpsellBackfill(t0);
    expect(first).toBe(a.oid); // mais recente primeiro
    expect(queuedFor(a.cid)).toHaveLength(1);
    expect(await wa.runUpsellBackfill(t0 + 5 * 60_000)).toBeNull(); // ainda não deu 30 min
    const second = await wa.runUpsellBackfill(t0 + 31 * 60_000);
    expect(second).toBe(b.oid);
    // os próximos nunca repetem quem já recebeu, nem quem está fora do período ou comprou produto não marcado
    for (let i = 2; i < 30; i++) {
      const id = await wa.runUpsellBackfill(t0 + i * 31 * 60_000);
      if (id) expect([a.oid, b.oid]).not.toContain(id);
    }
    expect(queuedFor(a.cid)).toHaveLength(1);
    expect(queuedFor('0f000000-0000-4000-8000-000000000063')).toHaveLength(0);
    expect(queuedFor('0f000000-0000-4000-8000-000000000064')).toHaveLength(0);
    // painel mostra o andamento
    const st = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.backfill;
    expect(st.sent).toBeGreaterThanOrEqual(2);
    expect(st.remaining).toBe(0);
    // fora do horário (20h30 em Brasília com janela 8h–20h): espera
    const c2 = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...c2, windowStart: 8, windowEnd: 20 });
    mk(65, 1);
    db.settings = db.settings.filter((x) => x.key !== 'wa_audio_backfill');
    expect(await wa.runUpsellBackfill(Date.parse('2026-11-20T23:30:00Z'))).toBeNull();
    expect(await wa.runUpsellBackfill(Date.parse('2026-11-21T12:00:00Z'))).toBeTruthy(); // 9h: segue
    // desligado: não envia
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...c2, backfill: { ...c2.backfill, enabled: false } });
    mk(66, 1);
    db.settings = db.settings.filter((x) => x.key !== 'wa_audio_backfill');
    expect(await wa.runUpsellBackfill(Date.parse('2026-11-21T13:00:00Z'))).toBeNull();
  }, 30_000);
  it('recuperação por áudio fora do horário: o lembrete vai em texto na hora (não fica esperando)', async () => {
    const wa = await import('./services/waAudio.js');
    const { sendWhatsAppRecoveries } = await import('./services/whatsapp.js');
    const h = new Date(Date.now() - 3 * 3600_000).getUTCHours(); // hora agora em Brasília
    const cfg = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    // janela que NÃO inclui a hora atual
    const win = h >= 22 ? { windowStart: 0, windowEnd: 1 } : { windowStart: h + 1, windowEnd: h + 2 };
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...cfg, ...win, recovery: { ...cfg.recovery, enabled: true, attempts: [1, 3], product_ids: ['00000000-0000-4000-8000-000000000001'] } });
    expect(wa.inWindow(wa.waAudioSchema.parse(win))).toBe(false);
    const r = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.77.2.1' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Nina Noite', email: 'nina.noite@x.com', phone: '11934561111' }, bump_ids: [], tracking: {} }) }).then((x) => x.json());
    const o = db.orders.find((x) => x.public_token === r.token)!;
    o.created_at = new Date(Date.now() - 25 * 60_000).toISOString();
    await sendWhatsAppRecoveries();
    const mine = waSent.filter((w) => String(w.body?.number ?? '').includes('34561111'));
    expect(mine.length).toBeGreaterThan(0); // 1º lembrete em texto, na hora
    expect(mine[0].body.text).toMatch(/Pack Etiquetas/);
    expect((db.wa_queue ?? []).some((q) => q.order_id === o.id)).toBe(false);
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', cfg);
  });
  it('rodízio dos áudios da recuperação: 1º lembrete reveza, mas nunca usa o áudio reservado ao último', async () => {
    const wa = await import('./services/waAudio.js');
    const now = new Date().toISOString();
    const A = '0c000000-0000-4000-8000-0000000000b1', B = '0c000000-0000-4000-8000-0000000000b2', LAST = '0c000000-0000-4000-8000-0000000000b3';
    const keep = db.wa_audios;
    db.wa_audios = [
      { id: A, kind: 'recovery', name: 'Rec A', file_url: 'https://x/a.mp3', active: true, created_at: now },
      { id: B, kind: 'recovery', name: 'Rec B', file_url: 'https://x/b.mp3', active: true, created_at: now },
      { id: LAST, kind: 'recovery', name: 'Última chance', file_url: 'https://x/l.mp3', active: true, created_at: now },
    ];
    const cfg = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...cfg, windowStart: 0, windowEnd: 24, recovery: { ...cfg.recovery, enabled: true, attempts: [1, 3], audioFirst: '', audioLast: LAST, product_ids: ['00000000-0000-4000-8000-000000000001'] } });
    const used = new Set<string>();
    for (let i = 0; i < 24; i++) {
      const o = { id: crypto.randomUUID(), customer_id: null, customer: { phone: '11977770000' }, items: [{ kind: 'main', product_id: '00000000-0000-4000-8000-000000000001' }] };
      db.orders.push({ id: o.id, status: 'pending', created_at: now, public_token: crypto.randomBytes(24).toString('hex') });
      expect(await wa.queueRecoveryAudio(o, 1)).toBe(true);
      used.add(db.wa_queue.find((q) => q.order_id === o.id)!.audio_id);
      expect(await wa.queueRecoveryAudio(o, 3)).toBe(true);
      expect(db.wa_queue.find((q) => q.order_id === o.id && q.attempt === 3)!.audio_id).toBe(LAST); // último: sempre o reservado
    }
    expect(used.has(LAST)).toBe(false); // 1º lembrete nunca usa o de "última chance"
    expect([...used].sort()).toEqual([A, B].sort()); // e reveza entre os outros
    db.wa_audios = keep;
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', cfg);
  });
  it('upsell 2 (última chamada): 6 h depois do 1º, áudio próprio, link com o 1º mês por R$ 5,90 só por 24 h', async () => {
    const wa = await import('./services/waAudio.js');
    const now = new Date().toISOString();
    const P1 = '00000000-0000-4000-8000-000000000001';
    const CK = '0c000000-0000-4000-8000-0000000000c9'; // checkout 8931499 (R$ 9,90)
    const UPS = '0c000000-0000-4000-8000-0000000000a2';
    const UPS2 = '0c000000-0000-4000-8000-0000000000a9';
    db.wa_audios = (db.wa_audios ?? []).filter((a) => a.id !== UPS2);
    if (!db.wa_audios.some((a) => a.id === UPS)) db.wa_audios.push({ id: UPS, kind: 'upsell', name: 'Convite', file_url: 'https://fake.supabase.co/a/ups.mp3', active: true, created_at: now });
    db.wa_audios.push({ id: UPS2, kind: 'upsell', name: 'Última chamada', file_url: 'https://fake.supabase.co/a/ultima.mp3', active: true, created_at: now });
    db.upsell_pages = (db.upsell_pages ?? []).filter((p) => p.slug !== 'ultima');
    db.upsell_pages.push({ id: '0e000000-0000-4000-8000-0000000000u2'.replace('u2', 'f2'), slug: 'ultima', checkout_id: CK, title: 'Última', headline: 'Última chance', cta_text: 'Quero', bullets: [], button_delay_seconds: 0, active: true, created_at: now, updated_at: now });
    const cfg = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    const put = await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...cfg, windowStart: 0, windowEnd: 24, upsell: { ...cfg.upsell, enabled: true, page_slug: 'ultima', product_ids: [P1] }, upsell2: { enabled: true, delayHours: 6, firstMonthCents: 590, validityHours: 24, audio: UPS2, openers: ['Oi {nome}, tudo bem? Consegui uma condição especial pra você entrar no {produto}. Posso te mandar rapidinho?'] }, backfill: { ...cfg.backfill, enabled: false } });
    expect(put.status).toBe(200);
    expect(put.body.upsell2).toMatchObject({ opener: expect.stringContaining('condição especial'), linkText: expect.stringContaining('{preco}') });

    // cliente que recebeu o 1º upsell há 7 h e não comprou
    const r = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.77.3.1' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Ursula Ultima', email: 'ursula.ultima@x.com', phone: '11945670001' }, bump_ids: [], tracking: {} }) }).then((x) => x.json());
    const o = db.orders.find((x) => x.public_token === r.token)!;
    o.status = 'paid';
    o.paid_at = new Date(Date.now() - 9 * 3600_000).toISOString();
    db.wa_queue = (db.wa_queue ?? []).filter((q) => q.order_id !== o.id);
    db.wa_queue.push({ id: crypto.randomUUID(), kind: 'upsell', attempt: null, status: 'done', step: 2, error: 'respondeu', customer_id: o.customer_id, order_id: o.id, phone: '5511945670001', audio_id: UPS, run_at: now, attempts: 3, created_at: new Date(Date.now() - 7 * 3600_000).toISOString(), updated_at: new Date(Date.now() - 7 * 3600_000).toISOString() });
    // um 1º upsell de só 2 h atrás ainda não ganha a última chamada
    const r2 = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.77.3.2' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Vitor Recente', email: 'vitor.recente@x.com', phone: '11945670002' }, bump_ids: [], tracking: {} }) }).then((x) => x.json());
    const o2 = db.orders.find((x) => x.public_token === r2.token)!;
    db.wa_queue.push({ id: crypto.randomUUID(), kind: 'upsell', attempt: null, status: 'done', step: 2, customer_id: o2.customer_id, order_id: o2.id, phone: '5511945670002', audio_id: UPS, run_at: now, attempts: 3, created_at: new Date(Date.now() - 2 * 3600_000).toISOString(), updated_at: new Date(Date.now() - 2 * 3600_000).toISOString() });

    expect(await wa.scheduleUpsell2()).toBe(1);
    expect(await wa.scheduleUpsell2()).toBe(0); // nunca duplica
    const q2 = db.wa_queue.find((q) => q.order_id === o.id && q.attempt === 2)!;
    expect(q2).toMatchObject({ status: 'pending', step: 0 });
    expect(db.wa_queue.some((q) => q.order_id === o2.id && q.attempt === 2)).toBe(false);
    const mine = () => waSent.filter((w) => String(w.body?.number ?? '').includes('45670001'));
    const myAudio = () => waAudioSent.filter((w) => String(w.body?.number ?? '').includes('45670001'));
    const step = async () => {
      q2.run_at = new Date(Date.now() - 1000).toISOString();
      await wa.processWaQueue();
    };
    await step();
    expect(mine().at(-1)!.body.text).toBe('Oi Ursula, tudo bem? Consegui uma condição especial pra você entrar no Kit Convites. Posso te mandar rapidinho?');
    await step();
    expect(myAudio().at(-1)!.body.audio).toContain('ultima.mp3'); // o áudio próprio da última chamada
    await step();
    expect(q2.status).toBe('done');
    const msg = mine().at(-1)!.body.text as string;
    expect(msg).toMatch(/^Ursula, segue o link com a condição que eu te falei 👇\n/);
    expect(msg).toMatch(/O 1º mês sai por R\$\s5,90 \(depois R\$\s9,90\/mês\)\. Vale só até \d\d\/\d\d às \d\d:\d\d\./);
    const tok = msg.match(/\/r\/([0-9A-Za-z]{20,})/)![1];
    const go = new URL((await fetch(`${base}/r/${tok}`, { redirect: 'manual' })).headers.get('location')!, 'https://x');
    expect(go.pathname).toBe('/oferta/ultima');
    expect(Object.fromEntries(go.searchParams)).toMatchObject({ u: '2', utm_campaign: 'upsell2', wa: tok });

    // a página mostra o preço do 1º mês (sem revelar cupom) e a compra sai por R$ 5,90
    const pre = await api('GET', `/api/public/offers/ultima/prefill?wa=${tok}`);
    expect(pre.body.discount).toMatchObject({ first_cents: 590 });
    expect(JSON.stringify(pre.body)).not.toMatch(/ULTIMA-/);
    const buy = await api('POST', '/api/public/offers/ultima/buy', { wa: tok, tracking: { utm_source: 'whatsapp', utm_medium: 'audio', wa: tok } });
    expect(buy.status).toBe(201);
    expect(buy.body.order.total_cents).toBe(590);
    const bo = db.orders.find((x) => x.public_token === buy.body.token)!;
    expect(bo.coupon_id).toBeTruthy();
    expect(db.coupons.find((c) => c.id === bo.coupon_id)).toMatchObject({ type: 'fixed', value: 400, checkout_id: CK });
    // sem o link (ou com link de outra campanha) não há desconto, nem com o código do cupom adivinhado
    expect((await api('GET', '/api/public/offers/ultima/prefill?wa=AAAAAAAAAAAAAAAAAAAAAA')).body.discount).toBeNull();
    // link vencido: preço normal
    db.wa_links.find((l) => l.token === tok)!.expires_at = new Date(Date.now() - 60_000).toISOString();
    expect((await api('GET', `/api/public/offers/ultima/prefill?wa=${tok}`)).body.discount).toBeNull();
    const late = await api('POST', '/api/public/offers/ultima/buy', { wa: tok, customer: { name: 'Ursula Ultima', email: 'ursula.ultima@x.com', phone: '11945670001' }, tracking: {} });
    expect(late.body.order.total_cents).toBe(990);

    // o áudio da última chamada não entra no revezamento do 1º upsell
    const r3 = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.77.3.3' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Xena Primeiro', email: 'xena.primeiro@x.com', phone: '11945670003' }, bump_ids: [], tracking: {} }) }).then((x) => x.json());
    const o3 = db.orders.find((x) => x.public_token === r3.token)!;
    o3.status = 'paid';
    db.wa_queue.push({ id: crypto.randomUUID(), kind: 'upsell', attempt: null, status: 'pending', step: 0, customer_id: o3.customer_id, order_id: o3.id, phone: '5511945670003', audio_id: null, run_at: new Date(Date.now() - 1000).toISOString(), attempts: 0, created_at: now, updated_at: now });
    await wa.processWaQueue();
    expect(db.wa_queue.find((q) => q.order_id === o3.id)!.audio_id).toBe(UPS);
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', cfg);
  }, 30_000);
  it('upsell por produto (ex.: Gerador para quem comprou as Etiquetas): campanha própria no lugar do upsell geral, áudio próprio, R$ 4,90 só pelo link', async () => {
    const wa = await import('./services/waAudio.js');
    const now = new Date().toISOString();
    const P1 = '00000000-0000-4000-8000-000000000001';
    const CK = '0c000000-0000-4000-8000-0000000000c9'; // checkout 8931499 (R$ 9,90)
    const UPS = '0c000000-0000-4000-8000-0000000000a2';
    const GER = '0c000000-0000-4000-8000-0000000000e7';
    const keepAudios = db.wa_audios ?? [];
    db.wa_audios = keepAudios.filter((a) => a.kind !== 'upsell'); // só os dois áudios de upsell deste teste
    db.wa_audios.push({ id: UPS, kind: 'upsell', name: 'Convite', file_url: 'https://fake.supabase.co/a/ups.mp3', active: true, created_at: now });
    db.wa_audios.push({ id: GER, kind: 'upsell', name: 'Gerador', file_url: 'https://fake.supabase.co/a/gerador.mp3', active: true, created_at: now });
    db.upsell_pages = (db.upsell_pages ?? []).filter((p) => p.slug !== 'gerador');
    db.upsell_pages.push({ id: '0e000000-0000-4000-8000-0000000000e8', slug: 'gerador', checkout_id: CK, title: 'Gerador', headline: 'Gerador de Etiquetas', cta_text: 'Quero', bullets: [], button_delay_seconds: 0, active: true, created_at: now, updated_at: now });
    if (!db.upsell_pages.some((p) => p.slug === 'ultima')) db.upsell_pages.push({ id: '0e000000-0000-4000-8000-0000000000f2', slug: 'ultima', checkout_id: CK, title: 'Última', headline: 'Última', cta_text: 'Quero', bullets: [], button_delay_seconds: 0, active: true, created_at: now, updated_at: now });
    const cfg = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    expect(cfg.upsellProduct).toMatchObject({ enabled: false, promoCents: null, validityHours: 48 });
    const put = (pc: any) => as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...cfg, windowStart: 0, windowEnd: 24, upsell: { ...cfg.upsell, enabled: true, page_slug: 'ultima', audio: '', product_ids: [P1] }, upsell2: { ...cfg.upsell2, enabled: false }, backfill: { ...cfg.backfill, enabled: false }, upsellProduct: { ...cfg.upsellProduct, enabled: true, product_ids: [P1], page_slug: 'gerador', promoCents: 490, validityHours: 48, openers: ['Oi {nome}, vi que você pegou as etiquetas 😊 Posso te mostrar uma coisa rapidinho?'], ...pc } });
    expect((await put({ audio: GER })).status).toBe(200);
    const buyer = async (name: string, phone: string, ip: string) => {
      const r = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name, email: `${phone}@x.com`, phone }, bump_ids: [], tracking: {} }) }).then((x) => x.json());
      const o = db.orders.find((x) => x.public_token === r.token)!;
      Object.assign(o, { status: 'paid', paid_at: new Date(Date.now() - 3 * 3600_000).toISOString() });
      return o;
    };
    try {
      // comprou as "Etiquetas": vai SÓ a campanha do Gerador (nada do upsell geral)
      const o = await buyer('Gabi Gerador', '11945680001', '187.77.4.1');
      expect(await wa.scheduleUpsell(o.id)).toBe('agendado');
      const rows = db.wa_queue.filter((q) => q.order_id === o.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: 'upsell', attempt: wa.PRODUCT_ATTEMPT, status: 'pending' });
      const q = rows[0];
      const mine = () => waSent.filter((w) => String(w.body?.number ?? '').includes('45680001'));
      const myAudio = () => waAudioSent.filter((w) => String(w.body?.number ?? '').includes('45680001'));
      const step = async () => {
        q.run_at = new Date(Date.now() - 1000).toISOString();
        await wa.processWaQueue();
      };
      await step();
      expect(mine().at(-1)!.body.text).toBe('Oi Gabi, vi que você pegou as etiquetas 😊 Posso te mostrar uma coisa rapidinho?');
      expect(q.audio_id).toBe(GER);
      q.error = wa.REPLIED; // respondeu: libera o áudio
      await step();
      expect(myAudio().at(-1)!.body.audio).toContain('gerador.mp3');
      await step();
      expect(q.status).toBe('done');
      const msg = mine().at(-1)!.body.text as string;
      expect(msg).toMatch(/Sai por R\$\s4,90 \(normal R\$\s9,90\), só até \d\d\/\d\d às \d\d:\d\d\./);
      const tok = msg.match(/\/r\/([0-9A-Za-z]{20,})/)![1];
      const go = new URL((await fetch(`${base}/r/${tok}`, { redirect: 'manual' })).headers.get('location')!, 'https://x');
      expect(go.pathname).toBe('/oferta/gerador');
      expect(Object.fromEntries(go.searchParams)).toMatchObject({ u: 'p', utm_campaign: 'upsell_produto', wa: tok });
      // a página mostra R$ 4,90 e a compra em 1 toque sai por R$ 4,90 (cupom escondido)
      expect((await api('GET', `/api/public/offers/gerador/prefill?wa=${tok}`)).body.discount).toMatchObject({ first_cents: 490 });
      const buy = await api('POST', '/api/public/offers/gerador/buy', { wa: tok, tracking: { utm_source: 'whatsapp', wa: tok } });
      expect(buy.status).toBe(201);
      expect(buy.body.order.total_cents).toBe(490);
      // sem o link: preço normal
      expect((await api('GET', '/api/public/offers/gerador/prefill')).body.discount).toBeNull();

      // com vídeo: texto → áudio → vídeo (com legenda) → link; se o vídeo falhar, o link vai mesmo assim
      expect((await put({ audio: GER, video_url: 'http://sem-https.com/v.mp4' })).status).toBe(400);
      expect((await put({ audio: GER, video_url: 'https://fake.supabase.co/v/ger.mp4', video_caption: 'Olha, {nome}' })).status).toBe(200);
      for (const fail of [false, true]) {
        waVideoFail = fail;
        const before = { v: waVideoSent.length, a: myAudio().length, t: mine().length };
        Object.assign(q, { status: 'pending', step: 1, error: wa.REPLIED, audio_id: GER });
        await step();
        expect([q.step, myAudio().length - before.a, waVideoSent.length - before.v, mine().length - before.t]).toEqual([2, 1, 0, 0]);
        const inMs = new Date(q.run_at).getTime() - Date.now(); // o vídeo vai 15 s depois do áudio
        expect(inMs > 10_000 && inMs <= 15_000).toBe(true);
        await step();
        expect([q.step, q.status, waVideoSent.length - before.v, mine().length - before.t]).toEqual([3, 'pending', fail ? 0 : 1, 0]);
        if (!fail) expect(waVideoSent.at(-1)!.body).toMatchObject({ mediatype: 'video', mimetype: 'video/mp4', media: 'https://fake.supabase.co/v/ger.mp4', caption: 'Olha, Gabi' });
        await step();
        expect([q.status, mine().length - before.t]).toEqual(['done', 1]);
        expect(mine().at(-1)!.body.text).toMatch(/\/r\//);
      }
      waVideoFail = false;

      // página com botão para um site: o link da mensagem vai direto para o site, sem o código do comprador
      const page = db.upsell_pages.find((x) => x.slug === 'gerador')!;
      const keepDesign = page.design;
      page.design = { ...keepDesign, cta_url: 'https://app.exemplo.com/' };
      Object.assign(q, { status: 'pending', step: 3, error: wa.REPLIED, audio_id: GER });
      await step();
      expect(q.status).toBe('done');
      const t2 = (mine().at(-1)!.body.text as string).match(/\/r\/([0-9A-Za-z]{20,})/)![1];
      const site = new URL((await fetch(`${base}/r/${t2}`, { redirect: 'manual' })).headers.get('location')!);
      expect(site.origin).toBe('https://app.exemplo.com');
      expect(Object.fromEntries(site.searchParams)).toEqual({ utm_source: 'whatsapp', utm_medium: 'audio', utm_campaign: 'upsell_produto', utm_content: GER });
      expect(mine().at(-1)!.body.linkPreview).toBe(false);
      // link com o endereço do próprio site: mesmo código (o clique continua contado) e com o cartão de prévia
      await put({ link_base: 'https://app.exemplo.com/v/' });
      Object.assign(q, { status: 'pending', step: 3, error: wa.REPLIED, audio_id: GER });
      await step();
      const own = mine().at(-1)!.body;
      const t3 = (own.text as string).match(/https:\/\/app\.exemplo\.com\/v\/([0-9A-Za-z]{20,})/)![1];
      expect(own.text).not.toContain('/r/');
      expect(own.linkPreview).toBe(true);
      expect((await fetch(`${base}/r/${t3}`, { redirect: 'manual' })).headers.get('location')).toContain('https://app.exemplo.com/');
      expect(db.wa_links.find((x) => x.token === t3)!.clicks).toBe(1);
      await put({ link_base: '' });
      page.design = keepDesign;

      // campanha sem áudio escolhido: não envia o Gerador; vai o upsell geral, e o áudio do Gerador nunca entra no revezamento
      await put({ audio: '' });
      const o2 = await buyer('Hugo Geral', '11945680002', '187.77.4.2');
      expect(await wa.scheduleUpsell(o2.id)).toBe('agendado');
      const r2 = db.wa_queue.find((x) => x.order_id === o2.id)!;
      expect(r2.attempt ?? null).toBeNull();
      await put({ audio: GER });
      for (let i = 0; i < 6; i++) {
        r2.status = 'pending';
        r2.step = 0;
        r2.audio_id = null;
        r2.run_at = new Date(Date.now() - 1000).toISOString();
        await wa.processWaQueue();
        expect(r2.audio_id).toBe(UPS);
      }
    } finally {
      db.wa_audios = keepAudios;
      await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', cfg);
    }
  }, 30_000);
  it('área de membros: oferta de cliente em destaque (ex.: Gerador) vai primeiro e sai por R$ 4,90; o checkout normal não muda', async () => {
    const { memberBumpOffers, createMemberSession } = await import('./services/members.js');
    const now = new Date().toISOString();
    const P2 = '00000000-0000-4000-8000-000000000002', P3 = '00000000-0000-4000-8000-000000000003';
    const B3 = '0b000000-0000-4000-8000-0000000000b3';
    const CK2 = '0c000000-0000-4000-8000-0000000000e2', CK3 = '0c000000-0000-4000-8000-0000000000e3';
    db.checkouts.push({ id: CK2, product_id: P2, slug: 'capas-hl', name: 'Capas', price_cents: 990, active: true, provider: 'woovi', pix_expires_minutes: 30, theme: {}, fields: {}, tracking: {}, created_at: now });
    db.checkouts.push({ id: CK3, product_id: P3, slug: 'gerador-hl', name: 'Gerador', price_cents: 690, active: true, provider: 'woovi', pix_expires_minutes: 30, theme: {}, fields: {}, tracking: {}, created_at: now });
    db.order_bumps.push({ id: B3, product_id: P3, title: 'Gerador', price_cents: 690, active: true, created_at: now });
    db.checkout_bumps.push({ checkout_id: '00000000-0000-4000-8000-0000000000c1', bump_id: B3, sort: 5 });
    const keepSettings = db.settings.filter((x) => x.key === 'members');
    try {
      // comprou o produto principal sem levar os bumps
      const r = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.66.9.1' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Lia Destaque', email: 'lia.destaque@x.com', phone: '11987659999' }, bump_ids: [], tracking: {} }) }).then((x) => x.json());
      const o = db.orders.find((x) => x.public_token === r.token)!;
      o.status = 'paid';
      const before = await memberBumpOffers(o.customer_id);
      expect(before.map((b) => b.id)).toEqual([P2, P3]); // sem destaque: ordem dos bumps
      expect(before[1].price_cents).toBe(690);
      // painel: Gerador em destaque por R$ 4,90
      const cur = (await as('owner', 'GET', '/api/admin/members/offers')).body;
      const put = await as('owner', 'PUT', '/api/admin/members/offers', { ...cur, highlight: { product_id: P3, price_cents: 490, badge: null } });
      expect(put.status).toBe(200);
      const after = await memberBumpOffers(o.customer_id);
      expect(after[0]).toMatchObject({ id: P3, price_cents: 490, badge: 'Só para clientes' });
      expect(after[0].compare_cents).toBeGreaterThan(490); // mostra o "de" riscado
      expect(after[1]).toMatchObject({ id: P2, price_cents: 990, badge: 'Oferta de cliente' });
      // compra a 1 clique pela área: Pix de R$ 4,90
      const session = createMemberSession(o.customer_id);
      const buy = await fetch(`${base}/api/members/offers/${B3}/buy`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Member ${session}` }, body: '{}' }).then(async (x) => ({ status: x.status, body: await x.json() }));
      expect(buy.status).toBe(201);
      expect(db.orders.find((x) => x.public_token === buy.body.token)!.total_cents).toBe(490);
      // com link: o destaque leva para o site do app (link sem https é recusado)
      expect((await as('owner', 'PUT', '/api/admin/members/offers', { ...cur, highlight: { product_id: P3, price_cents: 490, cta_url: 'javascript:alert(1)' } })).status).toBe(400);
      expect((await as('owner', 'PUT', '/api/admin/members/offers', { ...cur, highlight: { product_id: P3, price_cents: 490, cta_url: 'https://app.exemplo.com/' } })).status).toBe(200);
      // order bump pausado: sai do checkout, mas o card com link continua na área (e não vende por Pix)
      db.order_bumps.find((x) => x.id === B3)!.active = false;
      const me = await fetch(`${base}/api/members/me`, { headers: { Authorization: `Member ${session}` } }).then((x) => x.json());
      expect(me.extras.find((x: any) => x.id === P3)).toMatchObject({ featured: true, cta_url: 'https://app.exemplo.com/' });
      expect((await fetch(`${base}/api/members/offers/${B3}/buy`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Member ${session}` }, body: '{}' })).status).toBe(404);
      // sem link: bump pausado some da área também
      await as('owner', 'PUT', '/api/admin/members/offers', { ...cur, highlight: { product_id: P3, price_cents: 490 } });
      expect((await memberBumpOffers(o.customer_id)).some((b) => b.id === P3)).toBe(false);
      // checkout normal do Gerador continua R$ 6,90
      expect((await api('GET', '/api/public/checkouts/gerador-hl')).body.price_cents).toBe(690);
    } finally {
      db.settings = [...db.settings.filter((x) => x.key !== 'members'), ...keepSettings];
      db.checkout_bumps = db.checkout_bumps.filter((x) => x.bump_id !== B3);
      db.order_bumps = db.order_bumps.filter((x) => x.id !== B3);
      db.checkouts = db.checkouts.filter((x) => x.id !== CK2 && x.id !== CK3);
    }
  });
  it('produto entregue num app (Gerador): link só do comprador, aviso só do produto, app confere o pedido; reembolso também avisa', async () => {
    const { deliveryItems, dispatchTracking } = await import('./services/orders.js');
    const { memberPurchases } = await import('./services/members.js');
    const P1 = '00000000-0000-4000-8000-000000000001', P2 = '00000000-0000-4000-8000-000000000002';
    const prod = db.products.find((p) => p.id === P2)!;
    const keep = prod.delivery_url;
    prod.delivery_url = 'https://app.exemplo.com/acesso.php?p={pedido}';
    const made = await as('owner', 'POST', '/api/admin/webhooks', { name: 'Gerador', preset: 'app', url: `${ext}/app-gerador`, product_ids: [P2], events: ['sale.approved', 'sale.refunded'], active: true });
    expect(made.status).toBe(201);
    const mk = async (email: string, phone: string, bumps: string[]) => {
      const r = await fetch(`${base}/api/public/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '187.66.9.7' }, body: JSON.stringify({ checkout_slug: '8931442', customer: { name: 'Nina App', email, phone }, bump_ids: bumps, tracking: {} }) }).then((x) => x.json());
      return db.orders.find((x) => x.public_token === r.token)!;
    };
    try {
      const o = await mk('nina.app@x.com', '11987650071', ['00000000-0000-4000-8000-0000000000b1']); // com o bump do app
      const other = await mk('sem.app@x.com', '11987650072', []);
      const seen = (await api('GET', `/api/public/app-access/${o.public_token}`)).body;
      expect(seen).toEqual({ order_id: o.id, status: 'pending', paid_at: null, products: [1002], name: 'Nina App', email: 'nina.app@x.com' });
      Object.assign(o, { status: 'paid', paid_at: new Date().toISOString() });
      other.status = 'paid';
      expect((await api('GET', `/api/public/app-access/${o.public_token}`)).body.status).toBe('paid');
      expect((await api('GET', `/api/public/app-access/${other.public_token}`)).status).toBe(404); // não comprou o produto do app
      // aviso: só a venda do produto, só com o código do pedido
      await dispatchTracking(o.id, 'sale.approved');
      await dispatchTracking(other.id, 'sale.approved');
      await dispatchTracking(o.id, 'sale.refunded');
      await dispatchTracking(o.id, 'sale.chargeback');
      expect(appCalls).toEqual(['sale.approved', 'sale.refunded', 'sale.chargeback'].map((event) => ({ event, order_token: o.public_token })));
      // link do comprador na entrega e na área de membros
      const link = `https://app.exemplo.com/acesso.php?p=${o.public_token}`;
      expect((await deliveryItems(o.id)).map((d) => d.url)).toEqual(expect.arrayContaining([link, 'https://drive.google.com/main']));
      expect((await memberPurchases(new Set([P1, P2]), o.customer_id)).find((p) => p.id === P2)!.url).toBe(link);
    } finally {
      prod.delivery_url = keep;
      await as('owner', 'DELETE', `/api/admin/webhooks/${made.body.id}`);
    }
  });
  it('áudio certo em cada etapa: o escolhido é sempre usado; pausado não é trocado por outro', async () => {
    const wa = await import('./services/waAudio.js');
    const now = new Date().toISOString();
    const APRES = '0c000000-0000-4000-8000-0000000000d1', ULT = '0c000000-0000-4000-8000-0000000000d2';
    const R1 = '0c000000-0000-4000-8000-0000000000d3', RL = '0c000000-0000-4000-8000-0000000000d4';
    const keep = db.wa_audios;
    db.wa_audios = [
      { id: APRES, kind: 'upsell', name: 'Apresentação', file_url: 'https://x/apres.mp3', active: true, created_at: now },
      { id: ULT, kind: 'upsell', name: 'Última chamada', file_url: 'https://x/ult.mp3', active: true, created_at: now },
      { id: R1, kind: 'recovery', name: 'Rec 1', file_url: 'https://x/r1.mp3', active: true, created_at: now },
      { id: RL, kind: 'recovery', name: 'Rec último', file_url: 'https://x/rl.mp3', active: true, created_at: now },
    ];
    const cfg = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    const set = (patch: any) => as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...cfg, windowStart: 0, windowEnd: 24, ...patch });
    await set({ upsell: { ...cfg.upsell, enabled: true, page_slug: 'ultima', audio: APRES, product_ids: ['00000000-0000-4000-8000-000000000001'] }, upsell2: { ...cfg.upsell2, enabled: true, audio: ULT }, recovery: { ...cfg.recovery, enabled: true, attempts: [1, 3], audioFirst: R1, audioLast: RL, product_ids: ['00000000-0000-4000-8000-000000000001'] } });
    const mkOrder = (paid = false) => {
      const id = crypto.randomUUID();
      db.orders.push({ id, status: paid ? 'paid' : 'pending', created_at: now, public_token: crypto.randomBytes(24).toString('hex') });
      return { id, customer_id: null, customer: { phone: '11966660000' }, items: [{ kind: 'main', product_id: '00000000-0000-4000-8000-000000000001' }] };
    };
    // recuperação: 1º lembrete = Rec 1, último = Rec último, sempre
    for (let i = 0; i < 10; i++) {
      const o = mkOrder();
      await wa.queueRecoveryAudio(o, 1);
      await wa.queueRecoveryAudio(o, 3);
      expect(db.wa_queue.find((q) => q.order_id === o.id && q.attempt === 1)!.audio_id).toBe(R1);
      expect(db.wa_queue.find((q) => q.order_id === o.id && q.attempt === 3)!.audio_id).toBe(RL);
    }
    // o do último lembrete pausado: o último lembrete vai em TEXTO (não usa o Rec 1 no lugar)
    db.wa_audios.find((a) => a.id === RL)!.active = false;
    const o2 = mkOrder();
    expect(await wa.queueRecoveryAudio(o2, 3)).toBe(false);
    expect(await wa.queueRecoveryAudio(o2, 1)).toBe(true);
    // upsell: a apresentação usa sempre o seu áudio; com ele pausado, NÃO manda o da última chamada
    const runUpsell = async (attempt: number | null) => {
      const o = mkOrder(true);
      const row = { id: crypto.randomUUID(), kind: 'upsell', attempt, status: 'pending', step: 0, customer_id: null, order_id: o.id, phone: '5511966660000', audio_id: null, run_at: new Date(Date.now() - 1000).toISOString(), attempts: 0, created_at: now, updated_at: now };
      db.wa_queue.push(row);
      await wa.processWaQueue();
      return row;
    };
    for (let i = 0; i < 5; i++) expect((await runUpsell(null)).audio_id).toBe(APRES);
    for (let i = 0; i < 5; i++) expect((await runUpsell(2)).audio_id).toBe(ULT);
    db.wa_audios.find((a) => a.id === APRES)!.active = false;
    const skipped = await runUpsell(null);
    expect(skipped).toMatchObject({ status: 'skipped', audio_id: null });
    expect(skipped.error).toMatch(/áudio do upsell pausado/);
    // revezar (sem escolha) nunca usa o áudio escolhido para a outra etapa
    db.wa_audios.find((a) => a.id === APRES)!.active = true;
    await set({ upsell: { ...cfg.upsell, enabled: true, page_slug: 'ultima', audio: '', product_ids: ['00000000-0000-4000-8000-000000000001'] }, upsell2: { ...cfg.upsell2, enabled: true, audio: ULT } });
    for (let i = 0; i < 8; i++) expect((await runUpsell(null)).audio_id).toBe(APRES);
    db.wa_audios = keep;
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', cfg);
  }, 30_000);
  it('contatos importados (CSV): importa sem repetir, envia 3 a cada 30 min espaçados, 1ª mensagem própria, pula quem já assina e pausa sozinho', async () => {
    const wa = await import('./services/waAudio.js');
    const now = new Date().toISOString();
    db.wa_contacts = [];
    const row = (n: number, extra: any = {}) => ({ phone: `55119812300${String(n).padStart(2, '0')}`, name: `Contato ${n} Silva`, first_name: `Contato${n}`, email: `contato${n}@x.com`, last_product: 'Kit 2.500 Atividades', products: 'Kit 2.500 Atividades', last_purchase: `2026-10-${String(10 + n).padStart(2, '0')}`, orders_count: 1, total_spent_cents: 2990, ...extra });
    // só o dono da plataforma importa
    expect((await as('b', 'POST', '/api/admin/whatsapp/contacts/import', { list_name: 'x', rows: [row(1)] })).status).toBe(403);
    const imp = await as('owner', 'POST', '/api/admin/whatsapp/contacts/import', {
      list_name: 'Checkout antigo',
      rows: [row(1), row(2), row(3), row(4), row(2), { ...row(9), phone: '123' }, row(5, { email: 'bruno.clube@x.com', phone: '5511981230099' })],
    });
    expect(imp.status).toBe(200);
    expect(imp.body).toMatchObject({ inserted: 5, existing: 0, invalid: 1, duplicated: 1 });
    expect((await as('owner', 'POST', '/api/admin/whatsapp/contacts/import', { list_name: 'Checkout antigo', rows: [row(1), row(6)] })).body).toMatchObject({ inserted: 1, existing: 1 });
    const sum0 = (await as('owner', 'GET', '/api/admin/whatsapp/contacts')).body;
    expect(sum0).toMatchObject({ total: 6, pending: 6, lists: [{ name: 'Checkout antigo', total: 6 }] });

    const cfg = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    const UPS = '0c000000-0000-4000-8000-0000000000a2';
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', {
      ...cfg, windowStart: 0, windowEnd: 24,
      upsell: { ...cfg.upsell, enabled: true, page_slug: 'ultima', audio: UPS },
      upsell2: { ...cfg.upsell2, enabled: false },
      backfill: { ...cfg.backfill, enabled: false, intervalMinutes: 30, perInterval: 3 },
      contacts: { enabled: true, opener: 'Oi {nome}', openers: ['Oi {nome}, tudo bem? Não sei se você lembra, mas você já comprou o {produto_comprado} com a gente pela internet 😊 Hoje eu tenho uma condição especial pra você. Posso te mandar rapidinho?'] },
    });
    db.settings = db.settings.filter((x) => x.key !== 'wa_audio_backfill');
    const t0 = Date.now();
    const first = await wa.runUpsellBackfill(t0);
    const c6 = db.wa_contacts.find((c) => c.phone === '5511981230006')!; // compra mais recente (16/10)
    expect(first).toBe(c6.id);
    expect(c6.status).toBe('queued');
    expect(await wa.runUpsellBackfill(t0 + 5 * 60_000)).toBeNull(); // 3 a cada 30 min = 1 a cada 10 min
    expect(await wa.runUpsellBackfill(t0 + 10 * 60_000)).toBeTruthy();
    expect(await wa.runUpsellBackfill(t0 + 20 * 60_000)).toBeTruthy();
    // quem já comprou o produto oferecido aqui (mesmo e-mail) é pulado com o motivo
    for (let i = 3; i < 8; i++) await wa.runUpsellBackfill(t0 + i * 10 * 60_000);
    const bruno = db.wa_contacts.find((c) => c.email === 'bruno.clube@x.com')!;
    expect(bruno).toMatchObject({ status: 'skipped', skip_reason: 'já comprou o produto' });
    expect(db.wa_queue.filter((q) => q.contact_id).length).toBe(5);

    // a sequência do contato: 1ª mensagem própria → áudio → link (a página já sabe quem é)
    const q = db.wa_queue.find((x) => x.contact_id === c6.id)!;
    const sent = () => waSent.filter((w) => String(w.body?.number ?? '').includes('81230006'));
    for (let i = 0; i < 3; i++) {
      q.run_at = new Date(Date.now() - 1000).toISOString();
      await wa.processWaQueue();
    }
    expect(sent()[0].body.text).toBe('Oi Contato6, tudo bem? Não sei se você lembra, mas você já comprou o Kit 2.500 Atividades com a gente pela internet 😊 Hoje eu tenho uma condição especial pra você. Posso te mandar rapidinho?');
    expect(waAudioSent.some((w) => String(w.body?.number ?? '').includes('81230006'))).toBe(true);
    expect(q.status).toBe('done');
    expect(c6.status).toBe('sent');
    const tok = sent().at(-1)!.body.text.match(/\/r\/([0-9A-Za-z]{20,})/)![1];
    expect(db.wa_links.find((l) => l.token === tok)!.contact_id).toBe(c6.id);
    expect((await api('GET', `/api/public/offers/ultima/prefill?wa=${tok}`)).body.customer).toMatchObject({ name: 'Contato 6 Silva', email: 'contato6@x.com' });
    const buy = await api('POST', '/api/public/offers/ultima/buy', { wa: tok, tracking: { utm_source: 'whatsapp', utm_medium: 'audio', wa: tok } });
    expect(buy.status).toBe(201);
    expect(db.orders.find((x) => x.public_token === buy.body.token)!.tracking.content_category).toBe('whatsapp_audio_importados');

    // proteção: 5 falhas seguidas pausam o envio para importados sozinho
    for (let i = 0; i < 5; i++) db.wa_queue.push({ id: crypto.randomUUID(), kind: 'upsell', attempt: null, contact_id: crypto.randomUUID(), status: 'failed', step: 0, phone: `55119800000${i}`, run_at: now, attempts: 1, created_at: now, updated_at: new Date(Date.now() + i).toISOString() });
    expect(await wa.runUpsellBackfill(t0 + 200 * 60_000)).toBeNull();
    const after = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    expect(after.contacts.enabled).toBe(false);
    const sum = (await as('owner', 'GET', '/api/admin/whatsapp/contacts')).body;
    expect(sum.paused.paused_reason).toMatch(/últimos 5 envios/);
    expect(sum.skip_reasons).toEqual(expect.arrayContaining([{ reason: 'já comprou o produto', count: 1 }]));
    // religar tira o aviso
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...after, contacts: { ...after.contacts, enabled: true } });
    expect((await as('owner', 'GET', '/api/admin/whatsapp/contacts')).body.paused).toBeNull();
    // apagar a lista: só quem ainda não recebeu
    expect((await as('owner', 'DELETE', `/api/admin/whatsapp/contacts/lists/${encodeURIComponent('Checkout antigo')}`)).status).toBe(200);
    expect(db.wa_contacts.some((c) => c.id === c6.id)).toBe(true);
    expect(db.wa_contacts.every((c) => ['sent', 'queued'].includes(c.status))).toBe(true);
    db.wa_queue = db.wa_queue.filter((x) => !(x.status === 'failed' && x.contact_id && !db.wa_contacts.some((c) => c.id === x.contact_id)));
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', cfg);
  }, 30_000);
  it('proteção dos números: pergunta primeiro (áudio e link só se responder), limite por número/dia, última chamada só p/ quem respondeu e pausa automática', async () => {
    // números que caíram em testes anteriores entraram em aquecimento sozinhos: começa sem nenhum aquecendo
    db.settings = db.settings.filter((x) => x.key !== 'wa_warmup');
    (await import('./services/whatsapp.js')).resetWarmupCache();
    const wa = await import('./services/waAudio.js');
    const now = new Date().toISOString();
    const UPS = '0c000000-0000-4000-8000-0000000000a2';
    const cfg = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', {
      ...cfg, windowStart: 0, windowEnd: 24,
      upsell: { ...cfg.upsell, enabled: true, page_slug: 'ultima', audio: UPS },
      upsell2: { ...cfg.upsell2, enabled: true },
      safety: { replyGate: true, recoveryGateFirst: true, waitHours: 24, dailyCapPerNumber: 500, coldGapMinutes: 0 },
    });
    db.integration_logs = (db.integration_logs ?? []).filter((l) => !['upsell_texto', 'upsell2_texto', 'upsell_produto_texto'].includes(l.event)); // começa o dia do zero
    const mkRow = (n: number) => {
      const id = crypto.randomUUID();
      const oid = crypto.randomUUID();
      db.orders.push({ id: oid, status: 'paid', created_at: now, paid_at: now, public_token: crypto.randomBytes(24).toString('hex') });
      const row = { id, kind: 'upsell', attempt: null, status: 'pending', step: 0, customer_id: null, order_id: oid, phone: `55119870000${n}`, audio_id: null, run_at: new Date(Date.now() - 1000).toISOString(), attempts: 0, error: null, created_at: now, updated_at: now };
      db.wa_queue.push(row);
      return row;
    };
    const texts = (n: number) => waSent.filter((w) => String(w.body?.number ?? '').includes(`9870000${n}`));
    const audios = (n: number) => waAudioSent.filter((w) => String(w.body?.number ?? '').includes(`9870000${n}`));
    const a = mkRow(1);
    const b = mkRow(2);
    await wa.processWaQueue();
    // só a 1ª mensagem; áudio e link esperam a resposta (até 24 h)
    expect(texts(1)).toHaveLength(1);
    expect(audios(1)).toHaveLength(0);
    expect(a).toMatchObject({ status: 'pending', step: 1, error: 'aguardando resposta' });
    expect(new Date(a.run_at).getTime() - Date.now()).toBeGreaterThan(23 * 3600_000);
    // a pessoa respondeu "oi": uns 5 min depois vão o áudio e o link
    await wa.handleEvolutionEvent({ event: 'messages.upsert', data: { key: { remoteJid: '551198700001@s.whatsapp.net', fromMe: false }, message: { conversation: 'oi, pode falar' } } });
    expect(a).toMatchObject({ error: 'respondeu' });
    const wait = new Date(a.run_at).getTime() - Date.now();
    expect(wait).toBeGreaterThan(4.5 * 60_000);
    expect(wait).toBeLessThanOrEqual(5 * 60_000);
    for (let i = 0; i < 2; i++) {
      a.run_at = new Date(Date.now() - 1000).toISOString();
      await wa.processWaQueue();
    }
    expect(audios(1)).toHaveLength(1);
    expect(a).toMatchObject({ status: 'done', error: 'respondeu' });
    // quem não respondeu em 24 h: para, sem áudio e sem link
    b.run_at = new Date(Date.now() - 1000).toISOString();
    await wa.processWaQueue();
    expect(b).toMatchObject({ status: 'skipped', error: 'não respondeu em 24 h' });
    expect(audios(2)).toHaveLength(0);
    expect(texts(2)).toHaveLength(1);
    // a última chamada só vai para quem respondeu (ou clicou)
    for (const r of [a, b]) r.updated_at = new Date(Date.now() - 7 * 3600_000).toISOString();
    b.status = 'done'; // mesmo um "done" antigo sem resposta nem clique fica de fora
    b.error = null;
    expect(await wa.scheduleUpsell2()).toBe(1);
    expect(db.wa_queue.some((q) => q.order_id === a.order_id && q.attempt === 2)).toBe(true);
    expect(db.wa_queue.some((q) => q.order_id === b.order_id && q.attempt === 2)).toBe(false);
    db.wa_queue = db.wa_queue.filter((q) => !(q.attempt === 2 && q.order_id === a.order_id));

    // limite por número/dia: com 1 conversa por número (2 números), a 3ª fica para amanhã
    const c2 = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body.config;
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...c2, safety: { ...c2.safety, dailyCapPerNumber: 1 } });
    db.integration_logs = db.integration_logs.filter((l) => !['upsell_texto', 'upsell2_texto', 'upsell_produto_texto'].includes(l.event));
    // a campanha por produto (Gerador) também gasta o limite do dia
    const spent = { id: 'cap-prod', integration: 'whatsapp', event: 'upsell_produto_texto', ok: true, message: 'enviado (num-teste) · v:abc123', created_at: new Date().toISOString() };
    db.integration_logs.push(spent);
    expect((await wa.coldUsageToday()).get('num-teste')).toBe(1);
    db.integration_logs = db.integration_logs.filter((l) => l !== spent);
    const r3 = mkRow(3), r4 = mkRow(4), r5 = mkRow(5);
    await wa.processWaQueue();
    const sentTo = [r3, r4, r5].filter((r) => r.step === 1);
    expect(sentTo).toHaveLength(2);
    expect(new Set(waSent.filter((w) => /98700003|98700004|98700005/.test(String(w.body?.number))).map((w) => w.instance)).size).toBe(2); // um em cada número
    const held = [r3, r4, r5].find((r) => r.step === 0)!;
    expect(held.status).toBe('pending');
    expect(new Date(held.run_at).getTime()).toBeGreaterThan(Date.now() + 60_000); // amanhã, na abertura do horário
    const panel = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body;
    expect(panel.cold_today.reduce((n: number, x: any) => n + x.used, 0)).toBe(2);

    // pausa automática também para os compradores antigos: muitos SAIR → desliga compradores antigos e importados
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', { ...c2, safety: { ...c2.safety, dailyCapPerNumber: 500 }, backfill: { ...c2.backfill, enabled: true }, contacts: { ...c2.contacts, enabled: true } });
    for (let i = 0; i < 20; i++) db.wa_queue.push({ id: crypto.randomUUID(), kind: 'upsell', attempt: null, status: 'done', step: 2, phone: `55119860000${String(i).padStart(2, '0')}`, run_at: now, attempts: 3, created_at: now, updated_at: now });
    db.wa_optouts.push({ phone: '551198600000', word: 'SAIR', created_at: now }, { phone: '551198600001', word: 'SAIR', created_at: now });
    for (let i = 0; i < 20; i++) db.wa_optouts.push({ phone: `55119860000${String(i).padStart(2, '0')}`, word: 'SAIR', created_at: now });
    expect(await wa.runUpsellBackfill()).toBeNull();
    const after = (await as('owner', 'GET', '/api/admin/whatsapp/audio')).body;
    expect(after.config.backfill.enabled).toBe(false);
    expect(after.config.contacts.enabled).toBe(false);
    expect(after.paused.paused_reason).toMatch(/pediram para sair/);
    await as('owner', 'PUT', '/api/admin/whatsapp/audio/config', cfg);
  }, 30_000);

  it('aquecimento: número aquecendo não manda 1ª mensagem para desconhecido, mas entrega o acesso; 2 s entre envios do mesmo número', async () => {
    const wsvc = await import('./services/whatsapp.js');
    db.settings = db.settings.filter((x) => x.key !== 'wa_warmup');
    wsvc.resetWarmupCache();
    const cfg = await wsvc.getWhatsAppConfig();
    const names = cfg.instances.filter((i) => i.active).map((i) => i.name);
    expect(names.length).toBeGreaterThanOrEqual(2);
    try {
      // painel: aquecer um número, ver a lista e encerrar
      expect((await as('b', 'POST', '/api/admin/whatsapp/warmup', { instance: names[0], action: 'start' })).status).toBe(403);
      const w1 = await as('owner', 'POST', '/api/admin/whatsapp/warmup', { instance: names[0], action: 'start' });
      expect(w1.body.instances[names[0]]).toMatchObject({ reason: 'manual' });
      // envio automático comum: só pelos números liberados
      for (const n of names.slice(1)) await wsvc.startWarmup(n, 'manual');
      const blocked = await wsvc.sendWhatsAppText('11987001111', 'Oi, tudo bem?', cfg);
      expect(blocked).toMatchObject({ ok: false, error: 'Todos os números estão em aquecimento' });
      // entrega do acesso (warm) e continuação de conversa (instance) passam
      expect((await wsvc.sendWhatsAppText('11987001111', 'Seu acesso chegou', cfg, { warm: true })).ok).toBe(true);
      expect((await wsvc.sendWhatsAppText('11987001111', 'Segue o link', cfg, { instance: names[0] })).ok).toBe(true);
      // libera um: a 1ª mensagem sai só por ele
      await as('owner', 'POST', '/api/admin/whatsapp/warmup', { instance: names[1], action: 'stop' });
      const ok = await wsvc.sendWhatsAppText('11987002222', 'Oi, tudo bem?', cfg);
      expect(ok).toMatchObject({ ok: true, instance: names[1] });
      // dias de aquecimento: 0 desliga (novos não entram)
      expect((await as('owner', 'PUT', '/api/admin/whatsapp/warmup/days', { days: 0 })).body.days).toBe(0);
      expect(await wsvc.startWarmup(names[1], 'reconectado')).toBeNull();
      await as('owner', 'PUT', '/api/admin/whatsapp/warmup/days', { days: 3 });

      // caiu de novo em pouco tempo: aquecimento maior; e sem upsell por X dias mesmo depois de aquecer
      db.settings = db.settings.filter((x) => x.key !== 'wa_warmup');
      wsvc.resetWarmupCache();
      const a1 = await wsvc.startWarmup(names[0], 'caiu');
      expect(new Date(a1!.until).getTime() - Date.now()).toBeGreaterThan(2.9 * 86_400_000);
      expect(new Date(a1!.until).getTime() - Date.now()).toBeLessThan(3.1 * 86_400_000);
      await wsvc.startWarmup(names[0], 'reconectado'); // mesma queda (menos de 12 h): não conta duas vezes
      const wh = await wsvc.getWarmup();
      expect(wh.history[names[0]]).toHaveLength(1);
      wh.history[names[0]] = [new Date(Date.now() - 2 * 86_400_000).toISOString()]; // a queda anterior foi há 2 dias
      const a2 = await wsvc.startWarmup(names[0], 'caiu');
      expect(new Date(a2!.until).getTime() - Date.now()).toBeGreaterThan(5.9 * 86_400_000); // 3 → 6 dias
      // aquecimento encerrado à mão: lembretes liberados, upsell continua bloqueado (caiu há pouco)
      await wsvc.stopWarmup(names[0]);
      const blockedUp = await wsvc.upsellBlockedInstances();
      expect(blockedUp.has(names[0])).toBe(true);
      expect((await wsvc.warmingInstances()).has(names[0])).toBe(false);
      for (const n of names.slice(1)) await wsvc.stopWarmup(n);
      db.integration_logs = (db.integration_logs ?? []).filter((l) => !/_texto$/.test(String(l.event))); // começa sem envios recentes
      const wa = await import('./services/waAudio.js');
      wa._resetColdSentForTest();
      const acfg = await wa.getWaAudioConfig();
      const capCfg = { ...acfg, safety: { ...acfg.safety, coldGapMinutes: 10, dailyCapPerNumber: 500 } };
      const viaUpsell = await wa._sendOpenerForTest('11987005555', ['Oi {nome}!'], { nome: 'Ana' }, cfg, capCfg as any);
      expect(viaUpsell, JSON.stringify(viaUpsell)).toMatchObject({ ok: true });
      expect(viaUpsell.instance).not.toBe(names[0]); // upsell nunca pelo número instável
      // intervalo: o mesmo número não manda outra 1ª mensagem fria antes de 10 min
      const others = names.filter((n) => n !== names[0]);
      const sent: string[] = [viaUpsell.instance!];
      for (let i = 0; i < others.length - 1; i++) {
        const r = await wa._sendOpenerForTest(`1198700${6000 + i}`, ['Oi {nome}!'], { nome: 'Ana' }, cfg, capCfg as any);
        expect(r.ok).toBe(true);
        sent.push(r.instance!);
      }
      expect(new Set(sent).size).toBe(sent.length); // cada um por um número diferente
      const held = await wa._sendOpenerForTest('11987007777', ['Oi {nome}!'], { nome: 'Ana' }, cfg, capCfg as any);
      expect(held).toMatchObject({ ok: false, capped: true, error: 'intervalo entre mensagens' });
      expect(held.retryAt! - Date.now()).toBeGreaterThan(9 * 60_000);
      // lembrete (sem limite): não espera, vai pelo número parado há mais tempo
      expect((await wa._sendOpenerForTest('11987008888', ['Oi {nome}!'], { nome: 'Ana' }, cfg)).ok).toBe(true);

      // 2 s entre envios do mesmo número (aqui 300 ms para o teste ser rápido)
      wsvc.sendPacing.gapMs = 300;
      const t0 = Date.now();
      await wsvc.sendWhatsAppText('11987003333', 'um', cfg, { instance: names[1] });
      await wsvc.sendWhatsAppText('11987004444', 'dois', cfg, { instance: names[1] });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
    } finally {
      wsvc.sendPacing.gapMs = 0;
      db.settings = db.settings.filter((x) => x.key !== 'wa_warmup');
      wsvc.resetWarmupCache();
    }
  });
});

describe('gateway fora do ar', () => {
  it('Pix sai pelo outro gateway quando o escolhido responde 5xx; erro de dados não troca', async () => {
    const { woovi, efi } = await import('./providers/index.js');
    const { HttpError } = await import('./lib/core.js');
    const down = vi.spyOn(woovi, 'createCharge').mockRejectedValue(new HttpError(502, 'Woovi respondeu 520: erro desconhecido'));
    const cfg = vi.spyOn(efi, 'isConfigured').mockReturnValue(true);
    const backup = vi.spyOn(efi, 'createCharge').mockResolvedValue({ chargeId: 'EFI-BACKUP', pixCode: '00020101PIX-BACKUP', qrImage: null, expiresAt: new Date(Date.now() + 3600_000), splitInfo: null } as any);
    try {
      const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Gateway Caiu', email: 'gateway.caiu@x.com', phone: '(11) 97777-6666' } });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.order.pix_code).toBe('00020101PIX-BACKUP');
      const o = db.orders.find((x) => x.public_token === r.body.token)!;
      expect(o).toMatchObject({ provider: 'efi', provider_charge_id: 'EFI-BACKUP', status: 'pending' });
      expect(db.integration_logs.some((l) => l.order_id === o.id && l.event === 'gateway_fallback')).toBe(true);
      // recusa de dados (4xx) não é queda: não troca de gateway
      down.mockRejectedValue(new HttpError(400, 'Woovi respondeu 400: dados inválidos'));
      backup.mockClear();
      const r2 = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Outra Pessoa', email: 'outra.pessoa@x.com', phone: '(11) 96666-5555' } });
      expect(r2.status).not.toBe(201);
      expect(backup).not.toHaveBeenCalled();
    } finally {
      down.mockRestore();
      cfg.mockRestore();
      backup.mockRestore();
    }
  });

  it('Pix que falhou: o botão de recuperação gera um Pix novo com os mesmos itens; a página do pedido também gera', async () => {
    const { woovi } = await import('./providers/index.js');
    const { HttpError } = await import('./lib/core.js');
    const down = vi.spyOn(woovi, 'createCharge').mockRejectedValue(new HttpError(502, 'Woovi respondeu 520: erro desconhecido'));
    const r = await api('POST', '/api/public/orders', { checkout_slug: '8931442', customer: { name: 'Pix Falhou', email: 'pix.falhou@x.com', phone: '(11) 95555-4444' } });
    down.mockRestore();
    expect(r.status).not.toBe(201);
    const failed = db.orders.filter((x) => x.status === 'failed').at(-1)!;
    expect(db.order_items.filter((i) => i.order_id === failed.id).length).toBeGreaterThan(0);
    const asOwner = async (path: string) => {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-owner', 'X-Forwarded-For': '187.10.20.77' } });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    const rec = await asOwner(`/api/admin/orders/${failed.id}/recovery-email`);
    expect(rec.status, JSON.stringify(rec.body)).toBe(200);
    expect(rec.body.message).toMatch(/Pix novo gerado/);
    const fresh = db.orders.find((x) => x.tracking?.renewed_from === failed.id)!;
    expect(fresh).toMatchObject({ status: 'pending', total_cents: failed.total_cents });
    expect(fresh.pix_code).toBeTruthy();
    expect(db.orders.find((x) => x.id === failed.id)!.status).toBe('canceled');
    // link antigo do pedido que falhou leva ao Pix novo (sem gerar outro)
    const again = await api('POST', `/api/public/orders/${failed.public_token}/renew`);
    expect(again.status).toBe(200);
    expect(again.body.token).toBe(fresh.public_token);
  });
});
