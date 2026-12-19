"use server";

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getSessionFromCookie } from "@/lib/supabase/session-helper";
import { generarNumOper, generarCamposCeca } from "@/lib/cecabank";
import { stripe } from "@/lib/stripe";
import type { LineaCarrito, LineaPack } from "@/context/CarritoContext";
import { calcularDescuentoCupon, validarYCalcular } from "@/lib/validar-pedido";

import { calcularGastoEnvio, getSuplementoContrareembolso } from "@/lib/envio";
import { registrarUsoCupon } from "@/actions/cupones";
import { enviarNotificacionPedido, enviarPendienteBizum, enviarConfirmacionCliente } from "@/lib/email";
import { MAX_UNIDADES_POR_PRODUCTO, mensajeMaxUnidades } from "@/lib/limites";

// ── Validar cantidades del carrito ────────────────────────────────────────────
function validarCantidades(lineas: LineaCarrito[]): string | null {
  for (const l of lineas) {
    if (l.cantidad > MAX_UNIDADES_POR_PRODUCTO) {
      return mensajeMaxUnidades(l.nombre, l.cantidad);
    }
    if (l.cantidad <= 0) {
      return `"${l.nombre}" tiene cantidad inválida.`;
    }
  }
  return null;
}

// ── Convertir packs a líneas de pedido (explota cada pack en sus componentes) ─
function explotarPacks(packs: LineaPack[]): {
  lineasPedido: { pack_id: string; nombre: string; sku: string; variacion_id: string | null; cantidad: number; precio_unitario: number; subtotal: number; nombre_variacion: string; imagen_url: string | null }[];
  lineasWoo:    { sku: string; cantidad: number }[];
} {
  const lineasPedido: { pack_id: string; nombre: string; sku: string; variacion_id: string | null; cantidad: number; precio_unitario: number; subtotal: number; nombre_variacion: string; imagen_url: string | null }[] = [];
  const wooMap = new Map<string, number>();

  for (const pack of packs) {
    // Una línea por pack completo en pedidos_lineas
    lineasPedido.push({
      pack_id:          pack.pack_id,
      nombre:           pack.nombre,
      sku:              `PACK-${pack.pack_id.slice(0, 8)}`,
      variacion_id:     pack.items[0]?.variacion_id ?? null,  // referencia al primer item
      cantidad:         pack.cantidad,
      precio_unitario:  pack.precio,
      subtotal:         pack.precio * pack.cantidad,
      nombre_variacion: "Pack de regalo",
      imagen_url:       pack.imagen_url,
    });

    // Para WooCommerce: cada componente × cantidad del pack
    for (const item of pack.items) {
      const totalUnidades = item.cantidad * pack.cantidad;
      wooMap.set(item.sku, (wooMap.get(item.sku) ?? 0) + totalUnidades);
    }
  }

  const lineasWoo = [...wooMap.entries()].map(([sku, cantidad]) => ({ sku, cantidad }));
  return { lineasPedido, lineasWoo };
}

