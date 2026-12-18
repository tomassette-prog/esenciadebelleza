import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";

// TEMPORAL — limpieza de los pedidos de prueba creados durante la verificación
// del checkout (email test@esenciadebelleza.es). Borrar este archivo tras usarlo.
export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.get("key") !== "limpiar-test-2026") {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const supabase = createAdminClient();
  const { data: pedidos, error } = await supabase
    .from("pedidos")
    .select("id, estado")
    .eq("email_cliente", "test@esenciadebelleza.es");

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const resultados: Array<{ id: string; estado: string; resultado: string }> = [];
  for (const p of pedidos ?? []) {
    // Mismo criterio que eliminarPedidos: cancelar primero para que el trigger
    // de BD restaure el stock, y después eliminar.
    if (["pendiente", "pendiente_bizum"].includes(p.estado)) {
      await supabase.from("pedidos").update({ estado: "cancelado" }).eq("id", p.id);
    }
    const { error: errDel } = await supabase.from("pedidos").delete().eq("id", p.id);
    resultados.push({ id: p.id, estado: p.estado, resultado: errDel ? `ERROR: ${errDel.message}` : "eliminado" });
  }

  return NextResponse.json({ encontrados: resultados.length, resultados });
}
