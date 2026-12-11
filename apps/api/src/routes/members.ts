import { Router, type Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { clientIp, geoFromHeaders, HttpError, supabase } from '../lib/core.js';
import { geoTrackingFromIp } from '../services/geoip.js';
import { sendMemberCode } from '../services/email.js';
import { getSettings } from '../services/settings.js';
import { cancelByMember, memberSubscriptions } from '../services/club.js';
import { buyMemberOffer, createMemberSession, fullAccessEmails, hashCode, loginWithPassword, memberHome, memberModule, newCode, ownedProductIds, readMemberSession, setLessonDone, setMemberPassword } from '../services/members.js';

/** Área de membros do aluno: login por código no e-mail ou pelo link do pedido. */
export const membersRouter = Router();

const ipOf = (req: any) => ipKeyGenerator(clientIp(req) ?? req.ip ?? '0.0.0.0');
const rl = (windowMs: number, limit: number, key: (req: any) => string) =>
  rateLimit({ windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: key, message: { error: 'Muitas tentativas. Aguarde alguns minutos.' } });
const codeLimiter = rl(15 * 60_000, 5, (req) => `${ipOf(req)}|${String(req.body?.email ?? '').trim().toLowerCase()}`);
const verifyLimiter = rl(15 * 60_000, 15, ipOf);
const orderLoginLimiter = rl(10 * 60_000, 30, ipOf);

const emailSchema = z.string().trim().toLowerCase().email().max(200);

function customerOf(req: Request) {
  const h = req.get('authorization') ?? '';
  const id = readMemberSession(h.startsWith('Member ') ? h.slice(7) : null);
  if (!id) throw new HttpError(401, 'Entre novamente na área de membros');
  return id;
}

const passwordLimiter = rl(15 * 60_000, 10, (req) => `${ipOf(req)}|${String(req.body?.email ?? '').trim().toLowerCase()}`);

/** Login com e-mail + senha (a senha chega no e-mail e no WhatsApp de entrega). */
membersRouter.post('/login', passwordLimiter, async (req, res) => {
  const b = z.object({ email: emailSchema, password: z.string().min(1).max(200) }).parse(req.body);
  const id = await loginWithPassword(b.email, b.password.trim());
  if (!id) throw new HttpError(400, 'E-mail ou senha incorretos');
  res.json({ token: createMemberSession(id) });
});

/** Aluno logado troca a senha. */
membersRouter.post('/password', async (req, res) => {
  const password = z.string().trim().min(6, 'A senha precisa ter pelo menos 6 caracteres').max(100).parse(req.body?.password);
  await setMemberPassword(customerOf(req), password);
  res.status(204).end();
});

/** Pede o código de acesso. Responde igual exista ou não o aluno (não revela quem é cliente). */
membersRouter.post('/login/code', codeLimiter, async (req, res) => {
  const email = emailSchema.parse(req.body?.email);
  let { data: c } = await supabase.from('customers').select('id, name').eq('email', email).maybeSingle();
  // e-mail com acesso a tudo (dono/equipe) que nunca comprou: cria o cadastro para poder entrar
  if (!c && (await fullAccessEmails()).includes(email.toLowerCase())) {
    ({ data: c } = await supabase.from('customers').insert({ email: email.toLowerCase(), name: email.split('@')[0] }).select('id, name').single());
  }
  if (c && (await ownedProductIds((c as any).id)).size) {
    const code = newCode();
    await supabase.from('member_login_codes').insert({ email, code_hash: hashCode(email, code), expires_at: new Date(Date.now() + 15 * 60_000).toISOString() });
    await sendMemberCode(email, (c as any).name ?? '', code);
  }
  res.json({ ok: true });
});

membersRouter.post('/login/verify', verifyLimiter, async (req, res) => {
  const b = z.object({ email: emailSchema, code: z.string().trim().regex(/^\d{6}$/, 'Código de 6 dígitos') }).parse(req.body);
  const { data } = await supabase
    .from('member_login_codes')
    .select('id, code_hash, attempts, expires_at, used_at')
    .eq('email', b.email)
    .is('used_at', null)
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1);
  const row: any = data?.[0];
  if (!row || row.attempts >= 5) throw new HttpError(400, 'Código expirado. Peça um novo.');
  if (row.code_hash !== hashCode(b.email, b.code)) {
    await supabase.from('member_login_codes').update({ attempts: row.attempts + 1 }).eq('id', row.id);
    throw new HttpError(400, 'Código incorreto');
  }
  await supabase.from('member_login_codes').update({ used_at: new Date().toISOString() }).eq('id', row.id);
  const { data: c } = await supabase.from('customers').select('id').eq('email', b.email).maybeSingle();
  if (!c) throw new HttpError(400, 'Código expirado. Peça um novo.');
  res.json({ token: createMemberSession((c as any).id) });
});

