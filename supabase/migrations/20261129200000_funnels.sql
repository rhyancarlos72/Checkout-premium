-- Funil de vendas por produto: downsell (oferta menor depois do "Não quero" do upsell) e, depois, os follow-ups
create table if not exists public.funnels (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null unique references public.products(id) on delete cascade,
  active boolean not null default true,
  steps jsonb not null default '{}',
  followups jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.funnels enable row level security;
revoke all on public.funnels from anon, authenticated;
-- consulta do downsell na página de obrigado (pedidos filhos de upsell/downsell)
create index if not exists orders_upsell_of_status_idx on public.orders ((tracking->>'upsell_of'), status);
notify pgrst, 'reload schema';
