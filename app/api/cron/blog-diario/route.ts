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

  const postsSolicitados = Math.min(
    Math.max(Number(new URL(req.url).searchParams.get("posts") ?? 1) || 1, 1),
    3
  );

  const resultados = [];
  for (let i = 0; i < postsSolicitados; i++) {
    const r = await ejecutarTrabajoBlog();
    resultados.push(r);
    if (!r.ok) break;
  }

  const generados = resultados.flatMap((r) => r.posts ?? []);
  const fallo = resultados.find((r) => !r.ok);
  return NextResponse.json(
    { ok: !fallo, posts: generados, detalle: resultados.map((r) => r.motivo).filter(Boolean) },
    { status: fallo && !generados.length ? 500 : 200 }
  );
}