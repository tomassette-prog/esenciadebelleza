-- 042: paypal_intents — staging del checkout de PayPal (fix pedidos fantasma)
--
-- Why: crearOrdenPaypal insertaba en pedidos AL CLIC del botón de PayPal, antes
-- de que el cliente aprobara el pago. Los abandonos dejaban pedidos "pendiente"
-- eternos en el admin y, como pedidos_lineas descuenta stock con trigger, cada
-- intento abandonado agotaba inventario.
--
-- Now: el clic solo guarda la intención aquí (carrito + importes ya validados
-- contra la BD, congelados en ese momento). El pedido real se materializa en
-- pedidos/pedidos_lineas al CAPTURAR el pago — nunca se cobra sin pedido
-- persistido. Los intentos abandonados nunca llegan a pedidos y se purgan a
-- los 7 días desde actions/paypal.ts.
--
-- Apply in the Supabase SQL Editor. Idempotent (safe to run multiple times).

CREATE TABLE IF NOT EXISTS paypal_intents (
  order_id   TEXT PRIMARY KEY,       -- id de la orden de PayPal (v2/checkout/orders)
  payload    JSONB NOT NULL,         -- carrito + envío + importes validados
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Solo la app (service_role) lee/escribe; nadie más necesita esta tabla.
-- Este proyecto concede privilegios por tabla de forma explícita (ver
-- migración 002): sin estos GRANT, PostgREST responde "permission denied".
ALTER TABLE paypal_intents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON paypal_intents FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON paypal_intents TO service_role;
