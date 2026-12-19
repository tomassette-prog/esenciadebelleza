import { NextRequest, NextResponse } from "next/server";
import nodemailer from "nodemailer";
import { createAdminClient } from "@/lib/supabase/admin";

export const maxDuration = 240;

// TEMPORAL — envío de la felicitación de fiestas a todos los clientes.
// Recibe la imagen de la tarjeta en base64 y envía un lote por llamada
// (el SMTP de DonDominio va en serie). Borrar tras usarlo.

const FROM = `"Esencia de Belleza" <${process.env.EMAIL_FROM ?? "pedidos@esenciadebelleza.es"}>`;
const KEY = "enviar-felicitacion-2026";

function plantilla(nombre: string, enlaceBaja: string | null): string {
  const baja = enlaceBaja
    ? `<p style="margin:14px 0 0;font-size:11px;color:#999">Si prefieres no recibir más comunicaciones, <a href="${enlaceBaja}" style="color:#999">darte de baja</a>.</p>`
    : `<p style="margin:14px 0 0;font-size:11px;color:#999">Este correo es una felicitación puntual. Si prefieres no recibir más comunicaciones, responde indicándolo y te daremos de baja.</p>`;
  return `
  <div style="background:#FBF6F1;padding:32px 16px;font-family:Georgia,serif;color:#3D2018">
    <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #f0e8e6">
      <img src="cid:tarjetaFelicidad" alt="Felices fiestas de parte de Esencia de Belleza" style="display:block;width:100%;height:auto">
      <div style="padding:24px 28px">
        <p style="margin:0 0 12px;font-size:15px;line-height:1.7;color:#5C4038">
          ${nombre ? `Hola ${nombre},` : "Hola,"}
          no somos perfectos y a veces cometemos errores, pero cada día trabajamos duro para que tu experiencia sea la mejor posible.
        </p>
        <p style="margin:0 0 4px;font-size:18px">Gracias por tu confianza.</p>
        <p style="margin:0;font-size:13px;letter-spacing:2px;color:#B5715E">ESENCIA DE BELLEZA</p>
        ${baja}
      </div>
    </div>
  </div>`;
}

export async function POST(req: NextRequest) {
  if (req.nextUrl.searchParams.get("key") !== KEY) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const body = await req.json();
  const offset = Number(body.offset ?? 0);
  const limit = Math.min(Number(body.limit ?? 20), 30);
  const imagen = Buffer.from(String(body.imagen ?? ""), "base64");
  if (!imagen.length) return NextResponse.json({ error: "falta la imagen" }, { status: 400 });

  const supa = createAdminClient();

  // Todos los clientes que han pedido alguna vez (sin duplicados, sin tests)
  const { data: pedidos, error } = await supa
    .from("pedidos")
    .select("email_cliente, direccion_envio, created_at")
    .not("email_cliente", "is", null)
    .order("created_at", { ascending: true });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const vistos = new Set<string>();
  const clientes: Array<{ email: string; nombre: string }> = [];
  for (const p of pedidos ?? []) {
    const email = String(p.email_cliente).trim().toLowerCase();
    if (!email || vistos.has(email) || /test|prueba/.test(email)) continue;
    vistos.add(email);
    const dir = (p.direccion_envio ?? {}) as Record<string, string>;
    clientes.push({ email, nombre: dir.nombre ?? "" });
  }

  // Tokens de baja para quien los tenga (suscriptores del boletín)
  const { data: cons } = await supa.from("consentimientos").select("email, token");
  const tokens = new Map<string, string>();
  for (const c of cons ?? []) {
    if (c.email && c.token) tokens.set(String(c.email).trim().toLowerCase(), String(c.token));
  }

  const lote = clientes.slice(offset, offset + limit);
  const transport = nodemailer.createTransport({
    host: process.env.EMAIL_HOST ?? "smtp.dondominio.com",
    port: Number(process.env.EMAIL_PORT ?? 465),
    secure: (process.env.EMAIL_PORT ?? "465") === "465",
    auth: { user: process.env.EMAIL_USER ?? process.env.EMAIL_FROM ?? "", pass: process.env.EMAIL_PASS },
  });

  let enviados = 0;
  const fallos: string[] = [];
  for (const c of lote) {
    const token = tokens.get(c.email);
    const site = process.env.NEXT_PUBLIC_SITE_URL ?? "https://esenciadebelleza.es";
    try {
      await transport.sendMail({
        from: FROM,
        to: c.email,
        subject: "Felices fiestas de parte de Esencia de Belleza",
        html: plantilla(c.nombre, token ? `${site}/baja-newsletter?token=${token}` : null),
        attachments: [{ filename: "felicitacion-esencia-de-belleza.jpg", content: imagen, cid: "tarjetaFelicidad" }],
      });
      enviados++;
    } catch (e) {
      fallos.push(`${c.email}: ${(e as Error).message}`);
    }
    // En serie: el SMTP de DonDominio rechaza conexiones concurrentes
    await new Promise((r) => setTimeout(r, 700));
  }

  return NextResponse.json({ enviados, fallos, total: clientes.length, siguiente: offset + lote.length });
}
