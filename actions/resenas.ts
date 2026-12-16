"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { crearTokenResena } from "@/lib/resena-token";
import type { Resena, ResenaAggregate } from "@/types/producto";

const WEB = process.env.NEXT_PUBLIC_SITE_URL ?? "https://esenciadebelleza.es";

// ─── Crear reseña (usuario autenticado) ──────────────────────────────────────
export async function crearResena(formData: FormData) {
  // Honeypot antispam: los bots rellenan el campo oculto "web"
  if (formData.get("web")) return { ok: true };

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  const producto_id  = formData.get("producto_id")  as string;
  const autor_nombre = formData.get("autor_nombre")  as string;
  const valoracion   = Number(formData.get("valoracion"));
  const titulo       = (formData.get("titulo") as string).trim() || null;
  const cuerpo       = (formData.get("cuerpo")  as string).trim();

  if (!producto_id || !autor_nombre || !cuerpo || valoracion < 1 || valoracion > 5) {
    return { error: "Datos incompletos. Revisa el formulario." };
  }

  if (user) {
    // Comprobar que el usuario no haya reseñado ya este producto
    const { data: existente } = await supabase
      .from("resenas")
      .select("id")
      .eq("producto_id", producto_id)
      .eq("user_id", user.id)
      .maybeSingle();

    if (existente) return { error: "Ya has dejado una reseña para este producto." };
  }

  // Invitados sin sesión: se guardan con service_role (la RLS no admite
  // escritura anónima). Todas las reseñas pasan por moderación igualmente.
  const db = user ? supabase : createAdminClient();
  const { error } = await db.from("resenas").insert({
    producto_id,
    user_id: user?.id ?? null,
    autor_nombre: autor_nombre.slice(0, 80),
    valoracion,
    titulo: titulo?.slice(0, 120),
    cuerpo: cuerpo.slice(0, 2000),
    aprobada: false, // pendiente de moderación
  });

  if (error) return { error: "Error al guardar la reseña. Inténtalo de nuevo." };

  revalidatePath(`/productos`);
  return { ok: true };
}

// ─── Leer reseñas aprobadas de un producto ───────────────────────────────────
export async function getResenas(producto_id: string): Promise<Resena[]> {
  const supabase = createAdminClient();
  const { data } = await supabase
    .from("resenas")
    .select("*")
    .eq("producto_id", producto_id)
    .eq("aprobada", true)
    .order("created_at", { ascending: false });
  return (data ?? []) as Resena[];
}

// ─── Leer aggregate de un producto ───────────────────────────────────────────
export async function getResenaAggregate(
  producto_id: string
): Promise<ResenaAggregate | null> {
  const supabase = createAdminClient();
  const { data } = await supabase
    .from("resenas_aggregate")
    .select("*")
    .eq("producto_id", producto_id)
    .maybeSingle();
  return data as ResenaAggregate | null;
}

// ─── Admin: listar todas las reseñas pendientes ───────────────────────────────
export async function getResenasPendientes(): Promise<Resena[]> {
  const supabase = createAdminClient();
  const { data } = await supabase
    .from("resenas")
    .select("*, productos_padre(nombre, slug)")
    .eq("aprobada", false)
    .order("created_at", { ascending: true });
  return (data ?? []) as Resena[];
}

// ─── Admin: pedidos entregados con enlace de reseña por producto ─────────────
// Datos para la herramienta de envío de reseñas por WhatsApp. Reutiliza la
// misma firma de token que el email automático (crearTokenResena).

export interface ProductoResenaWhatsapp {
  productoId: string;
  nombre: string;
  enlace: string;
  resenaRecibida: boolean;
}

export interface PedidoResenaWhatsapp {
  id: string;
  referencia: string;
  email: string;
  telefono: string | null;
  fecha: string;
  productos: ProductoResenaWhatsapp[];
}

export async function getPedidosResenasWhatsapp(): Promise<PedidoResenaWhatsapp[]> {
  const supabase = createAdminClient();
  const hace30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const { data: pedidos } = await supabase
    .from("pedidos")
    .select("id, email_cliente, direccion_envio, created_at")
    .eq("estado", "entregado")
    .gte("created_at", hace30d)
    .order("created_at", { ascending: false })
    .limit(30);
  if (!pedidos?.length) return [];

  // Líneas con variación → producto padre (misma unión que el email automático)
  const pedidoIds = pedidos.map((p) => p.id);
  const { data: lineas } = await supabase
    .from("pedidos_lineas")
    .select("pedido_id, variacion_id, nombre_producto")
    .in("pedido_id", pedidoIds)
    .not("variacion_id", "is", null);

  const variacionIds = [...new Set((lineas ?? []).map((l) => l.variacion_id).filter(Boolean))] as string[];
  const { data: vars } = variacionIds.length
    ? await supabase
        .from("productos_variaciones")
        .select("id, producto_padre_id, productos_padre(nombre)")
        .in("id", variacionIds)
    : { data: [] as unknown[] };

  const productoIds = [
    ...new Set(
      ((vars ?? []) as Array<{ producto_padre_id: string }>).map((v) => v.producto_padre_id)
    ),
  ];
  // La tabla resenas no guarda pedido_id ni email, así que la marca
  // "Reseña recibida" se calcula a nivel de producto (cualquier reseña enviada).
  const { data: resenas } = productoIds.length
    ? await supabase.from("resenas").select("producto_id").in("producto_id", productoIds)
    : { data: [] as { producto_id: string }[] };
  const conResena = new Set((resenas ?? []).map((r) => r.producto_id));

  const varsPorId = new Map(
    ((vars ?? []) as Array<{
      id: string;
      producto_padre_id: string;
      productos_padre: { nombre: string } | null;
    }>).map((v) => [v.id, v])
  );

  return pedidos.map((pedido) => {
    const dir = (pedido.direccion_envio ?? {}) as Record<string, string>;
    const lineasPedido = (lineas ?? []).filter((l) => l.pedido_id === pedido.id);
    const vistos = new Set<string>();
    const productos: ProductoResenaWhatsapp[] = [];

    for (const linea of lineasPedido) {
      const v = varsPorId.get(linea.variacion_id as string);
      if (!v || !v.productos_padre || vistos.has(v.producto_padre_id)) continue;
      vistos.add(v.producto_padre_id);
      const token = crearTokenResena({
        email: pedido.email_cliente,
        productoId: v.producto_padre_id,
        pedidoId: pedido.id,
      });
      productos.push({
        productoId: v.producto_padre_id,
        nombre: linea.nombre_producto || v.productos_padre.nombre,
        enlace: `${WEB}/resena/${token}`,
        resenaRecibida: conResena.has(v.producto_padre_id),
      });
    }

    return {
      id: pedido.id,
      referencia: `#${pedido.id.slice(0, 8).toUpperCase()}`,
      email: pedido.email_cliente,
      telefono: dir.telefono?.trim() || null,
      fecha: new Date(pedido.created_at).toLocaleDateString("es-ES"),
      productos,
    };
  });
}

// ─── Admin: aprobar / rechazar reseña ────────────────────────────────────────
export async function moderarResena(id: string, aprobar: boolean) {
  const supabase = createAdminClient();
  if (aprobar) {
    await supabase.from("resenas").update({ aprobada: true }).eq("id", id);
  } else {
    await supabase.from("resenas").delete().eq("id", id);
  }
  revalidatePath("/admin/resenas");
}
