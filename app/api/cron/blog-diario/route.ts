import { NextRequest, NextResponse } from "next/server";
import { ejecutarTrabajoBlog } from "@/lib/trabajo-blog";

export const maxDuration = 240;

// Dos formas de disparar: el CRON_SECRET de Vercel o el BLOG_TRIGGER_SECRET
// que usa el workflow de GitHub Actions (plan Hobby: 2 crons como máximo, así
// la fábrica se programa desde Actions sin ocupar un slot de cron).
const SECRET_VERCEL = process.env.CRON_SECRET;
const SECRET_ACTIONS = process.env.BLOG_TRIGGER_SECRET;

export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization");
  const autorizado =
    (SECRET_VERCEL && auth === `Bearer ${SECRET_VERCEL}`) ||
    (SECRET_ACTIONS && auth === `Bearer ${SECRET_ACTIONS}`);
  if (!autorizado) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Un post por invocación: en serie no caben dos generaciones en los 60s del
  // plan Hobby (el presupuesto de 3/semana lo reparte el workflow con 3 runs).
  // ?forzar=1 salta el presupuesto para tandas deliberadas o pruebas.
  const forzar = new URL(req.url).searchParams.get("forzar") === "1";

  const r = await ejecutarTrabajoBlog({ omitirPresupuesto: forzar });
  return NextResponse.json(
    { ok: r.ok, posts: r.posts ?? [], motivo: r.motivo ?? null },
    { status: r.ok ? 200 : 500 }
  );
}