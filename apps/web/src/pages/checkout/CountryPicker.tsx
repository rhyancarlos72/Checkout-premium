/**
 * Seletor único de país (como na Hotmart): escolher o país troca idioma, moeda e código do telefone de uma vez.
 * Os nomes dos países vêm do próprio navegador (Intl.DisplayNames), no idioma da página e no idioma do país.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import { DIAL_COUNTRIES } from './phoneCountries';
import type { Lang } from './i18n';

/** Países de língua espanhola: checkout em espanhol. */
const SPANISH = new Set(['ES', 'MX', 'AR', 'CO', 'CL', 'PE', 'EC', 'VE', 'UY', 'PY', 'BO', 'CR', 'HN', 'NI', 'SV', 'PA', 'GT', 'DO', 'PR']);
/** Idioma em que o país escreve o próprio nome (para mostrar "Perú", "Deutschland"…). */
const NATIVE: Record<string, string> = { BR: 'pt-BR', PT: 'pt-PT', FR: 'fr', IT: 'it', DE: 'de', AT: 'de', CH: 'de', NL: 'nl', BE: 'nl', SE: 'sv', NO: 'nb', DK: 'da', PL: 'pl', JP: 'ja' };

/** Idioma do checkout para o país: Brasil = português (Pix); espanhol para os hispânicos; inglês para os demais (Portugal paga com cartão em inglês). */
export function langOfCountry(iso: string): Lang {
  if (iso === 'BR') return 'pt';
  return SPANISH.has(iso) ? 'es' : 'en';
}

const regionName = (locale: string, iso: string) => {
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(iso) ?? iso;
  } catch {
    return iso;
  }
};
const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// Brasil primeiro, depois a ordem da lista do telefone (países que mais compram)
const ORDER = [...DIAL_COUNTRIES.filter((c) => c.iso === 'BR'), ...DIAL_COUNTRIES.filter((c) => c.iso !== 'BR')];

export function CountryPicker(p: { value: string; pageLocale: string; label: string; searchLabel: string; emptyLabel: string; suffix?: string; onChange: (iso: string) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const list = useMemo(
    () =>
      ORDER.map((c) => {
        const name = regionName(p.pageLocale, c.iso);
        const native = regionName(NATIVE[c.iso] ?? (SPANISH.has(c.iso) ? 'es' : 'en'), c.iso);
        return { ...c, name, native: native !== name ? native : '', search: plain(`${name} ${native} ${regionName('en', c.iso)} ${regionName('es', c.iso)} ${regionName('pt-BR', c.iso)} ${c.iso}`) };
      }),
    [p.pageLocale],
  );
  const shown = q.trim() ? list.filter((c) => c.search.includes(plain(q.trim()))) : list;
  const current = list.find((c) => c.iso === p.value) ?? list[0];

  // fecha ao clicar fora ou apertar Esc
  useEffect(() => {
    if (!open) return;
    const click = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', click);
    document.addEventListener('keydown', key);
    setTimeout(() => input.current?.focus(), 0);
    return () => {
      document.removeEventListener('mousedown', click);
      document.removeEventListener('keydown', key);
    };
  }, [open]);

  const pick = (iso: string) => {
    setOpen(false);
    setQ('');
    p.onChange(iso);
  };

  return (
    <div ref={box} className="relative min-w-0">
      <button
        type="button"
        data-testid="country-picker"
        aria-label={p.label}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex h-9 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-ck-border bg-ck-surface px-3 text-[13px] font-semibold text-ck-text"
      >
        <span className="text-base leading-none">{current.flag}</span>
        <span className="truncate">{current.name}</span>
        {p.suffix && <span className="shrink-0 text-ck-muted">· {p.suffix}</span>}
        <ChevronDown className={`h-4 w-4 shrink-0 text-ck-muted transition ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute right-0 top-11 z-50 w-[min(320px,calc(100vw-32px))] overflow-hidden rounded-xl border border-ck-border bg-ck-surface shadow-xl">
          <label className="flex items-center gap-2 border-b border-ck-border px-3">
            <Search className="h-4 w-4 shrink-0 text-ck-muted" />
            <input
              ref={input}
              data-testid="country-search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={p.searchLabel}
              className="h-11 w-full bg-transparent text-[15px] text-ck-text outline-none placeholder:text-ck-muted"
            />
          </label>
          <ul role="listbox" className="max-h-[60vh] overflow-y-auto py-1">
            {shown.map((c) => (
              <li key={c.iso}>
                <button
                  type="button"
                  role="option"
                  aria-selected={c.iso === p.value}
                  onClick={() => pick(c.iso)}
                  className={`flex w-full items-center gap-2.5 px-4 py-2.5 text-left text-[15px] text-ck-text hover:bg-brand/[.06] ${c.iso === p.value ? 'bg-brand/[.08] font-semibold' : ''}`}
                >
                  <span className="text-lg leading-none">{c.flag}</span>
                  <span className="min-w-0 truncate">
                    {c.name}
                    {c.native && <span className="text-ck-muted"> · {c.native}</span>}
                  </span>
                </button>
              </li>
            ))}
            {!shown.length && <li className="px-4 py-3 text-sm text-ck-muted">{p.emptyLabel}</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