/** Entrada direta pelo link do pedido pago (e-mail de entrega, página do Pix, WhatsApp). */
membersRouter.post('/login/order', orderLoginLimiter, async (req, res) => {
  const token = z.string().regex(/^[a-f0-9]{48}$/).parse(req.body?.token);
  const { data } = await supabase.from('orders').select('customer_id, status').eq('public_token', token).maybeSingle();
  const o: any = data;
  if (!o) throw new HttpError(404, 'Pedido não encontrado');
  if (o.status !== 'paid') throw new HttpError(403, 'O acesso é liberado assim que o pagamento é confirmado');
  res.json({ token: createMemberSession(o.customer_id) });
});

membersRouter.get('/me', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const [home, st] = await Promise.all([memberHome(customerOf(req)), getSettings()]);
  // nome e logo exibidos no topo da área (os mesmos da loja / do sistema)
  const name = st.store.name && st.store.name !== 'Minha Loja' ? st.store.name : st.brand.name;
  res.json({ ...home, store: { name, logo_url: st.brand.logoUrl || null } });
});

// ---------------------------------------------------------------- assinatura (Clube): perfil do membro
membersRouter.get('/subscriptions', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await memberSubscriptions(customerOf(req)));
});
/** "Cancelar assinatura" no perfil (2 cliques, motivo opcional): para os débitos; o acesso segue até o fim do mês pago. */
membersRouter.post('/subscriptions/:id/cancel', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const reason = z.object({ reason: z.string().trim().max(300).optional().nullable() }).parse(req.body ?? {}).reason ?? null;
  await cancelByMember(customerOf(req), id, reason);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- oferta adicional (order bump não levado)
// no máximo 6 Pix por aluno a cada 10 min (evita cliques repetidos gerando várias cobranças)
const buyLimiter = rl(10 * 60_000, 6, (req) => `${ipOf(req)}|${String(req.get('authorization') ?? '').slice(-24)}`);
/** Compra a 1 clique: gera o Pix com o preço do order bump e devolve o token da página de pagamento. */
membersRouter.post('/offers/:bumpId/buy', buyLimiter, async (req, res) => {
  const customerId = customerOf(req);
  const bumpId = z.string().uuid().parse(req.params.bumpId);
  const ip = clientIp(req as any);
  const r = await buyMemberOffer(customerId, bumpId, { ip, userAgent: req.get('user-agent') ?? null, geo: { ...geoTrackingFromIp(ip), ...geoFromHeaders(req.headers as any) } });
  res.status(201).json({ token: r.token });
});

membersRouter.get('/modules/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await memberModule(customerOf(req), z.string().uuid().parse(req.params.id)));
});

membersRouter.post('/lessons/:id/progress', async (req, res) => {
  const done = z.boolean().parse(req.body?.done);
  await setLessonDone(customerOf(req), z.string().uuid().parse(req.params.id), done);
  res.status(204).end();
});