// ── Iniciar pago con Cecabank ─────────────────────────────────────────────────
export async function iniciarPagoCeca(
  lineas: LineaCarrito[],
  packs: LineaPack[],
  datosEnvio: {
    email: string; nombre: string; apellidos: string; telefono: string;
    direccion: string; ciudad: string; provincia: string; codigo_postal: string;
    notas?: string;
    facturacion?: {
      empresa: string; nif_cif: string; direccion: string;
      ciudad: string; provincia: string; codigo_postal: string;
    } | null;
    cupon?: { id: string; codigo: string; descuento: number } | null;
  }
): Promise<{
  gatewayUrl: string | null;
  campos:     Record<string, string> | null;
  gastoEnvio: number;
  error:      string | null;
}> {
  if (!lineas.length && !packs.length) return { gatewayUrl: null, campos: null, gastoEnvio: 0, error: "El carrito está vacío" };

  const errCantidades = validarCantidades(lineas);
  if (errCantidades) return { gatewayUrl: null, campos: null, gastoEnvio: 0, error: errCantidades };

  const supabase   = createAdminClient();
  const sessionUser = await getSessionFromCookie();

  // ── Validar precios contra la base de datos ──
  const variacionIds = lineas.map((l) => l.variacion_id).filter(Boolean);
  if (variacionIds.length > 0) {
    const { data: dbVars } = await supabase
      .from("productos_variaciones")
      .select("id, precio_b2c, activa")
      .in("id", variacionIds);
    const varsMap = new Map((dbVars ?? []).map((v) => [v.id, v]));
    for (const l of lineas) {
      const dbVar = varsMap.get(l.variacion_id);
      if (!dbVar || !dbVar.activa) return { gatewayUrl: null, campos: null, gastoEnvio: 0, error: `"${l.nombre}" ya no está disponible.` };
      if (Math.abs(l.precio - dbVar.precio_b2c) > 0.02) return { gatewayUrl: null, campos: null, gastoEnvio: 0, error: `El precio de "${l.nombre}" ha cambiado. Actualiza la página.` };
    }
  }

  // Detectar si el usuario es profesional B2B aprobado
  let tipoPrecio: "b2c" | "b2b" = "b2c";
  if (sessionUser) {
    const { data: perfil } = await supabase
      .from("perfiles_usuario")
      .select("b2b_aprobado, tipo_cliente")
      .eq("id", sessionUser?.id)
      .single();
    if (perfil?.tipo_cliente === "b2b" && perfil?.b2b_aprobado === true) {
      tipoPrecio = "b2b";
    }
  }

  const totalProductos = lineas.reduce((acc, l) => acc + l.precio * l.cantidad, 0)
                       + packs.reduce((acc, p) => acc + p.precio * p.cantidad, 0);
  const gastoEnvio     = calcularGastoEnvio(totalProductos, datosEnvio.provincia, datosEnvio.ciudad);

  if (gastoEnvio === -1) {
    return { gatewayUrl: null, campos: null, gastoEnvio: 0, error: "Lo sentimos, no realizamos envíos a esa provincia." };
  }

  // ── Validar cupón de descuento ──
  let descuentoCupon = 0;
  let cuponId: string | null = null;
  if (datosEnvio.cupon?.id && datosEnvio.cupon?.descuento > 0) {
    const { data: cupon } = await supabase
      .from("cupones")
      .select("id, tipo, valor, activo, usos_maximos, usos_actuales, fecha_expiracion, importe_minimo")
      .eq("id", datosEnvio.cupon.id)
      .single();
    if (cupon && cupon.activo
      && (!cupon.fecha_expiracion || new Date(cupon.fecha_expiracion) >= new Date())
      && (cupon.usos_maximos === null || cupon.usos_actuales < cupon.usos_maximos)
      && totalProductos >= cupon.importe_minimo) {
      // El importe se recalcula aquí: nunca se acepta el que mande el navegador
      descuentoCupon = calcularDescuentoCupon(cupon, totalProductos);
      cuponId = cupon.id;
    }
  }

  const totalFinal = totalProductos - descuentoCupon + gastoEnvio;

  const numOper = generarNumOper();

  // Guardar pedido pendiente en Supabase
  const { data: pedido, error: errPedido } = await supabase
    .from("pedidos")
    .insert({
      usuario_id:       sessionUser?.id ?? null,
      estado:           "pendiente",
      subtotal:         totalProductos,
      descuento:        descuentoCupon,
      gastos_envio:     gastoEnvio,
      total:            totalFinal,
      tipo_precio:      tipoPrecio,
      metodo_pago:      "cecabank",
      stripe_payment_id: numOper,
      email_cliente:    datosEnvio.email,
      notas:            datosEnvio.notas ?? "",
      cupon_id:         cuponId,
      descuento_cupon:  descuentoCupon,
      direccion_envio:  {
        nombre:        datosEnvio.nombre,
        apellidos:     datosEnvio.apellidos,
        telefono:      datosEnvio.telefono,
        direccion:     datosEnvio.direccion,
        ciudad:        datosEnvio.ciudad,
        provincia:     datosEnvio.provincia,
        codigo_postal: datosEnvio.codigo_postal,
        facturacion:   datosEnvio.facturacion ?? null,
      },
    })
    .select("id")
    .single();

  if (errPedido || !pedido) {
    console.error("[iniciarPagoCeca] Error guardando pedido:", errPedido);
    return { gatewayUrl: null, campos: null, gastoEnvio, error: "Error al preparar el pedido" };
  }

  // Guardar líneas de productos individuales
  const { error: errLineasCeca } = await supabase.from("pedidos_lineas").insert(
    lineas.map((l) => ({
      pedido_id:        pedido.id,
      variacion_id:     l.variacion_id,
      sku:              l.sku,
      nombre_producto:  l.nombre,
      nombre_variacion: l.nombre_variacion,
      imagen_url:       l.imagen_url,
      precio_unitario:  l.precio,
      cantidad:         l.cantidad,
      subtotal:         l.precio * l.cantidad,
    }))
  );
  if (errLineasCeca) {
    console.error("[cecabank] Error guardando líneas:", errLineasCeca);
    await supabase.from("pedidos").delete().eq("id", pedido.id);
    return { gatewayUrl: null, campos: null, gastoEnvio, error: "No se pudieron guardar los productos. Es posible que el stock se haya agotado." };
  }

  // Guardar líneas de packs (una línea por pack completo)
  if (packs.length) {
    const { lineasPedido: packLineas } = explotarPacks(packs);
    const { error: errPacksCeca } = await supabase.from("pedidos_lineas").insert(
      packLineas.map((p) => ({
        pedido_id:        pedido.id,
        variacion_id:     p.variacion_id || null,
        sku:              p.sku,
        nombre_producto:  p.nombre,
        nombre_variacion: p.nombre_variacion,
        imagen_url:       p.imagen_url,
        precio_unitario:  p.precio_unitario,
        cantidad:         p.cantidad,
        subtotal:         p.subtotal,
      }))
    );
  }

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://esenciadebelleza.es";
  const { gatewayUrl, campos } = generarCamposCeca({
    numOper,
    importeCentimos: Math.round(totalFinal * 100),
    urlOk:  `${siteUrl}/checkout/confirmacion?num_oper=${numOper}&resultado=ok`,
    urlNok: `${siteUrl}/checkout/confirmacion?num_oper=${numOper}&resultado=ko`,
  });

  return { gatewayUrl, campos, gastoEnvio, error: null };
}

// ── Consulta de estado del pago Cecabank (SOLO LECTURA) ──────────────────────
// La transición a "pagado" únicamente la realiza la notificación firmada del
// banco (lib/ceca-confirmar.ts vía /api/ceca/notificacion, con comprobación de
// importe). Esta action solo consulta el resultado: un cliente jamás puede
// marcar su pedido como pagado.
export async function confirmarPedidoCeca(
  numOper: string
): Promise<{ ok: boolean; wc_order_id?: number; email?: string; pedidoId?: string }> {
  const supabase = createAdminClient();

  const { data: pedido } = await supabase
    .from("pedidos")
    .select("id, estado, email_cliente")
    .eq("stripe_payment_id", numOper)
    .single();

  if (!pedido || pedido.estado !== "pagado") return { ok: false };
  return { ok: true, email: pedido.email_cliente, pedidoId: pedido.id };
}

// ── Crear pedido en WooCommerce ───────────────────────────────────────────────

