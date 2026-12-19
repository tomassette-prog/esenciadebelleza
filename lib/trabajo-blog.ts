// Trabajo de la fábrica de blog: genera y PUBLICA un post con portada.
//
// Se ejecuta desde dos sitios (plan Hobby: máximo 2 crons y 60s por función):
// - /api/cron/blog-diario — disparador manual y por GitHub Actions (3/semana)
// - presupuesto semanal opcional: no genera si la semana ya tiene 3 posts
//
// El contenido de Gemini trae marcadores [ENLACE_PRODUCTO: NOMBRE]; aquí se
// resuelven a enlaces reales antes de publicar (el admin ya no revisa a mano).

import { createClient } from "@supabase/supabase-js";
import { componerPortadaConTexto } from "@/lib/portada-overlay";
import {
  generarKeywordsCandidatas,
  seleccionarKeyword,
  generarPostConGemini,
  generarPortadaConGemini,
  obtenerProductosRelacionados,
} from "@/lib/blog-generator";

const OBJETIVO_SEMANAL = 3;
const SEPARACION_MINIMA_HORAS = 40;

export interface ResultadoBlog {
  ok: boolean;
  generados: number;
  motivo?: string;
  posts?: { id: string; titulo: string; slug: string; keyword: string; con_portada: boolean }[];
}

function adminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
}

// ── Resolución de [ENLACE_PRODUCTO: NOMBRE] contra productos_padre ──────────
async function resolverEnlacesProducto(html: string): Promise<string> {
  const marcadores = [...html.matchAll(/\[ENLACE_PRODUCTO:\s*([^\]]+)\]/g)]
    .map((m) => m[1].trim());
  if (!marcadores.length) return html;

  const supa = adminClient();
  let resultado = html;

  for (const nombre of [...new Set(marcadores)]) {
    const limpio = nombre.replace(/\s*\(pack\)\s*$/i, "").trim();
    // Búsqueda progresiva: nombre completo → primeras 3 palabras → 2 palabras
    const palabras = limpio.split(/\s+/);
    const terminos = [...new Set([limpio, palabras.slice(0, 3).join(" "), palabras.slice(0, 2).join(" ")])];
    let encontrado: { categoria: string; subcategoria: string | null; slug: string } | null = null;
    for (const termino of terminos) {
      const { data } = await supa
        .from("productos_padre")
        .select("categoria, subcategoria, slug")
        .ilike("nombre", `%${termino}%`)
        .eq("activo", true)
        .limit(1);
      if (data?.length) {
        encontrado = data[0];
        break;
      }
    }

    const escape = nombre.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`\\[ENLACE_PRODUCTO:\\s*${escape}\\s*\\]`, "gi");
    if (encontrado) {
      const href = `/productos/${encontrado.categoria}/${encontrado.subcategoria ?? "general"}/${encontrado.slug}`;
      resultado = resultado.replace(
        regex,
        `<a href="${href}" target="_blank" rel="noopener noreferrer">${nombre}</a>`
      );
    } else {
      // Producto no encontrado: dejar el texto sin enlace en vez de marcador crudo
      resultado = resultado.replace(regex, nombre);
    }
  }
  return resultado;
}

// ── Presupuesto: 3 posts/semana natural (lunes-domingo) con separación mínima ──
// La semana natural mantiene la cadencia del cron (lun/mié/vie) predecible: un
// lote manual consume la semana pero nunca deja la fábrica parada una semana
// entera, como pasaba con la ventana rodante de 7 días.
// Se salta solo con omitirPresupuesto (tandas deliberadas o pruebas con ?forzar=1)
async function presupuestoCubierto(supa: ReturnType<typeof adminClient>): Promise<string | null> {
  const ahora = new Date();
  const diaSemana = (ahora.getUTCDay() + 6) % 7; // lunes = 0
  const inicioSemana = new Date(ahora);
  inicioSemana.setUTCDate(inicioSemana.getUTCDate() - diaSemana);
  inicioSemana.setUTCHours(0, 0, 0, 0);

  const { count } = await supa
    .from("posts")
    .select("id", { count: "exact", head: true })
    .gte("published_at", inicioSemana.toISOString());
  if ((count ?? 0) >= OBJETIVO_SEMANAL) return `presupuesto semanal cubierto (${count}/${OBJETIVO_SEMANAL})`;

  const { data: ultimo } = await supa
    .from("posts")
    .select("published_at")
    .not("published_at", "is", null)
    .order("published_at", { ascending: false })
    .limit(1);
  const ts = ultimo?.[0]?.published_at ? new Date(ultimo[0].published_at).getTime() : 0;
  if (ts && Date.now() - ts < SEPARACION_MINIMA_HORAS * 3600 * 1000) {
    return "último post demasiado reciente";
  }
  return null;
}

