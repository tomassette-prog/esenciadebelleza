-- Embudo de reseñas: marcas de tiempo de logística y vínculo reseña↔pedido.
-- Ejecutar en el SQL Editor de Supabase.

-- Cuándo se envió y cuándo se entregó (para cadencias de email automáticas).
alter table public.pedidos add column if not exists enviado_at timestamptz;
alter table public.pedidos add column if not exists entregado_at timestamptz;

-- Un solo recordatorio de reseña por pedido.
alter table public.pedidos add column if not exists resena_recordada_at timestamptz;

-- Para saber si un pedido ya tiene reseña y no recordar en vano.
alter table public.resenas add column if not exists pedido_id uuid;
create index if not exists resenas_pedido_id_idx on public.resenas (pedido_id);