export async function iniciarPagoWooCommerce(
  lineas: LineaCarrito[],
  datosEnvio: {
    email: string; nombre: string; apellidos: string; telefono: string;
    direccion: string; ciudad: string; provincia: string; codigo_postal: string;
    notas?: string;
    cupon?: { id: string; codigo: string; descuento: number } | null;
  }
): Promise<{ pagoUrl: string | null; pedidoId: string | null; gastoEnvio: number; error: string | null }> {
  if (!lineas.length) return { pagoUrl: null, pedidoId: null, gastoEnvio: 0, error: "El carrito está vacío" };

  const errCantidadesWoo = validarCantidades(lineas);
  if (errCantidadesWoo) return { pagoUrl: null, pedidoId: null, gastoEnvio: 0, error: errCantidadesWoo };

  const supabase   = createAdminClient();
  const sessionUser = await getSessionFromCookie();

  // ── Validar precios contra la base de datos ──
  const variacionIds = lineas.map((l) => l.variacion_id).filter(Boolean);
  if (variacionIds.length > 0) {
    const { data: dbVars } = await supabase
      .from("productos_variaciones")
      .select("id, precio_b2c, activa")
      .in("id", variacionIds);
    const varsMap = new Map((dbVars ?? []).map((v) => [v.id, v]));
    for (const l of lineas) {
      const dbVar = varsMap.get(l.variacion_id);
      if (!dbVar || !dbVar.activa) return { pagoUrl: null, pedidoId: null, gastoEnvio: 0, error: `"${l.nombre}" ya no está disponible.` };
      if (Math.abs(l.precio - dbVar.precio_b2c) > 0.02) return { pagoUrl: null, pedidoId: null, gastoEnvio: 0, error: `El precio de "${l.nombre}" ha cambiado. Actualiza la página.` };
    }
  }

  let tipoPrecio: "b2c" | "b2b" = "b2c";
  if (sessionUser) {
    const { data: perfil } = await supabase
      .from("perfiles_usuario")
      .select("b2b_aprobado, tipo_cliente").eq("id", sessionUser?.id).single();
    if (perfil?.tipo_cliente === "b2b" && perfil?.b2b_aprobado === true) tipoPrecio = "b2b";
  }

  const totalProductos = lineas.reduce((acc, l) => acc + l.precio * l.cantidad, 0);
  const gastoEnvio     = calcularGastoEnvio(totalProductos, datosEnvio.provincia, datosEnvio.ciudad);
  if (gastoEnvio === -1) return { pagoUrl: null, pedidoId: null, gastoEnvio: 0, error: "No realizamos envíos a esa provincia." };

  // ── Validar cupón de descuento ──
  let descuentoCupon = 0;
  let cuponId: string | null = null;
  if (datosEnvio.cupon?.id && datosEnvio.cupon?.descuento > 0) {
    const { data: cupon } = await supabase
      .from("cupones")
      .select("id, tipo, valor, activo, usos_maximos, usos_actuales, fecha_expiracion, importe_minimo")
      .eq("id", datosEnvio.cupon.id)
      .single();
    if (cupon && cupon.activo
      && (!cupon.fecha_expiracion || new Date(cupon.fecha_expiracion) >= new Date())
      && (cupon.usos_maximos === null || cupon.usos_actuales < cupon.usos_maximos)
      && totalProductos >= cupon.importe_minimo) {
      // El importe se recalcula aquí: nunca se acepta el que mande el navegador
      descuentoCupon = calcularDescuentoCupon(cupon, totalProductos);
      cuponId = cupon.id;
    }
  }

  const totalFinal = totalProductos - descuentoCupon + gastoEnvio;

  // 1. Guardar pedido pendiente en Supabase
  const { data: pedido, error: errPedido } = await supabase
    .from("pedidos")
    .insert({
      usuario_id:       sessionUser?.id ?? null,
      estado:           "pendiente",
      subtotal:         totalProductos,
      descuento:        descuentoCupon,
      gastos_envio:     gastoEnvio,
      total:            totalFinal,
      tipo_precio:      tipoPrecio,
      metodo_pago:      "woocommerce",
      email_cliente:    datosEnvio.email,
      notas:            datosEnvio.notas ?? "",
      cupon_id:         cuponId,
      descuento_cupon:  descuentoCupon,
      direccion_envio:  {
        nombre: datosEnvio.nombre, apellidos: datosEnvio.apellidos,
        telefono: datosEnvio.telefono, direccion: datosEnvio.direccion,
        ciudad: datosEnvio.ciudad, provincia: datosEnvio.provincia,
        codigo_postal: datosEnvio.codigo_postal,
      },
    })
    .select("id")
    .single();

  if (errPedido || !pedido) {
    return { pagoUrl: null, pedidoId: null, gastoEnvio, error: "Error al preparar el pedido" };
  }

  // Guardar líneas
  const { error: errLineasWoo } = await supabase.from("pedidos_lineas").insert(
    lineas.map((l) => ({
      pedido_id: pedido.id, variacion_id: l.variacion_id,
      sku: l.sku, nombre_producto: l.nombre, nombre_variacion: l.nombre_variacion,
      imagen_url: l.imagen_url, precio_unitario: l.precio,
      cantidad: l.cantidad, subtotal: l.precio * l.cantidad,
    }))
  );
  if (errLineasWoo) {
    console.error("[woo] Error guardando líneas:", errLineasWoo);
    await supabase.from("pedidos").delete().eq("id", pedido.id);
    return { pagoUrl: null, pedidoId: null, gastoEnvio, error: "No se pudieron guardar los productos. Es posible que el stock se haya agotado." };
  }

  // 2. Crear pedido en WooCommerce como PENDING (no pagado)
  const WOO_URL = process.env.WOO_URL!;
  const CK      = process.env.WOO_CONSUMER_KEY!;
  const CS      = process.env.WOO_CONSUMER_SECRET!;
  const auth    = Buffer.from(`${CK}:${CS}`).toString("base64");
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://esenciadebelleza.es";

  const wcBody = {
    payment_method:       "",
    payment_method_title: "",
    set_paid:             false,
    status:               "pending",
    billing: {
      first_name: datosEnvio.nombre, last_name: datosEnvio.apellidos,
      address_1: datosEnvio.direccion, city: datosEnvio.ciudad,
      state: datosEnvio.provincia, postcode: datosEnvio.codigo_postal,
      country: "ES", email: datosEnvio.email, phone: datosEnvio.telefono,
    },
    shipping: {
      first_name: datosEnvio.nombre, last_name: datosEnvio.apellidos,
      address_1: datosEnvio.direccion, city: datosEnvio.ciudad,
      state: datosEnvio.provincia, postcode: datosEnvio.codigo_postal,
      country: "ES",
    },
    line_items: lineas.map((l) => ({ sku: l.sku, quantity: l.cantidad })),
    shipping_lines: gastoEnvio > 0 ? [{
      method_id: "flat_rate", method_title: "Envío estándar",
      total: gastoEnvio.toFixed(2),
    }] : [],
    meta_data: [
      { key: "_origen_tienda", value: "esenciadebelleza.es" },
      { key: "_esencia_pedido_id", value: pedido.id },
    ],
    customer_note: datosEnvio.notas ?? "",
  };

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000); // 8s timeout for Vercel Hobby

    const res = await fetch(`${WOO_URL}/wp-json/wc/v3/orders`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
        "User-Agent": "EsenciaBelleza/1.0",
      },
      body: JSON.stringify(wcBody),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) {
      const texto = await res.text();
      console.error("[iniciarPagoWoo] WC error:", res.status, texto);
      return { pagoUrl: null, pedidoId: pedido.id, gastoEnvio, error: `WooCommerce error ${res.status}` };
    }

    const wcOrder = await res.json() as { id: number; order_key: string };

    // Actualizar pedido en Supabase con el WC order ID
    await supabase.from("pedidos")
      .update({ stripe_payment_id: String(wcOrder.id) })
      .eq("id", pedido.id);

    // 3. URL de pago de WooCommerce (pay-for-order page)
    const pagoUrl = `${WOO_URL}/checkout/order-pay/${wcOrder.id}/?pay_for_order=true&key=${wcOrder.order_key}`;

    return { pagoUrl, pedidoId: pedido.id, gastoEnvio, error: null };
  } catch (err) {
    console.error("[iniciarPagoWoo] Excepción:", err);
    const msg = err instanceof Error && err.name === 'AbortError'
      ? "WooCommerce tardó demasiado en responder. Intentá de nuevo."
      : "No se pudo conectar con WooCommerce";
    return { pagoUrl: null, pedidoId: pedido?.id ?? null, gastoEnvio, error: msg };
  }
}

