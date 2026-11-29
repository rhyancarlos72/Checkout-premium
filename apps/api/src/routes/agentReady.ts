import type { Express, Request, Response } from 'express';
import { env } from '../config/env.js';
import { escapeHtml } from '../lib/core.js';

/**
 * Páginas públicas para buscadores e agentes de IA (sem JavaScript): início, sobre, contato e termos,
 * com título, descrição, canonical, um <h1>, dados estruturados (JSON-LD) e versão em Markdown
 * (Accept: text/markdown). Também robots.txt (Content-Signal + Sitemap), sitemap.xml e o script do WebMCP.
 */
const base = () => env.PUBLIC_URL.replace(/\/+$/, '');

async function company() {
  let st: any = null;
  try {
    const { getSettings } = await import('../services/settings.js');
    st = await getSettings();
  } catch {
    /* sem banco: valores padrão */
  }
  const name = (st?.store?.name && st.store.name !== 'Minha Loja' ? st.store.name : st?.brand?.name) || 'Prime';
  return {
    name: String(name),
    email: String(st?.store?.supportEmail || ''),
    document: String(st?.store?.document || ''),
    sameAs: (Array.isArray(st?.store?.sameAs) ? st.store.sameAs : []).filter((u: unknown) => typeof u === 'string' && /^https:\/\//.test(u)) as string[],
  };
}

type Page = { path: string; title: string; description: string; h1: string; md: string; type: string };
async function pages(): Promise<Record<string, Page>> {
  const c = await company();
  const contact = c.email ? `E-mail: ${c.email}` : 'Fale com a gente pelo e-mail de suporte informado na sua compra.';
  return {
    '/': {
      path: '/',
      type: 'WebPage',
      title: `${c.name} · Materiais digitais com pagamento via Pix`,
      description: `${c.name}: materiais digitais para educação (atividades, alfabetização, matemática, kits escolares), concursos e idiomas. Pagamento via Pix e acesso na hora por e-mail e WhatsApp.`,
      h1: `${c.name}: materiais digitais com acesso na hora`,
      md: [
        `Vendemos materiais digitais (PDF e área de membros) para professores, mães e estudantes: atividades de alfabetização e matemática, kits escolares, artes para Canva, guias para concursos de educação e idiomas.`,
        '',
        'O pagamento é via Pix, com aprovação na hora, e o acesso chega automaticamente por e-mail e WhatsApp.',
        '',
        '## Páginas',
        '',
        `- [Loja](${base()}/loja): todos os produtos, por nicho`,
        `- [Clube de Atividades](${base()}/oferta/clube): assinatura mensal com todos os materiais e novidades toda semana`,
        `- [Sobre](${base()}/sobre)`,
        `- [Contato](${base()}/contato)`,
        `- [Termos de uso](${base()}/termos)`,
      ].join('\n'),
    },
    '/sobre': {
      path: '/sobre',
      type: 'AboutPage',
      title: `Sobre · ${c.name}`,
      description: `Quem somos: ${c.name} cria e vende materiais digitais com entrega automática.`,
      h1: `Sobre a ${c.name}`,
      md: [
        `A ${c.name} cria e vende materiais digitais prontos para usar: atividades para a sala de aula, kits escolares, artes editáveis, guias de estudo para concursos e materiais de idiomas.`,
        '',
        'Cada compra é paga via Pix e o acesso é enviado na hora, por e-mail e WhatsApp. Os materiais ficam disponíveis na área de membros.',
        c.document ? `\nCNPJ/CPF: ${c.document}` : '',
      ].join('\n'),
    },
    '/contato': {
      path: '/contato',
      type: 'ContactPage',
      title: `Contato · ${c.name}`,
      description: `Como falar com a ${c.name}: suporte por e-mail.`,
      h1: 'Contato',
      md: [`${contact}`, '', 'Respondemos dúvidas sobre acesso, pagamento e produtos. Para reenviar o acesso de uma compra, informe o e-mail usado no pedido.'].join('\n'),
    },
    '/termos': {
      path: '/termos',
      type: 'WebPage',
      title: `Termos de uso · ${c.name}`,
      description: `Termos de uso e compra da ${c.name}: produtos digitais, pagamento via Pix, entrega e arrependimento.`,
      h1: 'Termos de uso',
      md: [
        '## Produtos',
        'Os produtos são digitais (PDF, arquivos e área de membros). Não há envio físico.',
        '',
        '## Pagamento e entrega',
        'O pagamento é feito via Pix. Depois da confirmação, o acesso é enviado automaticamente para o e-mail e o WhatsApp informados na compra.',
        '',
        '## Assinatura (Clube)',
        'A assinatura é mensal e pode ser cancelada a qualquer momento pela área de membros, sem multa.',
        '',
        '## Direito de arrependimento',
        'Você pode pedir o cancelamento em até 7 dias após a compra (art. 49 do Código de Defesa do Consumidor).',
        '',
        '## Uso dos materiais',
        'Os materiais são para uso pessoal ou em sala de aula. Não é permitido revender nem redistribuir os arquivos.',
        '',
        '## Contato',
        contact,
      ].join('\n'),
    },
  };
}

/** Markdown → HTML simples (títulos ##, listas "- [texto](url)", parágrafos). */
function mdToHtml(md: string) {
  const link = (t: string) => escapeHtml(t).replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>').replace(/([\w.+-]+@[\w-]+\.[\w.]+)/g, '<a href="mailto:$1">$1</a>');
  const out: string[] = [];
  let list = false;
  for (const line of md.split('\n')) {
    if (/^- /.test(line)) {
      if (!list) out.push('<ul>');
      list = true;
      out.push(`<li>${link(line.slice(2))}</li>`);
      continue;
    }
    if (list) out.push('</ul>');
    list = false;
    if (/^## /.test(line)) out.push(`<h2>${escapeHtml(line.slice(3))}</h2>`);
    else if (line.trim()) out.push(`<p>${link(line)}</p>`);
  }
  if (list) out.push('</ul>');
  return out.join('\n');
}

async function jsonLd(p: Page) {
  const c = await company();
  const b = base();
  const org: Record<string, unknown> = { '@type': 'Organization', '@id': `${b}/#org`, name: c.name, url: `${b}/`, logo: `${b}/favicon.svg` };
  if (c.email) {
    org.email = c.email;
    org.contactPoint = { '@type': 'ContactPoint', contactType: 'customer support', email: c.email, availableLanguage: 'pt-BR' };
  }
  if (c.document) org.taxID = c.document;
  if (c.sameAs.length) org.sameAs = c.sameAs;
  return {
    '@context': 'https://schema.org',
    '@graph': [
      org,
      { '@type': 'WebSite', '@id': `${b}/#site`, url: `${b}/`, name: c.name, inLanguage: 'pt-BR', publisher: { '@id': `${b}/#org` }, potentialAction: { '@type': 'SearchAction', target: `${b}/loja?q={busca}`, 'query-input': 'required name=busca' } },
      { '@type': p.type, '@id': `${b}${p.path}#page`, url: `${b}${p.path}`, name: p.title, description: p.description, isPartOf: { '@id': `${b}/#site` }, about: { '@id': `${b}/#org` }, inLanguage: 'pt-BR' },
      ...(p.path === '/' ? [{ '@type': 'OfferCatalog', name: 'Loja', url: `${b}/loja` }] : []),
    ],
  };
}

async function render(req: Request, res: Response, p: Page) {
  const b = base();
  res.set('Link', [`<${b}/llms.txt>; rel="describedby"; type="text/markdown"`, `<${b}${p.path === '/' ? '/index.md' : `${p.path}.md`}>; rel="alternate"; type="text/markdown"`, `<${b}/sitemap.xml>; rel="sitemap"; type="application/xml"`].join(', '));
  res.set('Vary', 'Accept');
  res.set('Cache-Control', 'public, max-age=600');
  if (/text\/markdown/i.test(String(req.headers.accept ?? ''))) return res.type('text/markdown; charset=utf-8').send(`# ${p.h1}\n\n${p.md}\n`);
  const c = await company();
  const ld = JSON.stringify(await jsonLd(p)).replace(/</g, '\\u003c');
  const nav = [['/', 'Início'], ['/loja', 'Loja'], ['/sobre', 'Sobre'], ['/contato', 'Contato'], ['/termos', 'Termos de uso']].map(([h, t]) => `<a href="${h}">${t}</a>`).join(' · ');
  res.type('html').send(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(p.title)}</title>
<meta name="description" content="${escapeHtml(p.description)}">
<link rel="canonical" href="${b}${p.path}">
<link rel="alternate" type="text/markdown" href="${b}${p.path === '/' ? '/index.md' : `${p.path}.md`}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<meta property="og:type" content="website"><meta property="og:title" content="${escapeHtml(p.title)}"><meta property="og:description" content="${escapeHtml(p.description)}"><meta property="og:url" content="${b}${p.path}">
<script type="application/ld+json">${ld}</script>
<script src="/agent.js" defer></script>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:0 auto;padding:24px 16px;color:#1f2937;line-height:1.6}a{color:#0f766e}h1{font-size:28px;line-height:1.25}nav,footer{font-size:14px;color:#6b7280}.cta{display:inline-block;margin:8px 0;padding:12px 20px;border-radius:10px;background:#0f766e;color:#fff;text-decoration:none;font-weight:600}</style>
</head><body>
<nav>${nav}</nav>
<main><h1>${escapeHtml(p.h1)}</h1>
${mdToHtml(p.md)}
${p.path === '/' ? `<p><a class="cta" href="/loja">Ver a loja</a></p>` : ''}
</main>
<footer><p>${escapeHtml(c.name)}${c.document ? ` · ${escapeHtml(c.document)}` : ''}${c.email ? ` · <a href="mailto:${escapeHtml(c.email)}">${escapeHtml(c.email)}</a>` : ''}</p><p><a href="/admin">Painel</a></p></footer>
</body></html>`);
}

export function mountAgentReady(app: Express) {
  // robots.txt: o que pode ser lido, como o conteúdo pode ser usado (Content-Signal) e onde está o sitemap
  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').set('Cache-Control', 'public, max-age=3600');
    res.send(
      [
        'User-agent: *',
        'Content-Signal: search=yes, ai-input=yes, ai-train=no',
        'Allow: /',
        'Disallow: /admin',
        'Disallow: /pedido/',
        'Disallow: /membros',
        'Disallow: /api/',
        '',
        `Sitemap: ${base()}/sitemap.xml`,
        '',
      ].join('\n'),
    );
  });

  // sitemap.xml: páginas públicas + loja e cada produto da loja
  app.get('/sitemap.xml', async (_req, res) => {
    const b = base();
    const urls = ['/', '/loja', '/sobre', '/contato', '/termos'];
    try {
      const { storeHome } = await import('../services/store.js');
      for (const p of (await storeHome()).products) urls.push(`/loja/p/${p.slug}`);
    } catch {
      /* sem banco: só as páginas fixas */
    }
    res.type('application/xml').set('Cache-Control', 'public, max-age=3600');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${escapeHtml(b + u)}</loc></url>`).join('\n')}\n</urlset>\n`);
  });

  // WebMCP: ferramenta "buscar_produtos" para agentes no navegador (só leitura, usa a API pública da loja)
  app.get('/agent.js', (_req, res) => {
    res.type('application/javascript').set('Cache-Control', 'public, max-age=3600');
    res.send(`(function(){
  // link de recuperação de senha do painel (#type=recovery...) que caiu no início: leva para a tela certa
  if (/type=(recovery|invite|signup|magiclink)|error_description/.test(location.hash)) { location.replace('/admin/nova-senha' + location.hash); return; }
  var mc = navigator.modelContext;
  if (!mc || typeof mc.registerTool !== 'function') return;
  mc.registerTool({
    name: 'buscar_produtos',
    description: 'Busca produtos digitais da loja (nome, preço em reais, nicho e link da página do produto).',
    inputSchema: { type: 'object', properties: { busca: { type: 'string', description: 'Palavras do nome do produto (opcional)' }, nicho: { type: 'string', description: 'Nicho, ex.: alfabetizacao, matematica (opcional)' } } },
    execute: async function (input) {
      var r = await fetch('/api/public/store'); var d = await r.json();
      var q = String((input && input.busca) || '').toLowerCase(); var n = String((input && input.nicho) || '').toLowerCase();
      var list = (d.products || []).filter(function (p) { return (!q || p.name.toLowerCase().indexOf(q) >= 0) && (!n || String(p.category || '').indexOf(n) >= 0); }).slice(0, 20)
        .map(function (p) { return { nome: p.name, preco: (p.price_cents / 100).toFixed(2), nicho: p.category, url: location.origin + '/loja/p/' + p.slug }; });
      return { content: [{ type: 'text', text: JSON.stringify(list) }] };
    }
  });
})();`);
  });

  // páginas públicas (HTML ou Markdown) e suas versões .md
  app.get(['/', '/index.md', '/sobre', '/sobre.md', '/contato', '/contato.md', '/termos', '/termos.md'], async (req, res) => {
    const md = req.path.endsWith('.md');
    const key = md ? (req.path === '/index.md' ? '/' : req.path.slice(0, -3)) : req.path;
    const p = (await pages())[key];
    if (md) {
      res.set('Cache-Control', 'public, max-age=600');
      return res.type('text/markdown; charset=utf-8').send(`# ${p.h1}\n\n${p.md}\n`);
    }
    return render(req, res, p);
  });
}

/** Caminhos que o site (React) atende; qualquer outro devolve 404 de verdade. */
export const SPA_PATH = /^\/(checkout|c\/[^/]+|pedido\/[^/]+|oferta\/[^/]+|loja(\/.*)?|admin(\/.*)?|membros(\/.*)?)\/?$/;
