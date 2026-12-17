import { clienteServiceRole, despacharAvisosReposicion } from "@/lib/avisos-reposicion";
import { enviarSolicitudResena, enviarRecordatorioResena, enviarRecordatorioCarrito } from "@/lib/emails-conversion";
import { crearTokenResena } from "@/lib/resena-token";

// Conversion email job, shared by the daily mirror cron and the manual
// /api/cron/emails-conversion endpoint (kept below the Vercel cron limit:
// the plan accepts two crons, so this job piggybacks on the mirror one).

const WEB = process.env.NEXT_PUBLIC_SITE_URL ?? "https://esenciadebelleza.es";
const LOTE = 20;
const HORAS_ESPERA_CARRITO = 2;
// Cadencia de reseñas según tipo de producto: los tratamientos (ampollas,
// anticaída, sérums…) necesitan semanas de uso para emitir una opinión útil.
const DIAS_ESPERA_RESENA = 7;
const DIAS_ESPERA_TRATAMIENTO = 21;
const DIAS_RECORDATORIO_RESENA = 7;
// Un pedido "enviado" pasa a "entregado" solo si nadie lo ha marcado antes.
const DIAS_ENTREGA_AUTO = 3;

export interface ResumenConversion {
  entregasAutomaticas: number;
  resenasSolicitadas: number;
  recordatoriosResena: number;
  carritosRecordados: number;
  carritosConvertidos: number;
  avisosEnviados: number;
}

type Db = ReturnType<typeof clienteServiceRole>;

const PATRON_TRATAMIENTO =
  /ampolla|serum|tratamiento|antica[ií]da|ca[ií]da|crecimiento|reconstruct|keratin|peptide|calvicie|loreal densifique|redensyl/i;

function esTratamiento(...textos: Array<string | null | undefined>): boolean {
  return textos.some((t) => t && PATRON_TRATAMIENTO.test(t));
}

// Productos del pedido con su enlace de reseña (token firmado por producto).
async function productosParaResena(
  supabase: Db,
  pedidoId: string,
  email: string
): Promise<Array<{ nombre: string; esTratamiento: boolean; urlResena: string }>> {
  const { data: lineas } = await supabase
    .from("pedidos_lineas")
    .select("nombre, variacion_id")
    .eq("pedido_id", pedidoId);

  const variacionIds = [...new Set((lineas ?? []).map((l) => l.variacion_id).filter(Boolean))] as string[];
  const { data: vars } = variacionIds.length
    ? await supabase
        .from("productos_variaciones")
        .select("id, producto_padre_id, productos_padre(slug, categoria, subcategoria, nombre)")
        .in("id", variacionIds)
    : { data: [] as unknown[] };

  const vistos = new Set<string>();
  const productos: Array<{ nombre: string; esTratamiento: boolean; urlResena: string }> = [];
  for (const v of (vars ?? []) as Array<{
    producto_padre_id: string;
    productos_padre: { slug: string; categoria: string; subcategoria: string | null; nombre: string } | null;
  }>) {
    if (vistos.has(v.producto_padre_id) || !v.productos_padre) continue;
    vistos.add(v.producto_padre_id);
    const linea = (lineas ?? []).find((l) => l.variacion_id);
    const nombre = v.productos_padre.nombre ?? linea?.nombre ?? "Tu producto";
    const token = crearTokenResena({ email, productoId: v.producto_padre_id, pedidoId });
    productos.push({
      nombre,
      esTratamiento: esTratamiento(nombre, v.productos_padre.subcategoria),
      urlResena: `${WEB}/resena/${token}`,
    });
  }
  return productos;
}