// ── Crear pedido en WooCommerce ───────────────────────────────────────────────

export async function crearPedidoWooCommerce(params: {
  email:          string;
  nombre:         string;
  apellidos:      string;
  telefono:       string;
  direccion:      string;
  ciudad:         string;
  provincia:      string;
  codigo_postal:  string;
  lineas:         { sku: string; cantidad: number }[];
  ceca_num_oper?: string;
  notas?:         string;
  gasto_envio?:   number;
  metodo_pago?:   string;   // "contrarembolso" → cod
  set_paid?:      boolean;  // false para contrarembolso
  status?:        string;   // "on-hold" para contrarembolso
}): Promise<{ wc_order_id: number | null; error: string | null }> {
  const {
    email, nombre, apellidos, telefono,
    direccion, ciudad, provincia, codigo_postal,
    lineas, ceca_num_oper, notas, gasto_envio = 0,
    metodo_pago, set_paid = true, status = "processing",
  } = params;

  const WOO_URL = process.env.WOO_URL!;
  const CK      = process.env.WOO_CONSUMER_KEY!;
  const CS      = process.env.WOO_CONSUMER_SECRET!;
  const auth    = Buffer.from(`${CK}:${CS}`).toString("base64");

  const body = {
    payment_method:       metodo_pago === "contrarembolso" ? "cod" : "cecabank_gateway",
    payment_method_title: metodo_pago === "contrarembolso" ? "Contra reembolso" : "Tarjeta",
    set_paid,
    status,
    billing: {
      first_name: nombre, last_name: apellidos,
      address_1: direccion, city: ciudad,
      state: provincia, postcode: codigo_postal,
      country: "ES", email, phone: telefono,
    },
    shipping: {
      first_name: nombre, last_name: apellidos,
      address_1: direccion, city: ciudad,
      state: provincia, postcode: codigo_postal,
      country: "ES",
    },
    line_items: lineas.map((l) => ({ sku: l.sku, quantity: l.cantidad })),
    shipping_lines: gasto_envio > 0 ? [{
      method_id: "flat_rate", method_title: "Envío estándar",
      total: gasto_envio.toFixed(2),
    }] : [],
    meta_data: [
      { key: "_ceca_num_operacion", value: ceca_num_oper ?? "" },
      { key: "_origen_tienda",      value: "esenciadebelleza.es" },
    ],
    customer_note: notas ?? "",
  };

  try {
    const res = await fetch(`${WOO_URL}/wp-json/wc/v3/orders`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
        "User-Agent": "EsenciaBelleza/1.0",
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const texto = await res.text();
      console.error("[WC Order] Error:", res.status, texto);
      return { wc_order_id: null, error: `WooCommerce error ${res.status}` };
    }
    const data = await res.json() as { id: number };
    return { wc_order_id: data.id, error: null };
  } catch (err) {
    console.error("[WC Order] Excepción:", err);
    return { wc_order_id: null, error: "No se pudo conectar con WooCommerce" };
  }
}

