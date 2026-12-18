"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import { revalidatePath } from "next/cache";
import { enviarNotificacionPedido, enviarConfirmacionCliente, enviarPendienteBizum, ALMACEN_EMAILS } from "@/lib/email";
import { verificarAdmin } from "@/lib/admin-auth";

// ── Listar pedidos con métricas ──────────────────────────────────────────────
export async function listarPedidos(pagina = 1, porPagina = 20) {
  await verificarAdmin();
  const supabase = createAdminClient();
  const desde = (pagina - 1) * porPagina;

  const { data, error, count } = await supabase
    .from("pedidos")
    .select(`
      id, estado, total, subtotal, gastos_envio,
      coste_proveedor, ganancia_neta, notas_internas,
      woo_order_id, woo_estado, woo_enviado_at,
      metodo_pago, email_cliente, direccion_envio,
      created_at, tipo_precio,
      pedidos_lineas ( id, nombre_producto, nombre_variacion, sku, cantidad, precio_unitario, subtotal )
    `, { count: "exact" })
    .order("created_at", { ascending: false })
    .range(desde, desde + porPagina - 1);

  if (error) return { pedidos: [], total: 0, error: error.message };
  return { pedidos: data ?? [], total: count ?? 0, error: null };
}

// ── Detalle de un pedido ──────────────────────────────────────────────────────
export async function obtenerPedido(id: string) {
  await verificarAdmin();
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("pedidos")
    .select(`
      *,
      pedidos_lineas ( * )
    `)
    .eq("id", id)
    .single();

  if (error) return { pedido: null, error: error.message };
  return { pedido: data, error: null };
}

// ── Actualizar coste/ganancia y notas internas ────────────────────────────────
export async function actualizarComision(
  id: string,
  datos: { coste_proveedor?: number; ganancia_neta?: number; notas_internas?: string }
) {
  await verificarAdmin();
  const supabase = createAdminClient();
  const { error } = await supabase
    .from("pedidos")
    .update(datos)
    .eq("id", id);

  if (error) return { error: error.message };
  revalidatePath("/admin/pedidos");
  revalidatePath(`/admin/pedidos/${id}`);
  return { error: null };
}

// ── Actualizar estado del pedido ──────────────────────────────────────────────
export async function actualizarEstadoPedido(id: string, estado: string) {
  await verificarAdmin();
  const supabase = createAdminClient();

  // Si cambia a "pagado" y era Bizum, enviar email de confirmación al cliente
  if (estado === "pagado") {
    const { data: pedidoActual } = await supabase
      .from("pedidos")
      .select("id, estado, metodo_pago, email_cliente, total, subtotal, gastos_envio, descuento_cupon, tipo_precio, direccion_envio, cupon_id")
      .eq("id", id)
      .single();

    if (pedidoActual && pedidoActual.estado === "pendiente_bizum" && pedidoActual.metodo_pago === "bizum") {
      const { data: lineas } = await supabase
        .from("pedidos_lineas")
        .select("nombre_producto, nombre_variacion, cantidad, precio_unitario")
        .eq("pedido_id", id);

      const dir = (pedidoActual.direccion_envio ?? {}) as Record<string, string>;

      // Buscar código de cupón si existe
      let codigoCupon: string | undefined;
      if (pedidoActual.cupon_id) {
        const { data: cupon } = await supabase
          .from("cupones")
          .select("codigo")
          .eq("id", pedidoActual.cupon_id)
          .single();
        if (cupon) codigoCupon = cupon.codigo;
      }

      const emailData = {
        pedidoId:   pedidoActual.id,
        email:      pedidoActual.email_cliente,
        nombre:     dir.nombre ?? "",
        apellidos:  dir.apellidos ?? "",
        total:      pedidoActual.total,
        gastoEnvio: pedidoActual.gastos_envio,
        descuento:  pedidoActual.descuento_cupon || undefined,
        codigoCupon,
        metodoPago: "bizum",
        tipoPrecio: pedidoActual.tipo_precio ?? "b2c",
        provincia:  dir.provincia ?? "",
        ciudad:     dir.ciudad ?? "",
        lineas:     (lineas ?? []).map((l) => ({
          nombre: l.nombre_producto,
          nombre_variacion: l.nombre_variacion ?? undefined,
          cantidad: l.cantidad,
          precio: l.precio_unitario,
        })),
      };

      // Enviar confirmación al cliente (no await para no bloquear)
      enviarConfirmacionCliente(emailData).catch((err) =>
        console.error("[pedidos] Error enviando confirmación Bizum al cliente:", err)
      );
    }
  }

  // Marcas de tiempo logísticas: la cadencia de reseñas se apoya en ellas.
  const cambios: Record<string, string> = { estado };
  if (estado === "enviado") cambios.enviado_at = new Date().toISOString();
  if (estado === "entregado") cambios.entregado_at = new Date().toISOString();

  const { error } = await supabase
    .from("pedidos")
    .update(cambios)
    .eq("id", id);

  if (error) return { error: error.message };
  revalidatePath("/admin/pedidos");
  revalidatePath(`/admin/pedidos/${id}`);
  return { error: null };
}

