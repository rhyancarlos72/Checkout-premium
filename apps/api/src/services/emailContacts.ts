import dns from 'node:dns/promises';
import { z } from 'zod';
import { HttpError, supabase } from '../lib/core.js';

/**
 * Lista de e-mail (Páginas upsell): contatos para o e-mail de retorno, separados dos contatos do WhatsApp.
 * O painel lê o CSV NO NAVEGADOR e manda em lotes; aqui só valida e grava quem ainda não existe (um contato por e-mail).
 */
export const SQL_EMAIL_CONTACTS = 'Rode no Supabase o SQL da lista de e-mail (supabase/migrations/20261129000000_email_contacts.sql).';
const missing = (e: { message?: string } | null) => !!e && /email_contacts|does not exist|schema cache/i.test(e.message ?? '');

const cut = (n: number) => z.string().trim().max(5000).transform((v) => v.slice(0, n) || null).nullable().optional();
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const emailRowSchema = z.object({
  email: z.string().trim().toLowerCase().max(200),
  name: cut(160),
  first_name: cut(60),
  phone: cut(20),
  last_product: cut(200),
  products: cut(2000),
  last_purchase: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});
export const emailImportSchema = z.object({
  list_name: z.string().trim().min(1, 'Dê um nome à lista').max(80),
  rows: z.array(emailRowSchema).min(1).max(500),
});

// ------------------------------------------------------------------ e-mails digitados errado / domínios que não existem
/** Provedores comuns: tudo que vier depois do ".com" digitado errado é corrigido (gmail.comn, gmail.com.br, gmail.con…). */
const PROVIDERS: [RegExp, string][] = [
  [/^(g\.?mail|gmal|gamil|gmial|gmil|gnail|gmaill|gmai|gmali|gemail|gmsil)\.[a-z0-9.]*$/, 'gmail.com'],
  [/^(hotmail|hormail|hotmal|hotmial|hotmil|hotmai|hotamil|hotmaill|homail)\.(c[a-z0-9]*|vom|xom)$/, 'hotmail.com'],
  [/^(hotmail|hormail|hotmal|hotmial|hotmil|hotmai)\.com\.br[a-z]*$/, 'hotmail.com.br'],
  [/^(outlook|outlok|outloo|outloock|outllok)\.(c[a-z0-9]*|vom)$/, 'outlook.com'],
  [/^(outlook|outlok|outloo|outloock)\.com\.br[a-z]*$/, 'outlook.com.br'],
  [/^(yahoo|yaho|yahooo)\.com\.br[a-z0-9]*$/, 'yahoo.com.br'],
  [/^(yahoo|yaho|yahooo)\.(c[a-z0-9]*|vom)$/, 'yahoo.com'],
  [/^(icloud|iclod|icoud)\.(c[a-z0-9]*|vom)$/, 'icloud.com'],
];
/** Corrige o domínio de e-mails dos grandes provedores digitados errado. Outros domínios ficam como estão. */
export function fixEmailDomain(email: string) {
  const e = email.trim().toLowerCase().replace(/\s+/g, '');
  const at = e.lastIndexOf('@');
  if (at < 1) return e;
  const dom = e.slice(at + 1).replace(/\.+$/, '');
  for (const [re, to] of PROVIDERS) if (re.test(dom)) return `${e.slice(0, at)}@${to}`;
  return `${e.slice(0, at)}@${dom}`;
}
/** O domínio recebe e-mail? (registro MX; sem MX, um endereço A também serve). Resultado guardado por 1 dia. */
const mxCache = new Map<string, { ok: boolean; at: number }>();
export async function domainAcceptsMail(email: string) {
  if (process.env.NODE_ENV === 'test') return true; // testes rodam sem rede
  const dom = email.slice(email.lastIndexOf('@') + 1);
  const hit = mxCache.get(dom);
  if (hit && Date.now() - hit.at < 86_400_000) return hit.ok;
  let ok = true;
  try {
    ok = (await dns.resolveMx(dom)).some((m) => m.exchange && m.exchange !== '.');
  } catch (e: any) {
    if (e?.code === 'ENOTFOUND' || e?.code === 'ENODATA') {
      ok = await dns.resolve4(dom).then((a) => a.length > 0, () => false);
    } else ok = true; // falha de DNS passageira: não descarta o contato
  }
  mxCache.set(dom, { ok, at: Date.now() });
  return ok;
}

/** Grava um lote. Devolve quantos entraram, quantos já existiam e quantos têm e-mail inválido. */
export async function importEmailContacts(input: z.infer<typeof emailImportSchema>) {
  let invalid = 0;
  const byEmail = new Map<string, any>();
  for (const raw of input.rows) {
    const r = { ...raw, email: fixEmailDomain(raw.email) }; // gmail.comn → gmail.com
    if (!EMAIL.test(r.email)) {
      invalid++;
      continue;
    }
    if (!byEmail.has(r.email)) byEmail.set(r.email, { ...r, list_name: input.list_name });
  }
  const emails = [...byEmail.keys()];
  if (!emails.length) return { inserted: 0, existing: 0, invalid };
  const { data: have, error: e1 } = await supabase.from('email_contacts').select('email').in('email', emails);
  if (e1) throw new HttpError(missing(e1) ? 409 : 500, missing(e1) ? SQL_EMAIL_CONTACTS : e1.message);
  const exists = new Set(((have ?? []) as any[]).map((x) => x.email));
  const fresh = emails.filter((e) => !exists.has(e)).map((e) => byEmail.get(e));
  if (fresh.length) {
    const { error } = await supabase.from('email_contacts').insert(fresh);
    if (error) throw new HttpError(500, error.message);
  }
  return { inserted: fresh.length, existing: exists.size, invalid };
}