// ── Iniciar pago con Stripe Checkout ─────────────────────────────────────────
export async function iniciarPagoStripe(
  lineas: LineaCarrito[],
  packs: LineaPack[],
  datosEnvio: {
    email: string; nombre: string; apellidos: string; telefono: string;
    direccion: string; ciudad: string; provincia: string; codigo_postal: string;
    notas?: string;
    cupon?: { id: string; codigo: string; descuento: number } | null;
  }
): Promise<{ url: string | null; error: string | null }> {
  if (!lineas.length && !packs.length) return { url: null, error: "El carrito está vacío" };

  const errCantidadesStripe = validarCantidades(lineas);
  if (errCantidadesStripe) return { url: null, error: errCantidadesStripe };

  const supabase   = createAdminClient();
  const sessionUser = await getSessionFromCookie();

  // ── Validar precios contra la base de datos (anti-precio-incorrecto) ──
  const variacionIds = lineas.map((l) => l.variacion_id).filter(Boolean);
  if (variacionIds.length > 0) {
    const { data: dbVars } = await supabase
      .from("productos_variaciones")
      .select("id, precio_b2c, precio_b2b, activa")
      .in("id", variacionIds);
    const varsMap = new Map((dbVars ?? []).map((v) => [v.id, v]));
    for (const l of lineas) {
      const dbVar = varsMap.get(l.variacion_id);
      if (!dbVar || !dbVar.activa) {
        return { url: null, error: `"${l.nombre}" ya no está disponible.` };
      }
      const precioEsperado = dbVar.precio_b2c;
      if (Math.abs(l.precio - precioEsperado) > 0.02) {
        return { url: null, error: `El precio de "${l.nombre}" ha cambiado. Actualiza la página e inténtalo de nuevo.` };
      }
    }
  }

  const totalProductos = lineas.reduce((acc, l) => acc + l.precio * l.cantidad, 0)
                       + packs.reduce((acc, p) => acc + p.precio * p.cantidad, 0);
  const gastoEnvio     = calcularGastoEnvio(totalProductos, datosEnvio.provincia, datosEnvio.ciudad);
  if (gastoEnvio === -1) return { url: null, error: "No realizamos envíos a esa provincia." };

  // ── Validar cupón de descuento ──
  let descuentoCupon = 0;
  let cuponId: string | null = null;
  if (datosEnvio.cupon?.id && datosEnvio.cupon?.descuento > 0) {
    const { data: cupon } = await supabase
      .from("cupones")
      .select("id, tipo, valor, activo, usos_maximos, usos_actuales, fecha_expiracion, importe_minimo")
      .eq("id", datosEnvio.cupon.id)
      .single();
    if (cupon && cupon.activo
      && (!cupon.fecha_expiracion || new Date(cupon.fecha_expiracion) >= new Date())
      && (cupon.usos_maximos === null || cupon.usos_actuales < cupon.usos_maximos)
      && totalProductos >= cupon.importe_minimo) {
      // El importe se recalcula aquí: nunca se acepta el que mande el navegador
      descuentoCupon = calcularDescuentoCupon(cupon, totalProductos);
      cuponId = cupon.id;
    }
  }

  const totalFinal = totalProductos - descuentoCupon + gastoEnvio;
  const siteUrl    = process.env.NEXT_PUBLIC_SITE_URL ?? "https://esenciadebelleza.es";

  // Detectar perfil B2B (igual que en Ceca/PayPal)
  let tipoPrecioStripe: "b2c" | "b2b" = "b2c";
  if (sessionUser) {
    const { data: perfil } = await supabase
      .from("perfiles_usuario")
      .select("b2b_aprobado, tipo_cliente")
      .eq("id", sessionUser?.id)
      .single();
    if (perfil?.tipo_cliente === "b2b" && perfil?.b2b_aprobado === true) tipoPrecioStripe = "b2b";
  }

  // Guardar pedido pendiente
  const { data: pedido } = await supabase.from("pedidos").insert({
    usuario_id:      sessionUser?.id ?? null,
    estado:          "pendiente",
    subtotal:        totalProductos,
    descuento:       descuentoCupon,
    gastos_envio:    gastoEnvio,
    total:           totalFinal,
    tipo_precio:     tipoPrecioStripe,
    metodo_pago:     "stripe",
    email_cliente:   datosEnvio.email,
    notas:           datosEnvio.notas ?? "",
    cupon_id:        cuponId,
    descuento_cupon: descuentoCupon,
    direccion_envio: {
      nombre: datosEnvio.nombre, apellidos: datosEnvio.apellidos,
      telefono: datosEnvio.telefono, direccion: datosEnvio.direccion,
      ciudad: datosEnvio.ciudad, provincia: datosEnvio.provincia,
      codigo_postal: datosEnvio.codigo_postal,
    },
  }).select("id").single();

  if (pedido) {
    const { error: errLineas } = await supabase.from("pedidos_lineas").insert(
      lineas.map((l) => ({
        pedido_id: pedido.id, variacion_id: l.variacion_id,
        sku: l.sku, nombre_producto: l.nombre, nombre_variacion: l.nombre_variacion,
        imagen_url: l.imagen_url, precio_unitario: l.precio,
        cantidad: l.cantidad, subtotal: l.precio * l.cantidad,
      }))
    );
    if (errLineas) {
      console.error("[stripe] Error guardando líneas:", errLineas);
      await supabase.from("pedidos").delete().eq("id", pedido.id);
      return { url: null, error: "No se pudieron guardar los productos. Es posible que el stock se haya agotado." };
    }

    // Guardar líneas de packs
    if (packs.length) {
      const { lineasPedido: packLineas } = explotarPacks(packs);
      const { error: errPacks } = await supabase.from("pedidos_lineas").insert(
        packLineas.map((p) => ({
          pedido_id: pedido.id, variacion_id: p.variacion_id || null,
          sku: p.sku, nombre_producto: p.nombre, nombre_variacion: p.nombre_variacion,
          imagen_url: p.imagen_url, precio_unitario: p.precio_unitario,
          cantidad: p.cantidad, subtotal: p.subtotal,
        }))
      );
      if (errPacks) {
        console.error("[stripe] Error guardando packs:", errPacks);
      }
    }
  }

  // Crear sesión de Stripe Checkout con todos los métodos disponibles en España
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const session = await (stripe.checkout.sessions.create as any)({
    mode:           "payment",
    customer_email: datosEnvio.email,
    locale:         "es",
    automatic_payment_methods: { enabled: true },
    billing_address_collection: "auto",
    line_items: [
      ...lineas.map((l) => ({
        price_data: {
          currency:     "eur",
          product_data: {
            name:   l.nombre_variacion ? `${l.nombre} — ${l.nombre_variacion}` : l.nombre,
            images: l.imagen_url ? [l.imagen_url] : [],
          },
          unit_amount: Math.round(l.precio * 100),
        },
        quantity: l.cantidad,
      })),
      ...(descuentoCupon > 0 ? [{
        price_data: {
          currency:     "eur",
          product_data: { name: `Cupón ${datosEnvio.cupon?.codigo ?? ""}` },
          unit_amount:  -Math.round(descuentoCupon * 100),
        },
        quantity: 1,
      }] : []),
      ...(gastoEnvio > 0 ? [{
        price_data: {
          currency:     "eur",
          product_data: { name: "Gastos de envío" },
          unit_amount:  Math.round(gastoEnvio * 100),
        },
        quantity: 1,
      }] : []),
    ],
    success_url: `${siteUrl}/checkout/confirmacion?session_id={CHECKOUT_SESSION_ID}&resultado=ok`,
    cancel_url:  `${siteUrl}/checkout`,
    metadata: {
      pedido_id:     pedido?.id ?? "",
      nombre_cliente: `${datosEnvio.nombre} ${datosEnvio.apellidos}`,
      cupon_id:      cuponId ?? "",
      descuento_cupon: String(descuentoCupon),
    },
  });

  // Guardar el ID de sesión de Stripe en el pedido
  if (pedido && session.id) {
    await supabase.from("pedidos").update({ stripe_payment_id: session.id }).eq("id", pedido.id);
  }

  return { url: session.url, error: null };
}