// ── Generación de un post completo (texto ∥ portada en paralelo) ─────────────
export async function ejecutarTrabajoBlog(
  opciones?: { omitirPresupuesto?: boolean }
): Promise<ResultadoBlog> {
  const supa = adminClient();

  if (!opciones?.omitirPresupuesto) {
    const motivo = await presupuestoCubierto(supa);
    if (motivo) return { ok: true, generados: 0, motivo };
  }

  try {
    console.log("[blog] Generando keywords candidatas...");
    const candidatas = await generarKeywordsCandidatas();
    const keyword = await seleccionarKeyword(candidatas, []);
    console.log(`[blog] Keyword elegida: "${keyword.keyword}" (${keyword.tipo})`);

    const productos = await obtenerProductosRelacionados(keyword.keyword);
    const productosContexto = [...new Set([...productos, ...keyword.productos_relacionados])].slice(0, 8);

    // Texto y portada en paralelo: el modelo de imagen no depende del artículo
    // (solo de la keyword) y así el trabajo cabe en las funciones de 60s
    const [post, portada] = await Promise.all([
      generarPostConGemini(keyword, productosContexto),
      generarPortadaConGemini(keyword.keyword),
    ]);

    // Rótulo editorial sobre la portada (título + firma de marca). Si la
    // composición falla, la portada se usa sin rótulo: el post no se para.
    let portadaFinal = portada;
    if (portada) {
      try {
        portadaFinal = await componerPortadaConTexto(portada, post.titulo, post.resumen);
      } catch (e) {
        console.warn("[blog] Rótulo de portada no aplicado:", (e as Error).message);
      }
    }

    const contenido_html = await resolverEnlacesProducto(post.contenido_html);
    const keywords = [keyword.keyword, post.keywords].filter(Boolean).join(", ");

    // Portada → Storage blog/posts/<slug>-<ts>.jpg (URL nueva siempre)
    let imagen_url: string | null = null;
    const ts = Date.now();
    if (portadaFinal) {
      const nombreArchivo = `${post.slug}-${ts}.jpg`;
      const { error: errSubida } = await supa.storage
        .from("blog")
        .upload(`posts/${nombreArchivo}`, portadaFinal, { contentType: "image/jpeg", upsert: true });
      if (!errSubida) {
        imagen_url = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/blog/posts/${nombreArchivo}`;
      } else {
        console.warn("[blog] Portada no subida:", errSubida.message);
      }
    }

    // Slug único con reintentos (colisión UNIQUE)
    let slug = post.slug;
    let guardado: { id: string; titulo: string; slug: string } | null = null;
    let errorMsg = "";
    for (let intento = 0; intento < 3 && !guardado; intento++) {
      const { data, error } = await supa
        .from("posts")
        .insert({
          titulo: post.titulo,
          slug,
          resumen: post.resumen,
          contenido_html,
          seo_title: post.seo_title,
          seo_description: post.seo_description,
          keywords,
          imagen_url,
          imagen_alt: `${post.titulo} — Esencia de Belleza`,
          publicado: true,
          destacado: false,
          autor: "Esencia de Belleza",
          published_at: new Date().toISOString(),
        })
        .select("id, titulo, slug")
        .single();
      if (!error) guardado = data;
      else if (error.code === "23505") slug = `${post.slug}-${intento + 2}`;
      else {
        errorMsg = error.message;
        break;
      }
    }
    if (!guardado) throw new Error(errorMsg || "slug duplicado tras reintentos");

    console.log(`[blog] Publicado: "${guardado.titulo}"`);
    return {
      ok: true,
      generados: 1,
      posts: [{
        id: guardado.id,
        titulo: guardado.titulo,
        slug: guardado.slug,
        keyword: keyword.keyword,
        con_portada: !!imagen_url,
      }],
    };
  } catch (err) {
    console.error("[blog] Error:", err);
    return { ok: false, generados: 0, motivo: String(err) };
  }
}
