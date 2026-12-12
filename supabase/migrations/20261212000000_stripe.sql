-- Stripe (cartão internacional): pedidos passam a aceitar o gateway 'stripe'.
-- Só amplia a lista permitida; nenhum pedido existente muda.
alter table public.orders drop constraint if exists orders_provider_check;
alter table public.orders add constraint orders_provider_check check (provider = any (array['woovi'::text, 'efi'::text, 'stripe'::text]));