// ── Confirmar pago de Stripe verificando con API ────────────────────────────
export async function confirmarPedidoStripe(
  sessionId: string
): Promise<{ ok: boolean; wc_order_id?: number; email?: string; pedidoId?: string }> {
  const supabase = createAdminClient();

  // Obtener el pedido que corresponde a esta sesión
  const { data: pedido } = await supabase
    .from("pedidos")
    .select("id, email_cliente, direccion_envio, gastos_envio, total, tipo_precio, estado, cupon_id, descuento_cupon, usuario_id")
    .eq("stripe_payment_id", sessionId)
    .single();

  if (!pedido) return { ok: false };
  if (pedido.estado === "pagado") return { ok: true, pedidoId: pedido.id, email: pedido.email_cliente };

  // Verificar la sesión con Stripe API
  const session = await stripe.checkout.sessions.retrieve(sessionId);

  // "no_payment_required": cupón del 100% (sesión completada sin cobro)
  if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
    return { ok: false };
  }

  // UPDATE atómico: solo actualiza si sigue pendiente (evita race condition)
  const { data: updated640 } = await supabase
    .from("pedidos")
    .update({ estado: "pagado" })
    .eq("stripe_payment_id", sessionId)
    .eq("estado", "pendiente")
    .select("id");

  if (!updated640 || updated640.length === 0) return { ok: true, pedidoId: pedido.id, email: pedido.email_cliente };

  // Obtener líneas para email y WooCommerce
  const { data: lineas } = await supabase
    .from("pedidos_lineas")
    .select("sku, cantidad, precio_unitario, nombre_producto, nombre_variacion")
    .eq("pedido_id", pedido.id);

  const dir = pedido.direccion_envio as Record<string, string>;

  // Enviar notificación al admin y confirmación al cliente
  // Registrar uso de cupón si aplica
  if (pedido.cupon_id && pedido.descuento_cupon > 0) {
    await registrarUsoCupon(pedido.cupon_id, pedido.id, pedido.usuario_id, pedido.descuento_cupon);
  }

  // Emails — admin + cliente (solo quien gana la transición a 'pagado' llega
  // aquí, así que no se duplican con el webhook)
  const emailPayload = {
    pedidoId:   pedido.id,
    email:      pedido.email_cliente,
    nombre:     dir.nombre    ?? "",
    apellidos:  dir.apellidos ?? "",
    total:      pedido.total,
    gastoEnvio: pedido.gastos_envio,
    metodoPago: "Stripe",
    tipoPrecio: pedido.tipo_precio,
    provincia:  dir.provincia ?? "",
    ciudad:     dir.ciudad    ?? "",
    lineas: (lineas ?? []).map((l) => ({
      nombre:           l.nombre_producto,
      nombre_variacion: l.nombre_variacion,
      cantidad:         l.cantidad,
      precio:           l.precio_unitario,
    })),
  };
  await enviarNotificacionPedido(emailPayload);
  await enviarConfirmacionCliente(emailPayload);

  return { ok: true, email: pedido.email_cliente, pedidoId: pedido.id };
}