export async function ejecutarTrabajoConversion(): Promise<ResumenConversion> {
  const supabase = clienteServiceRole();
  const ahora = new Date();
  const hace3d = new Date(ahora.getTime() - DIAS_ENTREGA_AUTO * 24 * 60 * 60 * 1000).toISOString();
  const hace2h = new Date(ahora.getTime() - HORAS_ESPERA_CARRITO * 60 * 60 * 1000).toISOString();
  const hace7d = new Date(ahora.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

  // ── 0. Entrega automática: "enviado" + 3 días sin marcar → "entregado" ────
  const { data: enviados } = await supabase
    .from("pedidos")
    .select("id, enviado_at, created_at")
    .eq("estado", "enviado")
    .limit(LOTE);
  const idsEntregar = (enviados ?? [])
    .filter((p) => (p.enviado_at ?? p.created_at) <= hace3d)
    .map((p) => p.id);
  if (idsEntregar.length) {
    await supabase
      .from("pedidos")
      .update({ estado: "entregado", entregado_at: ahora.toISOString() })
      .in("id", idsEntregar);
  }

  // ── 1. Solicitudes de reseña (entregados, espera según tipo de producto) ──
  const { data: pedidos } = await supabase
    .from("pedidos")
    .select("id, email_cliente, entregado_at, created_at")
    .eq("estado", "entregado")
    .is("resena_solicitada_at", null)
    .order("created_at", { ascending: true })
    .limit(LOTE);

  let resenasSolicitadas = 0;
  for (const pedido of pedidos ?? []) {
    const productos = await productosParaResena(supabase, pedido.id, pedido.email_cliente);
    if (!productos.length) continue;

    // Un pedido con tratamientos espera su ventana de resultados; el resto,
    // unos días de uso normal. La espera se cuenta desde la entrega.
    const esperaDias = productos.some((p) => p.esTratamiento)
      ? DIAS_ESPERA_TRATAMIENTO
      : DIAS_ESPERA_RESENA;
    const desde = new Date(pedido.entregado_at ?? pedido.created_at);
    if (desde.getTime() + esperaDias * 24 * 60 * 60 * 1000 > ahora.getTime()) continue;

    try {
      await enviarSolicitudResena({
        email: pedido.email_cliente,
        pedidoRef: `#${pedido.id.slice(0, 8).toUpperCase()}`,
        productos,
      });
      await supabase.from("pedidos").update({ resena_solicitada_at: ahora.toISOString() }).eq("id", pedido.id);
      resenasSolicitadas++;
    } catch (e) {
      console.error("[emails] reseña", pedido.id, (e as Error).message);
    }
  }

  // ── 1b. Un único recordatorio a los 7 días, solo si aún no hay reseña ─────
  let recordatoriosResena = 0;
  const { data: pendientes } = await supabase
    .from("pedidos")
    .select("id, email_cliente")
    .not("resena_solicitada_at", "is", null)
    .is("resena_recordada_at", null)
    .lte("resena_solicitada_at", hace7d)
    .order("resena_solicitada_at", { ascending: true })
    .limit(LOTE);

  if ((pendientes ?? []).length) {
    const pedidoIds = (pendientes ?? []).map((p) => p.id);
    const { data: resenasHechas } = await supabase
      .from("resenas")
      .select("pedido_id")
      .in("pedido_id", pedidoIds);
    const conResena = new Set((resenasHechas ?? []).map((r) => r.pedido_id));

    for (const pedido of pendientes ?? []) {
      if (conResena.has(pedido.id)) {
        // Ya dejó su reseña: nada que recordar (se marca para no repetir).
        await supabase.from("pedidos").update({ resena_recordada_at: ahora.toISOString() }).eq("id", pedido.id);
        continue;
      }
      const productos = await productosParaResena(supabase, pedido.id, pedido.email_cliente);
      if (!productos.length) continue;
      try {
        await enviarRecordatorioResena({
          email: pedido.email_cliente,
          pedidoRef: `#${pedido.id.slice(0, 8).toUpperCase()}`,
          productos,
        });
        await supabase.from("pedidos").update({ resena_recordada_at: ahora.toISOString() }).eq("id", pedido.id);
        recordatoriosResena++;
      } catch (e) {
        console.error("[emails] recordatorio reseña", pedido.id, (e as Error).message);
      }
    }
  }

  // ── 2. Recordatorios de carrito abandonado ─────────────────────────────────
  const { data: carritos } = await supabase
    .from("carritos_abandonados")
    .select("id, email, items, created_at")
    .is("recordatorio_enviado_at", null)
    .is("converted_at", null)
    .lte("created_at", hace2h)
    .gte("created_at", hace7d)
    .order("created_at", { ascending: true })
    .limit(LOTE);

  let carritosRecordados = 0;
  let carritosConvertidos = 0;
  for (const carrito of carritos ?? []) {
    const { count } = await supabase
      .from("pedidos")
      .select("id", { count: "exact", head: true })
      .eq("email_cliente", carrito.email)
      .gte("created_at", carrito.created_at);
    if ((count ?? 0) > 0) {
      await supabase.from("carritos_abandonados").update({ converted_at: ahora.toISOString() }).eq("id", carrito.id);
      carritosConvertidos++;
      continue;
    }

    const items = (carrito.items ?? []) as Array<{ nombre: string; cantidad: number; precio: number }>;
    const total = items.reduce((acc, i) => acc + i.precio * i.cantidad, 0);
    try {
      await enviarRecordatorioCarrito({
        email: carrito.email,
        items,
        total,
        urlRecuperar: `${WEB}/recuperar-carrito/${carrito.id}`,
      });
      await supabase.from("carritos_abandonados").update({ recordatorio_enviado_at: ahora.toISOString() }).eq("id", carrito.id);
      carritosRecordados++;
    } catch (e) {
      console.error("[emails] carrito", carrito.id, (e as Error).message);
    }
  }

  // ── 3. Avisos de reposición ────────────────────────────────────────────────
  const avisosEnviados = await despacharAvisosReposicion(supabase);

  return {
    entregasAutomaticas: idsEntregar.length,
    resenasSolicitadas,
    recordatoriosResena,
    carritosRecordados,
    carritosConvertidos,
    avisosEnviados,
  };
}
