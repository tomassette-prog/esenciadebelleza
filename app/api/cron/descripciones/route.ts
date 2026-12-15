import { NextRequest, NextResponse } from "next/server";
import { ejecutarTrabajoDescripcion } from "@/lib/descripciones";

export const maxDuration = 60;

// Dos formas de disparar: el CRON_SECRET de Vercel o el DESCRIPCIONES_TOKEN
// que usa el driver local (scripts/mc-descriptions-batch.ts).
const SECRET_VERCEL = process.env.CRON_SECRET;
const SECRET_DRIVER = process.env.DESCRIPCIONES_TOKEN;

// Un producto por invocación: cada generación de Gemini puede tardar ~25s y la
// función vive 60s en el plan Hobby. El driver reparte el lote en llamadas.
export async function POST(req: NextRequest) {
  const auth = req.headers.get("authorization");
  const autorizado =
    (SECRET_VERCEL && auth === `Bearer ${SECRET_VERCEL}`) ||
    (SECRET_DRIVER && auth === `Bearer ${SECRET_DRIVER}`);
  if (!autorizado) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const id = typeof body?.id === "string" ? body.id : null;
  const slug = typeof body?.slug === "string" ? body.slug : null;
  if (!id && !slug) {
    return NextResponse.json({ error: "Falta el id o el slug del producto" }, { status: 400 });
  }

  const r = await ejecutarTrabajoDescripcion({ id, slug });
  return NextResponse.json(r, { status: r.ok ? 200 : 500 });
}