// ── Lanzar pedido a WooCommerce (depeluqueriaproductos.com) ───────────────────
export async function lanzarPedidoWoo(
  id: string,
  extra?: { notas_proveedor?: string }
) {
  await verificarAdmin();
  const supabase = createAdminClient();

  // Obtener pedido con líneas
  const { data: pedido, error: errGet } = await supabase
    .from("pedidos")
    .select("*, pedidos_lineas(*)")
    .eq("id", id)
    .single();

  if (errGet || !pedido) return { error: "Pedido no encontrado" };
  if (pedido.woo_order_id) return { error: "Este pedido ya fue enviado a WooCommerce" };

  const wooUrl = process.env.WOO_URL!;
  const wooToken = process.env.WOO_ORDER_TOKEN;
  if (!wooToken) return { error: "Falta la variable WOO_ORDER_TOKEN en el servidor" };

  const dir = pedido.direccion_envio as Record<string, string>;
  const refPago = (pedido.stripe_payment_id ?? pedido.id).toString().slice(0, 20).toUpperCase();

  // Nota clara para el almacén de depeluqueriaproductos
  const esContrarembolso = (pedido.metodo_pago ?? "").toLowerCase().includes("contrarembolso");
  const notaCliente = [
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
    esContrarembolso
      ? `⚠️  PEDIDO CONTRA REEMBOLSO — COBRAR AL ENTREGAR  ⚠️`
      : `PEDIDO DESDE ESENCIA DE BELLEZA`,
    `Ref. pago: ${refPago}`,
    `Método pago: ${(pedido.metodo_pago ?? "—").toUpperCase()}`,
    ...(esContrarembolso
      ? [``, `🔴 ATENCIÓN: Este pedido debe cobrarse en destino.`,
         `   Total a cobrar: ${pedido.total?.toFixed(2)} € (IVA incluido)`,
         `   Incluye suplemento contrarembolso en gastos de envío.`]
      : []),
    ``,
    `CLIENTE:`,
    `  ${dir.nombre ?? ""} ${dir.apellidos ?? ""}`,
    `  ${pedido.email_cliente}`,
    `  Tel: ${dir.telefono ?? "—"}`,
    ``,
    `ENTREGA EN:`,
    `  ${dir.direccion ?? ""}`,
    `  ${dir.codigo_postal ?? ""} ${dir.ciudad ?? ""} (${dir.provincia ?? ""})`,
    ``,
    `PRODUCTOS:`,
    ...(pedido.pedidos_lineas as Array<{
      sku: string; nombre_producto: string; nombre_variacion?: string; cantidad: number;
    }>).map((l) =>
      `  [${l.sku}] ${l.nombre_producto}${l.nombre_variacion ? ` - ${l.nombre_variacion}` : ""} x${l.cantidad}`
    ),
    ``,
    extra?.notas_proveedor ? `NOTAS: ${extra.notas_proveedor}` : "",
    `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
  ].filter((l) => l !== undefined).join("\n");

  type LineaT = {
    sku: string; nombre_producto: string; nombre_variacion?: string;
    cantidad: number; precio_unitario: number; subtotal: number;
  };

  const body = {
    status:        "processing",
    currency:      "EUR",
    set_paid:      true,              // el cliente ya pagó en esenciadebelleza.es
    customer_note: notaCliente,
    payment_method:       "esencia_belleza",
    payment_method_title: `Esencia de Belleza · Ref: ${refPago}`,
    total: pedido.total.toFixed(2),    // total con IVA ya incluido
    billing: {
      first_name: dir.nombre      ?? "",
      last_name:  dir.apellidos   ?? "",
      email:      pedido.email_cliente,
      phone:      dir.telefono    ?? "",
      address_1:  dir.direccion   ?? "",
      city:       dir.ciudad      ?? "",
      state:      dir.provincia   ?? "",
      postcode:   dir.codigo_postal ?? "",
      country:    "ES",
    },
    shipping: {
      first_name: dir.nombre      ?? "",
      last_name:  dir.apellidos   ?? "",
      phone:      dir.telefono    ?? "",
      address_1:  dir.direccion   ?? "",
      city:       dir.ciudad      ?? "",
      state:      dir.provincia   ?? "",
      postcode:   dir.codigo_postal ?? "",
      country:    "ES",
    },
    line_items: (pedido.pedidos_lineas as LineaT[]).map((l) => ({
      name:     l.nombre_variacion
                  ? `${l.nombre_producto} — ${l.nombre_variacion}`
                  : l.nombre_producto,
      sku:      l.sku,
      price:    l.precio_unitario.toFixed(2),
      quantity: l.cantidad,
      subtotal: l.subtotal.toFixed(2),
      total:    l.subtotal.toFixed(2),
    })),
    shipping_lines: pedido.gastos_envio > 0 ? [{
      method_id:    "flat_rate",
      method_title: "Envío estándar",
      total:        pedido.gastos_envio.toFixed(2),
    }] : [],
    meta_data: [
      { key: "_origen",               value: "esenciadebelleza.es" },
      { key: "_eb_pedido_id",         value: pedido.id },
      { key: "_eb_referencia_pago",   value: refPago },
      { key: "_eb_metodo_pago",       value: pedido.metodo_pago ?? "" },
      { key: "_eb_total_cliente",     value: pedido.total.toFixed(2) },
    ],
  };

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(`${wooUrl}/wp-json/esencia/v1/order`, {
      method:  "POST",
      headers: {
        "Content-Type":    "application/json",
        "X-Esencia-Token": wooToken,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!res.ok) {
      const txt = await res.text();
      return { error: `WooCommerce respondió ${res.status}: ${txt.slice(0, 300)}` };
    }

    const woo = await res.json();

    await supabase.from("pedidos").update({
      woo_order_id:   woo.id,
      woo_estado:     "enviado",
      woo_enviado_at: new Date().toISOString(),
    }).eq("id", id);

    // Aviso de preparación al almacén con el número de WooCommerce. Es el ÚNICO
    // correo interno del pedido: hasta que se lanza desde el panel el almacén no
    // recibe ningún aviso. El cliente ya recibió su confirmación al comprar.
    // Los correos nativos de WooCommerce para pedidos de Esencia están
    // silenciados en el endpoint de WordPress (functions.php del tema).
    const lineasEmail = (pedido.pedidos_lineas as Array<{
      nombre_producto: string; nombre_variacion?: string;
      cantidad: number; precio_unitario: number;
    }>).map((l) => ({
      nombre: l.nombre_producto,
      nombre_variacion: l.nombre_variacion,
      cantidad: l.cantidad,
      precio: l.precio_unitario,
    }));

    const emailWoo = {
      pedidoId:   `WB-${woo.id}`,
      email:      pedido.email_cliente,
      nombre:     dir.nombre    ?? "",
      apellidos:  dir.apellidos ?? "",
      total:      pedido.total  ?? 0,
      gastoEnvio: pedido.gastos_envio ?? 0,
      descuento:  pedido.descuento_cupon ?? 0,
      metodoPago: `Pedido WooCommerce #${woo.id}`,
      tipoPrecio: pedido.tipo_precio ?? "b2c",
      provincia:  dir.provincia ?? "",
      ciudad:     dir.ciudad    ?? "",
      lineas:     lineasEmail,
    };
    await enviarNotificacionPedido(emailWoo, {
      to: ALMACEN_EMAILS,
      subject: `📦 Pedido WB-${woo.id} para preparar — ${dir.nombre ?? ""} ${dir.apellidos ?? ""} · ${(pedido.total ?? 0).toFixed(2)} €`,
    });

    revalidatePath("/admin/pedidos");
    revalidatePath(`/admin/pedidos/${id}`);
    return { wooId: woo.id as number, error: null };

  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    await supabase.from("pedidos").update({ woo_estado: "error" }).eq("id", id);
    return { error: msg };
  }
}

