import { Gift, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { publicApi } from '@/lib/api';
import { track } from '@/lib/tracking';

/**
 * Cupom de saída: popup com X% OFF quando a pessoa TENTA SAIR do checkout (nunca por tempo):
 *  - celular/computador: botão "voltar" do navegador (guardamos uma entrada no histórico para segurar o 1º "voltar");
 *  - computador: mouse saindo pelo topo da janela (indo fechar a aba ou voltar).
 * Aparece 1 vez por pessoa. "Aplicar" pede o código ao servidor (vale só neste checkout, pelo prazo) e aplica.
 */
export type ExitOfferData = { percent: number; title: string; text: string; minutes: number };

const seenKey = (slug: string) => `ck_exit_${slug}`;
const wasSeen = (slug: string) => {
  try {
    return localStorage.getItem(seenKey(slug)) === '1';
  } catch {
    return false;
  }
};

export function ExitOffer({ offer, slug, disabled, onApply }: { offer: ExitOfferData; slug: string; disabled?: boolean; onApply: (code: string) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [left, setLeft] = useState(offer.minutes * 60);
  const shown = useRef(wasSeen(slug));
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  useEffect(() => {
    if (shown.current) return;
    const show = () => {
      if (shown.current || disabledRef.current) return false;
      shown.current = true;
      try {
        localStorage.setItem(seenKey(slug), '1');
      } catch {
        /* sem storage: aparece só nesta visita */
      }
      setOpen(true);
      track(slug, 'exit_offer_shown', { percent: offer.percent });
      return true;
    };
    // A intenção de sair só conta depois que a pessoa usou a página: no computador, o mouse chega pela barra de
    // endereço/abas (topo) ao abrir o link, e isso não pode abrir o popup. Por isso: o mouse precisa ter passado
    // pelo meio da página (abaixo de 120 px) e só depois sair pelo topo; e nada nos primeiros 4 segundos.
    const openedAt = Date.now();
    let usedPage = false;
    const onMove = (e: MouseEvent) => {
      if (e.clientY > 120) usedPage = true;
    };
    const onUse = () => (usedPage = true);
    // segura o 1º "voltar": uma entrada a mais no histórico, na mesma página
    window.history.pushState({ ...(window.history.state ?? {}), ckExit: true }, '');
    const onPop = () => {
      if (Date.now() - openedAt < 1000) return; // alguns navegadores disparam "voltar" ao carregar
      show();
    };
    const onOut = (e: MouseEvent) => {
      if (e.relatedTarget || e.clientY > 0) return;
      if (!usedPage || Date.now() - openedAt < 4000) return;
      show();
    };
    window.addEventListener('popstate', onPop);
    document.addEventListener('mousemove', onMove, { passive: true });
    window.addEventListener('scroll', onUse, { passive: true, once: true });
    document.addEventListener('mouseout', onOut);
    return () => {
      window.removeEventListener('popstate', onPop);
      document.removeEventListener('mousemove', onMove);
      window.removeEventListener('scroll', onUse);
      document.removeEventListener('mouseout', onOut);
    };
  }, [slug, offer.percent]);

  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => setLeft((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, [open]);

  if (!open) return null;
  const close = () => setOpen(false);
  async function apply() {
    setBusy(true);
    setErr(null);
    try {
      const r = await publicApi.post<{ code: string }>(`/checkouts/${slug}/exit-offer`, {});
      if (await onApply(r.code)) close();
      else setErr('Não foi possível aplicar o desconto. Tente de novo.');
    } catch {
      setErr('Não foi possível aplicar o desconto. Tente de novo.');
    } finally {
      setBusy(false);
    }
  }
  const mm = String(Math.floor(left / 60)).padStart(2, '0');
  const ss = String(left % 60).padStart(2, '0');
  return (
    <div className="fixed inset-0 z-[80] flex items-end justify-center bg-black/55 p-4 sm:items-center" role="dialog" aria-modal="true" aria-labelledby="exit-title" onClick={close}>
      <div className="relative w-full max-w-sm rounded-[calc(var(--ck-r)*1.2)] bg-ck-surface p-6 text-center text-ck-text shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <button type="button" onClick={close} className="absolute right-3 top-3 rounded-full p-1.5 text-ck-muted hover:bg-ck-surface-2" aria-label="Fechar"><X className="h-5 w-5" /></button>
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-brand/10 text-brand"><Gift className="h-7 w-7" /></div>
        <h2 id="exit-title" className="mt-3 text-xl font-extrabold leading-tight">{offer.title}</h2>
        <p className="mt-2 text-sm text-ck-muted">{offer.text}</p>
        <p className="mt-4 text-5xl font-black tracking-tight text-brand">{offer.percent}% OFF</p>
        <p className="mt-2 text-sm font-semibold text-ck-muted">Válido por <span className="tabular-nums text-ck-text">{mm}:{ss}</span></p>
        <button type="button" onClick={() => void apply()} disabled={busy || left === 0} className="mt-5 h-13 w-full rounded-[calc(var(--ck-r)*.75)] bg-brand px-4 py-3.5 text-base font-bold text-brand-fg shadow-lg shadow-brand/30 transition hover:brightness-105 disabled:opacity-60">
          {busy ? 'Aplicando…' : 'Aplicar desconto'}
        </button>
        {err && <p className="mt-2 text-xs font-medium text-red-500">{err}</p>}
        <button type="button" onClick={close} className="mt-3 text-sm text-ck-muted underline-offset-2 hover:underline">Não, obrigado</button>
      </div>
    </div>
  );
}
