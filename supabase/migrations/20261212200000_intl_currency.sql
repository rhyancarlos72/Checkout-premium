-- Moeda do comprador estrangeiro (produtos internacionais)
-- produto: moeda padrão para quem é de fora ('auto' = pelo país do navegador) e preços fixos opcionais
alter table public.products
  add column if not exists intl_currency text not null default 'auto',
  add column if not exists price_usd_cents integer,
  add column if not exists price_eur_cents integer;
alter table public.products drop constraint if exists products_intl_currency_check;
alter table public.products add constraint products_intl_currency_check check (intl_currency in ('auto', 'usd', 'eur', 'brl'));
alter table public.products drop constraint if exists products_foreign_prices_check;
alter table public.products add constraint products_foreign_prices_check check ((price_usd_cents is null or price_usd_cents >= 50) and (price_eur_cents is null or price_eur_cents >= 50));

-- order bump: preços fixos opcionais em dólar/euro (vazio = converte pela cotação)
alter table public.order_bumps
  add column if not exists price_usd_cents integer,
  add column if not exists price_eur_cents integer;
alter table public.order_bumps drop constraint if exists order_bumps_foreign_prices_check;
alter table public.order_bumps add constraint order_bumps_foreign_prices_check check ((price_usd_cents is null or price_usd_cents >= 1) and (price_eur_cents is null or price_eur_cents >= 1));

-- pedido: moeda e valores que o comprador viu e pagou na Stripe (total_cents continua em reais)
alter table public.orders add column if not exists fx jsonb;
