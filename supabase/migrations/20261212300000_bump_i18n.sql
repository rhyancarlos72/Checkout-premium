-- Order bump em outros idiomas (produtos internacionais): {"es": {"title": "...", "description": "..."}, "en": {...}}
-- Vazio = o comprador estrangeiro vê o texto em português
alter table public.order_bumps add column if not exists i18n jsonb;