// ── Crear pedido contra reembolso ──────────────────────────────────────────
export async function crearPedidoContrarembolso(
  lineas: LineaCarrito[],
  packs: LineaPack[],
  datosEnvio: {
    email: string; nombre: string; apellidos: string; telefono: string;
    direccion: string; ciudad: string; provincia: string; codigo_postal: string;
    notas?: string;
    facturacion?: {
      empresa: string; nif_cif: string; direccion: string;
      ciudad: string; provincia: string; codigo_postal: string;
    } | null;
    cupon?: { id: string; codigo: string; descuento: number } | null;
  }
): Promise<{ ok: boolean; pedidoId?: string; error?: string }> {
  if (!lineas.length && !packs.length) return { ok: false, error: "El carrito está vacío" };

  const errCantidadesCR = validarCantidades(lineas);
  if (errCantidadesCR) return { ok: false, error: errCantidadesCR };

  const supabase   = createAdminClient();
  const sessionUser = await getSessionFromCookie();

  let tipoPrecio: "b2c" | "b2b" = "b2c";
  let descuentoB2b = 0;
  if (sessionUser) {
    const { data: perfil } = await supabase
      .from("perfiles_usuario")
      .select("b2b_aprobado, tipo_cliente, descuento_b2b")
      .eq("id", sessionUser?.id)
      .single();
    if (perfil?.tipo_cliente === "b2b" && perfil?.b2b_aprobado === true) {
      tipoPrecio = "b2b";
      descuentoB2b = perfil?.descuento_b2b ?? 0;
    }
  }

  // Precios, packs y descuento validados/recalculados contra la BD
  const calc = await validarYCalcular({ lineas, packs, cupon: datosEnvio.cupon ?? null, tipoPrecio, descuentoB2b });
  if (!calc.ok) return { ok: false, error: calc.error };

  const totalProductos = calc.subtotal;
  const gastoEnvioBase = calcularGastoEnvio(totalProductos, datosEnvio.provincia, datosEnvio.ciudad);

  if (gastoEnvioBase === -1) return { ok: false, error: "No realizamos envíos a esa provincia." };

  const gastoEnvio = gastoEnvioBase + getSuplementoContrareembolso(totalProductos);
  const descuentoCupon = calc.descuento;
  const totalFinal = totalProductos - descuentoCupon + gastoEnvio;

  // 1. Guardar pedido en Supabase
  const { data: pedido, error: errPedido } = await supabase
    .from("pedidos")
    .insert({
      usuario_id:       sessionUser?.id ?? null,
      estado:           "pendiente",
      subtotal:         totalProductos,
      descuento:        descuentoCupon,
      gastos_envio:     gastoEnvio,
      total:            totalFinal,
      tipo_precio:      tipoPrecio,
      metodo_pago:      "contrarembolso",
      email_cliente:    datosEnvio.email,
      notas:            datosEnvio.notas ?? "",
      direccion_envio:  datosEnvio as unknown as Record<string, unknown>,
      cupon_id:         calc.cuponId,
      descuento_cupon:  descuentoCupon,
    })
    .select("id")
    .single();

  if (errPedido || !pedido) {
    console.error("[contrarembolso] Error:", errPedido);
    return { ok: false, error: "No se pudo guardar el pedido." };
  }

  // 2. Guardar líneas
  const { lineasPedido } = explotarPacks(packs);

  const lineasToInsert = [
    ...lineas.map((l) => ({
      pedido_id: pedido.id, variacion_id: l.variacion_id, sku: l.sku,
      nombre_producto: l.nombre, nombre_variacion: l.nombre_variacion,
      cantidad: l.cantidad, precio_unitario: l.precio,
      subtotal: l.precio * l.cantidad, imagen_url: l.imagen_url,
    })),
    ...lineasPedido.map((lp) => ({
      pedido_id: pedido.id, variacion_id: lp.variacion_id, sku: lp.sku,
      nombre_producto: lp.nombre, nombre_variacion: lp.nombre_variacion,
      cantidad: lp.cantidad, precio_unitario: lp.precio_unitario,
      subtotal: lp.subtotal, imagen_url: lp.imagen_url,
    })),
  ];
  const { error: errLineasCR } = await supabase.from("pedidos_lineas").insert(lineasToInsert);
  if (errLineasCR) {
    console.error("[contrarembolso] Error guardando líneas:", errLineasCR);
    await supabase.from("pedidos").delete().eq("id", pedido.id);
    return { ok: false, error: "No se pudieron guardar los productos. Es posible que el stock se haya agotado." };
  }

  // 3. NO crear en WooCommerce aquí — el admin usará "Lanzar pedido" cuando revise el pedido
  //    Esto sigue el mismo flujo que Stripe/Cecabank: pedido en Supabase → admin revisa → envía a depeluqueria

  // 4. Emails — admin + cliente (confirmación: se paga contra reembolso al recibir)
  if (datosEnvio.cupon?.id && descuentoCupon > 0) {
    await registrarUsoCupon(datosEnvio.cupon.id, pedido.id, sessionUser?.id ?? null, descuentoCupon);
  }

  const lineasEmail = [
    ...lineas.map((l) => ({
      nombre: l.nombre, nombre_variacion: l.nombre_variacion,
      cantidad: l.cantidad, precio: l.precio,
    })),
    ...lineasPedido.map((lp) => ({
      nombre: lp.nombre, nombre_variacion: lp.nombre_variacion,
      cantidad: lp.cantidad, precio: lp.precio_unitario,
    })),
  ];

  const emailData = {
    pedidoId: pedido.id, email: datosEnvio.email,
    nombre: datosEnvio.nombre, apellidos: datosEnvio.apellidos,
    total: totalFinal, gastoEnvio, descuento: descuentoCupon || undefined,
    codigoCupon: datosEnvio.cupon?.codigo, metodoPago: "Contra reembolso",
    tipoPrecio, provincia: datosEnvio.provincia,
    ciudad: datosEnvio.ciudad, lineas: lineasEmail,
  };

  // En serie: el SMTP de DonDominio rechaza conexiones concurrentes y el fallo
  // se tragaba sin dejar rastro (no llegaba la notificación al admin)
  await enviarNotificacionPedido({
    ...emailData,
    metodoPago: "Contra reembolso · confirmado por el cliente",
  });
  await enviarConfirmacionCliente(emailData);

  return { ok: true, pedidoId: pedido.id };
}

