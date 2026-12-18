// Limpieza puntual de los pedidos de prueba creados durante la verificación
// del checkout (TEST / test@esenciadebelleza.es). Se ejecuta con `vercel env run`.
const URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!URL || !KEY) {
  console.error("Faltan NEXT_PUBLIC_SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}

const headers = {
  apikey: KEY,
  Authorization: `Bearer ${KEY}`,
  "Content-Type": "application/json",
};

const { data: pedidos, error } = await fetch(
  `${URL}/rest/v1/pedidos?or=(email_cliente.eq.test@esenciadebelleza.es,email_cliente.eq.test%40esenciadebelleza.es)&select=id,estado,email_cliente`,
  { headers }
).then((r) => r.json());

if (error) {
  console.error("Error consultando pedidos:", error);
  process.exit(1);
}

console.log(`Pedidos de prueba encontrados: ${pedidos.length}`);
for (const p of pedidos) {
  // Mismo criterio que eliminarPedidos: cancelar primero para que el trigger
  // de BD restaure el stock, y después eliminar.
  if (["pendiente", "pendiente_bizum"].includes(p.estado)) {
    await fetch(`${URL}/rest/v1/pedidos?id=eq.${p.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ estado: "cancelado" }),
    });
  }
  const res = await fetch(`${URL}/rest/v1/pedidos?id=eq.${p.id}`, {
    method: "DELETE",
    headers,
  });
  console.log(`  ${p.id} (${p.estado}) -> ${res.ok ? "eliminado" : "ERROR " + res.status}`);
}
console.log("Limpieza terminada");