/** Listas com o total de contatos e quantos já receberam o e-mail. */
export async function emailContactsSummary() {
  const lists = new Map<string, { name: string; total: number; sent: number }>();
  const ids: Record<string, string> = {};
  for (let page = 0; page < 200; page++) {
    const { data, error } = await supabase.from('email_contacts').select('id, list_name').order('created_at', { ascending: true }).range(page * 1000, page * 1000 + 999);
    if (error) {
      if (missing(error)) return { ready: false, total: 0, sent: 0, lists: [] };
      throw new HttpError(500, error.message);
    }
    for (const r of (data ?? []) as any[]) {
      ids[`c:${r.id}`] = r.list_name;
      const l = lists.get(r.list_name) ?? { name: r.list_name, total: 0, sent: 0 };
      l.total++;
      lists.set(r.list_name, l);
    }
    if (!data || data.length < 1000) break;
  }
  // quem já recebeu: eventos imported_email (session_id "c:<id>")
  for (let page = 0; page < 200; page++) {
    const { data } = await supabase.from('events').select('session_id').eq('type', 'imported_email').order('created_at', { ascending: true }).range(page * 1000, page * 1000 + 999);
    for (const r of (data ?? []) as any[]) {
      const l = lists.get(ids[r.session_id]);
      if (l) l.sent++;
    }
    if (!data || data.length < 1000) break;
  }
  const all = [...lists.values()].sort((a, b) => b.total - a.total);
  return { ready: true, total: all.reduce((s, l) => s + l.total, 0), sent: all.reduce((s, l) => s + l.sent, 0), lists: all };
}

/** Apaga a lista (quem já recebeu continua no histórico de envios). */
export async function deleteEmailList(name: string) {
  const { error } = await supabase.from('email_contacts').delete().eq('list_name', name);
  if (error) throw new HttpError(missing(error) ? 409 : 500, missing(error) ? SQL_EMAIL_CONTACTS : error.message);
}

/**
 * Resultados do e-mail por UTM: cada link do e-mail sai com utm_source=email + utm_campaign
 * (importados = produto que a pessoa comprou, recomendados = "Separei esses pra você", clube = Clube de Atividades).
 * Para cada campanha: quem clicou (pessoas), Pix gerados, pagos, faturamento e conversão (pagos ÷ quem clicou).
 */
export async function emailUtmReport() {
  type Row = { medium: string; campaign: string; clicked: number; orders: number; paid: number; revenue_cents: number; conversion: number };
  const rows = new Map<string, Row & { _c: Set<string> }>();
  const rowOf = (medium: string, campaign: string) => {
    const k = `${medium}|${campaign}`;
    if (!rows.has(k)) rows.set(k, { medium, campaign, clicked: 0, orders: 0, paid: 0, revenue_cents: 0, conversion: 0, _c: new Set() });
    return rows.get(k)!;
  };
  for (let page = 0; page < 200; page++) {
    const { data } = await supabase.from('events').select('session_id, data').eq('type', 'email_click').order('created_at', { ascending: true }).range(page * 1000, page * 1000 + 999);
    for (const r of (data ?? []) as any[]) {
      if (!r.session_id || String(r.session_id).startsWith('imp-test')) continue; // o teste não conta
      rowOf(String(r.data?.medium || 'retorno'), String(r.data?.campaign || '(sem campanha)'))._c.add(r.session_id);
    }
    if (!data || data.length < 1000) break;
  }
  for (let page = 0; page < 50; page++) {
    const { data } = await supabase.from('orders').select('status, total_cents, tracking').eq('tracking->>utm_source', 'email').order('created_at', { ascending: true }).range(page * 1000, page * 1000 + 999);
    for (const o of (data ?? []) as any[]) {
      if (o.tracking?.utm_source !== 'email') continue;
      const r = rowOf(String(o.tracking?.utm_medium || '(sem meio)'), String(o.tracking?.utm_campaign || '(sem campanha)'));
      r.orders++;
      if (o.status === 'paid') {
        r.paid++;
        r.revenue_cents += o.total_cents ?? 0;
      }
    }
    if (!data || data.length < 1000) break;
  }
  const list = [...rows.values()].map(({ _c, ...r }) => {
    const clicked = Math.max(_c.size, r.orders);
    return { ...r, clicked, conversion: clicked ? Math.round((r.paid / clicked) * 1000) / 10 : 0 };
  });
  list.sort((a, b) => b.revenue_cents - a.revenue_cents || b.clicked - a.clicked);
  const t = list.reduce((s, r) => ({ clicked: s.clicked + r.clicked, orders: s.orders + r.orders, paid: s.paid + r.paid, revenue_cents: s.revenue_cents + r.revenue_cents }), { clicked: 0, orders: 0, paid: 0, revenue_cents: 0 });
  return { rows: list, total: { ...t, conversion: t.clicked ? Math.round((t.paid / t.clicked) * 1000) / 10 : 0 } };
}