// ── Crear pedido por Bizum ────────────────────────────────────────────────────
export async function crearPedidoBizum(
  lineas: LineaCarrito[],
  packs: LineaPack[],
  datosEnvio: {
    email: string; nombre: string; apellidos: string; telefono: string;
    direccion: string; ciudad: string; provincia: string; codigo_postal: string;
    notas?: string;
    facturacion?: {
      empresa: string; nif_cif: string; direccion: string;
      ciudad: string; provincia: string; codigo_postal: string;
    } | null;
    cupon?: { id: string; codigo: string; descuento: number } | null;
  }
): Promise<{ ok: boolean; pedidoId?: string; error?: string; total?: number; emailEnviado?: boolean }> {
  if (!lineas.length && !packs.length) return { ok: false, error: "El carrito está vacío" };

  const errCantidadesBizum = validarCantidades(lineas);
  if (errCantidadesBizum) return { ok: false, error: errCantidadesBizum };

  const supabase   = createAdminClient();
  const sessionUser = await getSessionFromCookie();

  let tipoPrecio: "b2c" | "b2b" = "b2c";
  let descuentoB2b = 0;
  if (sessionUser) {
    const { data: perfil } = await supabase
      .from("perfiles_usuario")
      .select("b2b_aprobado, tipo_cliente, descuento_b2b")
      .eq("id", sessionUser?.id)
      .single();
    if (perfil?.tipo_cliente === "b2b" && perfil?.b2b_aprobado === true) {
      tipoPrecio = "b2b";
      descuentoB2b = perfil?.descuento_b2b ?? 0;
    }
  }

  // Precios, packs y descuento validados/recalculados contra la BD
  const calc = await validarYCalcular({ lineas, packs, cupon: datosEnvio.cupon ?? null, tipoPrecio, descuentoB2b });
  if (!calc.ok) return { ok: false, error: calc.error };

  const totalProductos = calc.subtotal;
  const gastoEnvio = calcularGastoEnvio(totalProductos, datosEnvio.provincia, datosEnvio.ciudad);

  if (gastoEnvio === -1) return { ok: false, error: "No realizamos envíos a esa provincia." };

  const descuentoCupon = calc.descuento;
  const totalFinal = totalProductos - descuentoCupon + gastoEnvio;

  // 1. Guardar pedido en Supabase
  const { data: pedido, error: errPedido } = await supabase
    .from("pedidos")
    .insert({
      usuario_id:       sessionUser?.id ?? null,
      estado:           "pendiente_bizum",
      subtotal:         totalProductos,
      descuento:        descuentoCupon,
      gastos_envio:     gastoEnvio,
      total:            totalFinal,
      tipo_precio:      tipoPrecio,
      metodo_pago:      "bizum",
      email_cliente:    datosEnvio.email,
      notas:            datosEnvio.notas ?? "",
      direccion_envio:  datosEnvio as unknown as Record<string, unknown>,
      cupon_id:         calc.cuponId,
      descuento_cupon:  descuentoCupon,
    })
    .select("id")
    .single();

  if (errPedido || !pedido) {
    console.error("[bizum] Error:", errPedido);
    return { ok: false, error: "No se pudo guardar el pedido." };
  }

  // 2. Guardar líneas
  const { lineasPedido: lineasBizum } = explotarPacks(packs);

  const lineasBizumInsert = [
    ...lineas.map((l) => ({
      pedido_id: pedido.id, variacion_id: l.variacion_id, sku: l.sku,
      nombre_producto: l.nombre, nombre_variacion: l.nombre_variacion,
      cantidad: l.cantidad, precio_unitario: l.precio,
      subtotal: l.precio * l.cantidad, imagen_url: l.imagen_url,
    })),
    ...lineasBizum.map((lp) => ({
      pedido_id: pedido.id, variacion_id: lp.variacion_id, sku: lp.sku,
      nombre_producto: lp.nombre, nombre_variacion: lp.nombre_variacion,
      cantidad: lp.cantidad, precio_unitario: lp.precio_unitario,
      subtotal: lp.subtotal, imagen_url: lp.imagen_url,
    })),
  ];
  const { error: errLineasBizum } = await supabase.from("pedidos_lineas").insert(lineasBizumInsert);
  if (errLineasBizum) {
    console.error("[bizum] Error guardando líneas:", errLineasBizum);
    await supabase.from("pedidos").delete().eq("id", pedido.id);
    return { ok: false, error: "No se pudieron guardar los productos. Es posible que el stock se haya agotado." };
  }

  // 3. Emails — admin + cliente (aviso pendiente Bizum)
  if (datosEnvio.cupon?.id && descuentoCupon > 0) {
    await registrarUsoCupon(datosEnvio.cupon.id, pedido.id, sessionUser?.id ?? null, descuentoCupon);
  }

  const lineasEmail = [
    ...lineas.map((l) => ({
      nombre: l.nombre, nombre_variacion: l.nombre_variacion,
      cantidad: l.cantidad, precio: l.precio,
    })),
    ...lineasBizum.map((lp) => ({
      nombre: lp.nombre, nombre_variacion: lp.nombre_variacion,
      cantidad: lp.cantidad, precio: lp.precio_unitario,
    })),
  ];

  const emailData = {
    pedidoId: pedido.id, email: datosEnvio.email,
    nombre: datosEnvio.nombre, apellidos: datosEnvio.apellidos,
    total: totalFinal, gastoEnvio, descuento: descuentoCupon || undefined,
    codigoCupon: datosEnvio.cupon?.codigo, metodoPago: "bizum",
    tipoPrecio, provincia: datosEnvio.provincia,
    ciudad: datosEnvio.ciudad, lineas: lineasEmail,
  };

  // En serie: mismo motivo que en contra reembolso. Primero el correo crítico
  // del cliente (instrucciones de pago) y después el aviso interno.
  const emailEnviado = await enviarPendienteBizum(emailData);
  await enviarNotificacionPedido(emailData);

  return { ok: true, pedidoId: pedido.id, total: totalFinal, emailEnviado };
}
