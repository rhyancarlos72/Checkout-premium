-- Segurança (auditoria): idempotente.
-- 1) Relatório de vendas por dia: só o servidor usa (com a chave de serviço). Nenhum usuário logado chama direto.
revoke execute on function public.sales_by_day(timestamptz, timestamptz) from public, anon, authenticated;

-- 2) Armazenamento público ("media"): só imagem, vídeo e áudio. Bloqueia HTML, SVG, scripts e executáveis.
update storage.buckets
   set allowed_mime_types = array['image/png','image/jpeg','image/webp','image/gif','image/avif','image/x-icon','image/vnd.microsoft.icon','video/*','audio/*']
 where id = 'media';
