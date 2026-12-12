import { ImageUpload } from '@/components/ImageUpload';
import { zodResolver } from '@hookform/resolvers/zod';
import { Pencil, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { Badge, Button, Card, EmptyState, Field, Input, Modal, PageLoader, Select, Switch, Textarea, useToast } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { brl, centsToInput, parseMoney, productCode } from '@/lib/format';
import { PageHeader } from './AdminApp';
import { useCrud } from './crud';
import { useMe } from '@/lib/me';
import type { Product } from './ProductsPage';

export interface Bump {
  id: string;
  product_id: string;
  title: string;
  description: string | null;
  price_cents: number;
  compare_at_cents: number | null;
  image_url: string | null;
  active: boolean;
  recurring?: boolean;
  recurring_price_cents?: number | null;
  price_usd_cents?: number | null;
  price_eur_cents?: number | null;
  i18n?: Partial<Record<'es' | 'en', { title?: string; description?: string }>> | null;
  product?: { name: string; number?: number | null; recurring?: boolean; recurring_price_cents?: number | null };
}

const schema = z.object({
  product_id: z.string().uuid('Escolha o produto entregue'),
  title: z.string().trim().min(2, 'Obrigatório'),
  description: z.string().optional(),
  price: z.string().refine((v) => parseMoney(v) >= 1, 'Informe o preço'),
  compare: z.string().optional(),
  image_url: z.string().optional(),
  active: z.boolean(),
  recurring: z.boolean(),
  monthly: z.string().optional(),
  // produto internacional: preço fixo em dólar/euro (vazio = converte pela cotação)
  price_usd: z.string().optional(),
  price_eur: z.string().optional(),
  // textos para o comprador estrangeiro (vazio = português)
  title_es: z.string().max(120).optional(),
  desc_es: z.string().max(600).optional(),
  title_en: z.string().max(120).optional(),
  desc_en: z.string().max(600).optional(),
});

export default function BumpsPage() {
  const { list, save, remove } = useCrud<Bump>('bumps');
  const products = useCrud<Product>('products').list;
  const [editing, setEditing] = useState<Bump | 'new' | null>(null);
  const toast = useToast();

  return (
    <>
      <PageHeader title="Order bumps" subtitle="Produtos adicionais oferecidos no checkout com um clique. Dica: configure direto no card de cada produto, em Produtos." action={<Button onClick={() => setEditing('new')}><Plus className="h-4 w-4" /> Novo order bump</Button>} />
      {list.isLoading ? (
        <PageLoader />
      ) : !list.data?.length ? (
        <Card><EmptyState icon={<Sparkles className="h-6 w-6" />} title="Nenhum order bump" text="Order bumps aumentam o ticket médio. Crie um e vincule a um checkout." /></Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="-m-5 divide-y divide-gray-100">
            {list.data.map((b) => (
              <div key={b.id} className="flex items-center gap-4 px-5 py-4">
                {b.image_url ? <img src={b.image_url} alt="" className="h-12 w-12 rounded-lg object-cover" /> : <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-gray-100"><Sparkles className="h-5 w-5 text-gray-400" /></div>}
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{b.title}</p>
                  <p className="truncate text-xs text-gray-500">Produto adicional: {b.product?.number ? `ID: ${productCode(b.product.number)} · ` : ''}{b.product?.name ?? '—'}</p>
                </div>
                <div className="text-right">
                  {b.compare_at_cents ? <p className="pv text-xs text-gray-400 line-through">{brl(b.compare_at_cents)}</p> : null}
                  <p className="pv font-semibold tabular-nums">{brl(b.price_cents)}</p>
                  {(b.recurring || b.product?.recurring) && <p className="text-[11px] font-semibold text-indigo-700">+ {brl(b.product?.recurring_price_cents ?? b.recurring_price_cents ?? b.price_cents)}/mês</p>}
                </div>
                {(b.recurring || b.product?.recurring) && <Badge tone="info">Assinatura</Badge>}
                <Badge tone={b.active ? 'on' : 'off'}>{b.active ? 'Ativo' : 'Inativo'}</Badge>
                <div className="flex">
                  <Button size="sm" variant="ghost" aria-label="Editar" onClick={() => setEditing(b)}><Pencil className="h-4 w-4" /></Button>
                  <Button size="sm" variant="ghost" aria-label="Excluir" onClick={() => confirm('Excluir order bump?') && remove.mutate(b.id, { onError: (e) => toast.err(e.message) })}><Trash2 className="h-4 w-4" /></Button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
      {editing && <BumpForm bump={editing === 'new' ? null : editing} products={products.data ?? []} onClose={() => setEditing(null)} onSave={async (b) => { await save.mutateAsync(b); toast.ok('Order bump salvo'); setEditing(null); }} />}
      {toast.node}
    </>
  );
}

function BumpForm({ bump, products, onClose, onSave }: { bump: Bump | null; products: Product[]; onClose: () => void; onSave: (b: any) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const superAdmin = Boolean(useMe().data?.superAdmin);
  const { register, handleSubmit, control, formState, setValue, getValues, watch } = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: {
      product_id: bump?.product_id ?? '',
      title: bump?.title ?? '',
      description: bump?.description ?? '',
      price: centsToInput(bump?.price_cents),
      compare: centsToInput(bump?.compare_at_cents),
      image_url: bump?.image_url ?? '',
      active: bump?.active ?? true,
      recurring: bump?.recurring ?? false,
      monthly: centsToInput(bump?.recurring_price_cents),
      price_usd: centsToInput(bump?.price_usd_cents),
      price_eur: centsToInput(bump?.price_eur_cents),
      title_es: bump?.i18n?.es?.title ?? '',
      desc_es: bump?.i18n?.es?.description ?? '',
      title_en: bump?.i18n?.en?.title ?? '',
      desc_en: bump?.i18n?.en?.description ?? '',
    },
  });
  const e = formState.errors;
  return (
    <Modal open onClose={onClose} title={bump ? 'Editar order bump' : 'Novo order bump'}>
      <form
        className="space-y-4"
        onSubmit={handleSubmit(async ({ price, compare, recurring: _r, monthly: _m, price_usd, price_eur, title_es, desc_es, title_en, desc_en, ...v }) => {
          setError(null);
          try {
            await onSave({
              ...v,
              id: bump?.id,
              price_cents: parseMoney(price),
              compare_at_cents: compare ? parseMoney(compare) || null : null,
              description: v.description || null,
              // traduções: só as preenchidas (vazio = o estrangeiro vê em português)
              ...(superAdmin
                ? {
                    i18n: (() => {
                      const pick = (title?: string, description?: string) => (title?.trim() || description?.trim() ? { ...(title?.trim() ? { title: title.trim() } : {}), ...(description?.trim() ? { description: description.trim() } : {}) } : undefined);
                      const es = pick(title_es, desc_es);
                      const en = pick(title_en, desc_en);
                      return es || en ? { ...(es ? { es } : {}), ...(en ? { en } : {}) } : null;
                    })(),
                  }
                : {}),
              ...(superAdmin ? { price_usd_cents: price_usd ? parseMoney(price_usd) || null : null, price_eur_cents: price_eur ? parseMoney(price_eur) || null : null } : {}),
              // só o Super Admin vê a opção; produtor não envia (o servidor recusa)
            });
          } catch (err) {
            setError(err instanceof ApiError ? err.message : 'Erro ao salvar');
          }
        })}
      >
        <Field label="Produto adicional oferecido" error={e.product_id?.message} hint="Outro produto seu: quem aceitar a oferta recebe o acesso dele junto com o principal">
          <Select
            {...register('product_id', {
              onChange: (ev) => {
                const p = products.find((x) => x.id === ev.target.value);
                if (!p) return;
                if (!getValues('title')) setValue('title', `Leve também: ${p.name}`);
                if (!getValues('description')) setValue('description', p.description ?? '');
                if (!getValues('price')) setValue('price', centsToInput(p.price_cents));
                if (!getValues('image_url') && p.image_url) setValue('image_url', p.image_url);
              },
            })}
          >
            <option value="">Selecione…</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.number ? `ID: ${productCode(p.number)} · ` : ''}{p.name}</option>)}
          </Select>
        </Field>
        <Field label="Título da oferta" error={e.title?.message}><Input {...register('title')} placeholder="Sim, quero adicionar o Pack Bônus!" /></Field>
        <Field label="Descrição persuasiva"><Textarea {...register('description')} rows={3} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Preço da oferta (R$)" error={e.price?.message}><Input {...register('price')} inputMode="decimal" placeholder="19,90" /></Field>
          <Field label="Preço “de” (opcional)"><Input {...register('compare')} inputMode="decimal" placeholder="47,00" /></Field>
        </div>
        {superAdmin && (
          <div className="rounded-xl border border-sky-200 bg-sky-50/60 p-3.5">
            <p className="text-xs font-semibold text-sky-900">🌎 Produto internacional (opcional)</p>
            <div className="mt-2 grid grid-cols-2 gap-3">
              <Field label="Preço fixo em US$"><Input {...register('price_usd')} inputMode="decimal" placeholder="Automático" /></Field>
              <Field label="Preço fixo em €"><Input {...register('price_eur')} inputMode="decimal" placeholder="Automático" /></Field>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-sky-900/80">Vale quando o checkout é de um produto internacional e o comprador vê dólar ou euro. Vazio = o preço em reais é convertido pela cotação do dia.</p>
            <div className="mt-3 space-y-3 border-t border-sky-200 pt-3">
              <p className="text-xs font-semibold text-sky-900">🇪🇸 Español</p>
              <Field label="Título em espanhol"><Input {...register('title_es')} placeholder="Ej.: Actualizaciones de por vida" /></Field>
              <Field label="Descrição em espanhol"><Textarea {...register('desc_es')} rows={2} /></Field>
              <p className="text-xs font-semibold text-sky-900">🇺🇸 English</p>
              <Field label="Título em inglês"><Input {...register('title_en')} placeholder="Ex.: Lifetime updates" /></Field>
              <Field label="Descrição em inglês"><Textarea {...register('desc_en')} rows={2} /></Field>
              <p className="text-xs leading-relaxed text-sky-900/80">O comprador de fora vê o bump no idioma que escolheu no checkout. Vazio = aparece em português.</p>
            </div>
          </div>
        )}
        <Controller control={control} name="image_url" render={({ field }) => <ImageUpload kind="thumb" label="Imagem" value={field.value} onChange={field.onChange} />} />
        {superAdmin && <p className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-3 text-xs leading-relaxed text-indigo-900/80">Assinatura mensal (Pix Automático): marque no próprio produto, na aba <a href="/admin/produtos" className="font-semibold underline">Produtos</a>. Todo order bump que oferecer esse produto vira assinatura.</p>}
        <Controller control={control} name="active" render={({ field }) => <Switch checked={field.value} onChange={field.onChange} label="Ativo" />} />
        {error && <p className="text-sm font-medium text-red-600">{error}</p>}
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="secondary" onClick={onClose}>Cancelar</Button>
          <Button type="submit" loading={formState.isSubmitting}>Salvar</Button>
        </div>
      </form>
    </Modal>
  );
}