// ── Reenviar instrucciones de pago Bizum al cliente ──────────────────────────
export async function reenviarInstruccionesBizum(id: string) {
  await verificarAdmin();
  const supabase = createAdminClient();

  const { data: pedido } = await supabase
    .from("pedidos")
    .select("*, pedidos_lineas(*)")
    .eq("id", id)
    .single();
  if (!pedido) return { error: "Pedido no encontrado" };
  if (pedido.metodo_pago !== "bizum") return { error: "Este pedido no es de pago por Bizum" };

  const dir = (pedido.direccion_envio ?? {}) as Record<string, string>;
  const lineasEmail = (pedido.pedidos_lineas as Array<{
    nombre_producto: string; nombre_variacion?: string;
    cantidad: number; precio_unitario: number;
  }>).map((l) => ({
    nombre:           l.nombre_producto,
    nombre_variacion: l.nombre_variacion,
    cantidad:         l.cantidad,
    precio:           l.precio_unitario,
  }));

  const enviado = await enviarPendienteBizum({
    pedidoId:   pedido.id,
    email:      pedido.email_cliente,
    nombre:     dir.nombre ?? "",
    apellidos:  dir.apellidos ?? "",
    total:      pedido.total,
    gastoEnvio: pedido.gastos_envio ?? 0,
    metodoPago: "bizum",
    tipoPrecio: pedido.tipo_precio ?? "b2c",
    provincia:  dir.provincia ?? "",
    ciudad:     dir.ciudad ?? "",
    lineas:     lineasEmail,
  });

  return enviado
    ? { error: null }
    : { error: "No se pudo enviar el email. Revisa la dirección del cliente e inténtalo de nuevo." };
}

