-- 043: limpieza ÚNICA de los pedidos fantasma de PayPal (backlog pre-042)
--
-- Why: antes de la migración 042, cada clic en el botón de PayPal creaba un
-- pedido "pendiente" que, si el cliente abandonaba el pago, quedaba para
-- siempre en el admin y retenía stock. Esta migración cancela los rezagados de
-- más de 48h. La transición pendiente -> cancelado restaura el stock
-- exactamente una vez (trigger de la migración 036, guardado por
-- stock_devuelto).
--
-- Ejecutar UNA vez sobre el backlog existente. Revisa antes con:
--
--   SELECT id, email_cliente, total, created_at FROM pedidos
--   WHERE estado = 'pendiente' AND metodo_pago = 'paypal'
--     AND created_at < now() - interval '48 hours'
--   ORDER BY created_at;
--
-- Apply in the Supabase SQL Editor. Idempotent (safe to run multiple times).

UPDATE pedidos
SET estado = 'cancelado'
WHERE estado = 'pendiente'
  AND metodo_pago = 'paypal'
  AND created_at < now() - interval '48 hours';

-- NOTA: los "pendiente" de stripe/cecabank pueden ser pagos reales cuya vuelta
-- al comercio se perdió: NO se cancelan automáticamente. Si quieres limpiarlos,
-- revisa la lista primero y amplía el WHERE a mano.
