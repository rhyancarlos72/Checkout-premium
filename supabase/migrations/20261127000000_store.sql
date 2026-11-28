-- Loja (/loja): vitrine dos produtos por nicho, página de cada produto e compra pelo popup (Pix na hora). Idempotente.
create table if not exists public.store_categories (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  slug        text not null unique,
  emoji       text,
  sort        integer not null default 0,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);
alter table public.store_categories enable row level security;
drop policy if exists admin_all on public.store_categories;
create policy admin_all on public.store_categories for all to authenticated using (public.is_owner()) with check (public.is_owner());

-- campos do produto na loja (nada aparece até marcar "mostrar na loja")
alter table public.products add column if not exists store_visible boolean not null default false;
alter table public.products add column if not exists store_slug text;
alter table public.products add column if not exists category_id uuid references public.store_categories(id) on delete set null;
alter table public.products add column if not exists short_description text;
alter table public.products add column if not exists long_description text;
alter table public.products add column if not exists gallery jsonb not null default '[]'::jsonb;
alter table public.products add column if not exists store_featured boolean not null default false;
alter table public.products add column if not exists store_sort integer not null default 0;
create unique index if not exists products_store_slug_uq on public.products(store_slug) where store_slug is not null;
create index if not exists products_store_idx on public.products(store_visible, category_id);
notify pgrst, 'reload schema';