// ── Eliminar pedidos pendientes o cancelados ─────────────────────────────────
export async function eliminarPedidos(ids: string[]) {
  await verificarAdmin();
  if (!ids.length) return { eliminados: 0, error: null };

  const supabase = createAdminClient();

  // Cancelar antes los pedidos no pagados: el trigger de BD restaura el stock
  // exactamente una vez en la transición pendiente* -> cancelado
  await supabase
    .from("pedidos")
    .update({ estado: "cancelado" })
    .in("id", ids)
    .in("estado", ["pendiente", "pendiente_bizum"]);

  // Solo eliminar pedidos pendientes o cancelados (no tocar pagados/en preparación/etc.)
  const { data, error } = await supabase
    .from("pedidos")
    .delete()
    .in("id", ids)
    .in("estado", ["pendiente", "pendiente_bizum", "cancelado"])
    .select("id");

  if (error) return { eliminados: 0, error: error.message };
  revalidatePath("/admin/pedidos");
  return { eliminados: data?.length ?? 0, error: null };
}

// Backward-compatible alias (deprecated)
export const eliminarPedidosPendientes = eliminarPedidos;

// ── Métricas globales de comisiones ──────────────────────────────────────────
export async function obtenerMetricas() {
  await verificarAdmin();
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("pedidos")
    .select("total, coste_proveedor, ganancia_neta, estado, created_at")
    .neq("estado", "cancelado");

  if (error || !data) return null;

  const totalFacturado  = data.reduce((a, p) => a + (p.total ?? 0), 0);
  const totalCoste      = data.reduce((a, p) => a + (p.coste_proveedor ?? 0), 0);
  const totalGanancia   = data.reduce((a, p) => a + (p.ganancia_neta ?? 0), 0);
  const pedidosPagados  = data.filter((p) => p.estado === "pagado" || p.estado === "enviado" || p.estado === "entregado").length;

  return { totalFacturado, totalCoste, totalGanancia, pedidosPagados, totalPedidos: data.length };
}
