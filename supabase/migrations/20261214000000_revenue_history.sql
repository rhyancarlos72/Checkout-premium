-- Faturamento de antes do checkout próprio (loja antiga, outras plataformas), só em totais por mês.
-- Nenhum dado de cliente: mês, origem, quantidade de pedidos e valor. Aparece no cartão
-- "Faturamento total da empresa" da dashboard, somado às vendas aprovadas no checkout.
create table if not exists public.revenue_history (
  id uuid primary key default gen_random_uuid(),
  org_id uuid references public.organizations(id) on delete cascade,
  month date not null,                         -- 1º dia do mês
  source text not null,                        -- ex.: 'Loja WooCommerce'
  orders integer not null default 0,
  gross_cents bigint not null default 0,
  estimated boolean not null default false,    -- true = valor aproximado (ex.: lista com total por cliente)
  created_at timestamptz not null default now(),
  unique (org_id, month, source)
);
alter table public.revenue_history enable row level security; -- só o servidor acessa (sem políticas)
