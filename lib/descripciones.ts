// lib/descripciones.ts
//
// Job de descripciones: reescribe las descripciones cortas de un producto para
// la ficha de la tienda y el feed de Google Merchant Center (ambos leen
// productos_padre.descripcion_general). Lo ejecuta app/api/cron/descripciones
// con la GEMINI_API_KEY de producción.

import { createAdminClient } from "@/lib/supabase/admin";

export interface ResultadoDescripcion {
  ok: boolean;
  id: string;
  generada: boolean;
  motivo?: string;
}

interface ProductoDesc {
  id: string;
  nombre: string;
  categoria: string;
  subcategoria: string | null;
  descripcion_general: string | null;
  marca: { nombre: string } | null;
}

// Por debajo de ~400 caracteres de texto Merchant Center sigue considerando la
// descripción incompleta; por encima de 1.200 el feed la recorta sin motivo.
const MINIMO_TEXTO = 400;
const MAXIMO_TEXTO = 1200;
// A partir de este tamaño se asume que la descripción ya fue enriquecida
// (idempotente: reintentos y llamadas repetidas no reescriben)
const MINIMO_YA_LISTO = 450;

export function limpiarHTML(s: string): string {
  return (s || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function promptDe(p: ProductoDesc): string {
  const desc = limpiarHTML(p.descripcion_general || "");
  return `Eres especialista en copywriting para una tienda online de peluquería y estética profesional en España (esenciadebelleza.es).

Producto: ${p.nombre}${p.marca?.nombre ? ` (marca: ${p.marca.nombre})` : ""}
Categoría: ${p.categoria}${p.subcategoria ? ` / ${p.subcategoria}` : ""}
Descripción actual del proveedor: ${desc || "(sin descripción)"}

Reescribe la descripción del producto para la ficha de la tienda y el feed de Google Merchant:
- Entre 500 y 900 caracteres de texto (sin contar las etiquetas HTML).
- Conserva TODOS los datos reales de la descripción original (tamaños, referencias, modo de empleo, usos). NO inventes especificaciones, ingredientes ni medidas que no consten.
- Tono profesional y cercano; enfoca en resultados y uso, no solo composición.
- HTML válido y sencillo: de 2 a 3 etiquetas <p>. Sin títulos, sin listas, sin estilos.

Devuelve SOLO JSON válido: {"descripcion_html":""}`;
}

export async function generarDescripcionConGemini(p: ProductoDesc): Promise<string | null> {
  const apiKey = process.env.GEMINI_API_KEY!;
  // Misma estrategia que lib/blog-generator.ts: primero el modelo de mayor
  // calidad y caída al lite cuando no hay capacidad (503 sostenidos).
  const modelos = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
  const prompt = promptDe(p);

  for (const modelo of modelos) {
    const ctrl = new AbortController();
    // Nunca más de 25s por intento: la función vive 60s en el plan Hobby
    const reloj = setTimeout(() => ctrl.abort(), 25000);
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            // Compatibilidad con claves con restricción de referrer (Google las bloquea sin ella)
            "Referer": "https://esenciadebelleza.es",
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.6,
              maxOutputTokens: 2048,
              responseMimeType: "application/json",
            },
          }),
          signal: ctrl.signal,
        }
      );
      const data = await res.json();
      if (!res.ok) continue; // 429/503 u otros: probar con el siguiente modelo

      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) continue;
      const json = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? text);
      const html = String(json.descripcion_html || "");
      const texto = limpiarHTML(html);
      if (texto.length >= MINIMO_TEXTO && texto.length <= MAXIMO_TEXTO) return html;
    } catch {
      // red caída, timeout o JSON inválido: pasar al siguiente modelo
    } finally {
      clearTimeout(reloj);
    }
  }
  return null;
}

export async function ejecutarTrabajoDescripcion(
  ref: { id?: string | null; slug?: string | null }
): Promise<ResultadoDescripcion> {
  const supa = createAdminClient();
  const id = ref.id ?? "";
  const slug = ref.slug ?? "";

  // Los items "Encontrados por Google" en Merchant Center llevan id numérico y
  // no existen en productos_padre: se resuelven por el slug de su URL. La
  // columna id es uuid, así que solo se consulta con el formato válido.
  let consulta = supa
    .from("productos_padre")
    .select("id, nombre, categoria, subcategoria, descripcion_general, marca:marcas(nombre)");
  if (UUID_RE.test(id)) {
    consulta = consulta.eq("id", id);
  } else if (slug) {
    consulta = consulta.eq("slug", slug);
  } else {
    return { ok: true, id, generada: false, motivo: "sin identificador resoluble (id no es UUID y falta slug)" };
  }

  const { data, error } = await consulta.maybeSingle();
  if (error) return { ok: false, id, generada: false, motivo: error.message };
  if (!data) {
    return { ok: true, id, generada: false, motivo: "producto no encontrado (¿item obsoleto de Merchant Center?)" };
  }

  const p = data as unknown as ProductoDesc;
  const actual = limpiarHTML(p.descripcion_general || "");
  if (actual.length >= MINIMO_YA_LISTO) {
    return { ok: true, id, generada: false, motivo: `ya tiene descripción amplia (${actual.length} chars)` };
  }

  const html = await generarDescripcionConGemini(p);
  if (!html) return { ok: false, id, generada: false, motivo: "Gemini no devolvió una descripción válida" };

  // El id de la fila cargada (uuid): el id recibido puede ser numérico (items
  // "Encontrados por Google") y no sirve para filtrar la columna uuid.
  const { error: upErr } = await supa
    .from("productos_padre")
    .update({ descripcion_general: html })
    .eq("id", p.id);
  if (upErr) return { ok: false, id, generada: false, motivo: upErr.message };

  return { ok: true, id, generada: true };
}
