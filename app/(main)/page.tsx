import type { Metadata } from "next";
import Link from "next/link";
import Image from "next/image";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { ProductoCard } from "@/components/producto/ProductoCard";
import { CarruselProductos } from "@/components/producto/CarruselProductos";
import { BlogStrip } from "@/components/layout/BlogStrip";
import { slugifyCategoria, formatCategoryName } from "@/lib/seo";
import type { ProductoCatalogo } from "@/types/producto";
import MarcasCarrusel from "@/components/layout/MarcasCarrusel";
import { getPacksDestacados } from "@/actions/packs";

export const revalidate = 60; // 1 minuto — para que cambios de precios/ofertas se reflejen rápido

export const metadata: Metadata = {
  title: "Productos Profesionales de Peluquería, Estética y Perfumería",
  description:
    "Tienda online de productos profesionales de peluquería, estética y perfumería. Precios para particulares y tarifas especiales para profesionales. Envío rápido en España.",
  robots: { index: true, follow: true },
  alternates: { canonical: "https://esenciadebelleza.es" },
};

export default async function HomePage() {
  const supabase = await createClient();
  const adminClient = createAdminClient();

  const PRODUCT_SELECT = `id, nombre, slug, categoria, subcategoria, oferta,
    imagen_principal_url, imagen_local_url, destacado, nuevo,
    marca:marcas(nombre),
    variaciones:productos_variaciones!inner(precio_b2c, precio_comparar, activa, stock)`;

  // Casas de perfume árabe para el carrusel de perfumes orientales
  const MARCAS_PERFUMES_ARABES = [
    "lattafa", "al-haramain", "armaf", "maison-alhambra", "afnan",
    "paris-corner", "french-avenue", "riiffs", "rave", "thuraya",
    "adyan", "nusuk",
  ];

  // ── Todas las queries independientes en paralelo ────────────────────────────
  const [
    packsDestacados,
    { data: postsPool },
    { data: ofertasRaw },
    { data: destacadosRaw },
    { data: nuevosRaw },
    { data: carruselesData },
    { data: marcasRaw },
    { data: marcasArabesRaw },
    { data: todosRaw },
  ] = await Promise.all([
    getPacksDestacados(),
    adminClient
      .from("posts")
      .select("slug, titulo, resumen, imagen_url, published_at")
      .eq("publicado", true)
      .order("published_at", { ascending: false })
      .limit(40),
    adminClient
      .from("productos_padre")
      .select(PRODUCT_SELECT)
      .eq("activo", true)
      .eq("oferta", true)
      .eq("variaciones.activa", true)
      .limit(12),
    adminClient
      .from("productos_padre")
      .select(PRODUCT_SELECT)
      .eq("activo", true)
      .eq("destacado", true)
      .eq("variaciones.activa", true)
      .limit(12),
    adminClient
      .from("productos_padre")
      .select(PRODUCT_SELECT)
      .eq("activo", true)
      .eq("nuevo", true)
      .eq("variaciones.activa", true)
      .limit(12),
    adminClient
      .from("carruseles")
      .select(`
        id, nombre, subtitulo, orden,
        productos:carrusel_productos(
          orden,
          producto:productos_padre(
            id, nombre, slug, categoria, subcategoria, oferta,
            imagen_principal_url, imagen_local_url, destacado, nuevo,
            marca:marcas(nombre),
            variaciones:productos_variaciones(precio_b2c, precio_comparar, activa, stock)
          )
        )
      `)
      .eq("activo", true)
      .order("orden"),
    supabase
      .from("marcas")
      .select("id, nombre, slug, logo_url")
      .eq("activa", true)
      .not("logo_url", "is", null)
      .order("nombre"),
    adminClient
      .from("marcas")
      .select("id")
      .in("slug", MARCAS_PERFUMES_ARABES),
    supabase.rpc("get_category_counts"),
  ]);

  // Portada: mezcla aleatoria de posts recientes y antiguos. Se renueva en cada
  // revalidación de la home (1 min): 4 recientes + 6 antiguos al azar, barajados,
  // de modo que la portada nunca se estanca en los mismos posts.
  const barajar = <T,>(xs: T[]): T[] => {
    const copia = [...xs];
    for (let i = copia.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copia[i], copia[j]] = [copia[j], copia[i]];
    }
    return copia;
  };
  const recientes = (postsPool ?? []).slice(0, 10);
  const antiguos = (postsPool ?? []).slice(10);
  const posts = (postsPool ?? []).length <= 10
    ? barajar(postsPool ?? [])
    : barajar([...barajar(recientes).slice(0, 4), ...barajar(antiguos).slice(0, 6)]);

  // Fallback productos si no hay ofertas/destacados/nuevos
  let fallbackRaw: typeof ofertasRaw = null;
  if (!ofertasRaw?.length && !destacadosRaw?.length && !nuevosRaw?.length) {
    const { data } = await adminClient
      .from("productos_padre")
      .select(PRODUCT_SELECT)
      .eq("activo", true)
      .eq("variaciones.activa", true)
      .limit(12);
    fallbackRaw = data;
  }

  // ── Perfumes árabes: casas orientales (Lattafa, Al Haramain, Armaf…) ────────
  // Solo fragancias (eau de parfum, eau de toilette, colonias): sin ambientadores ni brumas.
  let perfumesArabesRaw: typeof ofertasRaw = null;
  const idsMarcasArabes = (marcasArabesRaw ?? []).map((m: { id: string }) => m.id);
  if (idsMarcasArabes.length > 0) {
    const { data } = await adminClient
      .from("productos_padre")
      .select(PRODUCT_SELECT)
      .eq("activo", true)
      .eq("categoria", "perfumeria")
      .eq("variaciones.activa", true)
      .not("subcategoria", "in", "(ambientadores,brumas-y-velas)")
      .in("marca_id", idsMarcasArabes)
      .order("destacado", { ascending: false })
      .order("nombre")
      .limit(12);
    perfumesArabesRaw = data;
  }

  const marcasConLogo = marcasRaw ?? [];

  const categorias = (todosRaw ?? []).map((row: { categoria: string; total: number }) => ({
    slug: slugifyCategoria(row.categoria),
    nombre: row.categoria,
    total: Number(row.total),
  }));

  function toProductoCatalogo(p: ReturnType<typeof Object.assign>): ProductoCatalogo {
    const vars = (p.variaciones ?? []).filter((v: { activa: boolean }) => v.activa);
    const precios = vars.map((v: { precio_b2c: number }) => v.precio_b2c);
    const comparar = vars
      .map((v: { precio_comparar: number | null }) => v.precio_comparar)
      .filter((n: number | null): n is number => n != null && n > 0);
    const precioDesde = precios.length > 0 ? Math.min(...precios) : 0;
    const compararDesde = comparar.length > 0 ? Math.min(...comparar) : null;
    return {
      id: p.id,
      nombre: p.nombre,
      slug: p.slug,
      categoria: p.categoria,
      subcategoria: p.subcategoria,
      imagen_principal_url: p.imagen_local_url ?? p.imagen_principal_url,
      destacado: p.destacado,
      nuevo: p.nuevo,
      marca_nombre: (p.marca as { nombre: string } | null)?.nombre ?? null,
      precio_desde: precioDesde,
      precio_comparar_desde: compararDesde != null && compararDesde > precioDesde ? compararDesde : null,
      oferta: p.oferta === true || (compararDesde != null && compararDesde > precioDesde),
      total_variaciones: vars.length,
    };
  }

  const destacados: ProductoCatalogo[] = (destacadosRaw ?? []).map(toProductoCatalogo);
  const nuevos: ProductoCatalogo[] = (nuevosRaw ?? []).map(toProductoCatalogo);
  const ofertasTodas: ProductoCatalogo[] = (ofertasRaw ?? []).map(toProductoCatalogo);
  // Solo mostrar ofertas que tengan precio tachado real
  const ofertas: ProductoCatalogo[] = ofertasTodas.filter(p => p.precio_comparar_desde != null && p.precio_comparar_desde > p.precio_desde);
  const fallback: ProductoCatalogo[] = (fallbackRaw ?? []).map(toProductoCatalogo);
  const perfumesArabes: ProductoCatalogo[] = (perfumesArabesRaw ?? []).map(toProductoCatalogo);

  // Carrusel 1: Ofertas → Destacados → Fallback
  const carruselProductos = ofertas.length > 0 ? ofertas : destacados.length > 0 ? destacados : fallback;
  const carruselTitulo = ofertas.length > 0 ? "Ofertas destacadas" : destacados.length > 0 ? "Productos destacados" : "Nuestros productos";
  const carruselSubtitulo = ofertas.length > 0 ? "No te lo pierdas" : destacados.length > 0 ? "Lo más popular" : "Catálogo";

  // Carrusel 2: Novedades → Fallback
  const carruselNuevos = nuevos.length > 0 ? nuevos : fallback.slice(0, 8);
  const tituloNuevos = nuevos.length > 0 ? "Novedades" : "Descubre nuestro catálogo";
  const subtituloNuevos = nuevos.length > 0 ? "Recién llegados" : "Selección";

  // Carruseles personalizados (desde la tabla carruseles)
  const carruselesPersonalizados = (carruselesData ?? []).map((c) => {
    const productos: ProductoCatalogo[] = (c.productos ?? [])
      .sort((a: { orden: number }, b: { orden: number }) => a.orden - b.orden)
      .map((r: { producto: ReturnType<typeof Object.assign> | null }) => r.producto)
      .filter(Boolean)
      .map(toProductoCatalogo);
    return { id: c.id, nombre: c.nombre, subtitulo: c.subtitulo, productos };
  }).filter((c) => c.productos.length > 0);

  const tieneProductos = categorias.length > 0;

  return (
    <main className="min-h-screen bg-white flex flex-col">

      {/* ── Hero ── */}
      <section
        className="relative flex flex-col items-center justify-center text-center px-6"
        style={{ minHeight: "100svh" }}
      >
        <div
          className="absolute inset-0 bg-cover bg-center bg-no-repeat"
          style={{
            backgroundImage:
              "url('https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?w=1800&q=80&auto=format&fit=crop')",
          }}
          aria-hidden="true"
        />
        <div
          className="absolute inset-0"
          style={{ background: "linear-gradient(to bottom, rgba(10,10,10,0.55) 0%, rgba(10,10,10,0.70) 60%, rgba(10,10,10,0.85) 100%)" }}
          aria-hidden="true"
        />

        <div className="relative z-10 flex flex-col items-center">
          {!tieneProductos && (
            <span
              className="text-xs tracking-[0.4em] uppercase mb-4 block"
              style={{ fontFamily: "var(--font-inter)", color: "var(--color-oro-light)" }}
            >
              Próximamente
            </span>
          )}

          <h1
            className="text-5xl sm:text-6xl lg:text-8xl font-light text-white mb-4"
            style={{ fontFamily: "var(--font-cormorant)", letterSpacing: "-0.02em", textShadow: "0 2px 24px rgba(0,0,0,0.4)" }}
          >
            Esencia de Belleza
          </h1>

          <div className="w-16 h-px mb-4" style={{ backgroundColor: "var(--color-oro)" }} />

          <p
            className="text-xs tracking-[0.25em] uppercase mb-10"
            style={{ fontFamily: "var(--font-inter)", color: "var(--color-oro-light)" }}
          >
            Peluquería · Estética · Perfumería
          </p>

          {tieneProductos ? (
            <div className="flex flex-col sm:flex-row gap-4">
              <Link href="/productos" className="btn-primary px-10 py-4 text-sm tracking-widest uppercase">
                Ver catálogo
              </Link>
              <Link href="/profesionales" className="px-10 py-4 text-sm tracking-widest uppercase border border-white/40 text-white hover:border-white transition-colors">
                Soy profesional
              </Link>
            </div>
          ) : (
            <>
              <p className="max-w-lg text-sm text-neutral-300 leading-relaxed mb-10">
                Productos profesionales de peluquería, estética y perfumería.
                Precios para particulares y tarifas exclusivas para profesionales del sector.
              </p>
              <SubscriptionForm />
            </>
          )}
        </div>

        <div className="absolute bottom-8 left-1/2 -translate-x-1/2 z-10 animate-bounce">
          <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 text-white opacity-50" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </section>

      {/* ── Carrusel de marcas (marquee) ── */}
      {marcasConLogo.length > 0 && (
        <MarcasCarrusel marcas={marcasConLogo as { id: string; nombre: string; slug: string; logo_url: string }[]} />
      )}

      {/* ── Carrusel de ofertas / productos destacados ── */}
      {tieneProductos && carruselProductos.length > 0 && (
        <CarruselProductos
          productos={carruselProductos}
          titulo={carruselTitulo}
          subtitulo={carruselSubtitulo}
          verTodosHref="/productos"
          autoScrollMs={45000}
        />
      )}

      {/* ── Carruseles personalizados de la home ── */}
      {carruselesPersonalizados.map((c) => (
        <CarruselProductos
          key={c.id}
          productos={c.productos}
          titulo={c.nombre}
          subtitulo={c.subtitulo ?? undefined}
          verTodosHref="/productos"
          autoScrollMs={50000}
        />
      ))}

      {/* ── Carrusel Perfumes Árabes ── */}
      {perfumesArabes.length > 0 && (
        <CarruselProductos
          productos={perfumesArabes}
          titulo="Perfumes Árabes"
          subtitulo="El arte del perfume oriental"
          verTodosHref="/productos/perfumeria"
          autoScrollMs={50000}
        />
      )}

      {/* ── Nuestras marcas ── */}
      {tieneProductos && marcasConLogo.length > 0 && (
        <section className="py-20 px-6 bg-neutral-50">
          <div className="container-main">
            <div className="flex items-baseline justify-between mb-10">
              <div>
                <p className="text-xs tracking-[0.3em] uppercase text-neutral-400 mb-2"
                  style={{ fontFamily: "var(--font-inter)" }}>
                  Trabaja con las mejores
                </p>
                <h2 className="text-3xl font-light text-neutral-900"
                  style={{ fontFamily: "var(--font-cormorant)" }}>
                  Nuestras marcas
                </h2>
              </div>
              <Link href="/marcas"
                className="text-xs tracking-widest uppercase text-neutral-400 hover:text-neutral-700 transition-colors hidden sm:block">
                Ver todas →
              </Link>
            </div>
            <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-6 gap-4">
              {marcasConLogo.slice(0, 12).map((marca) => (
                <Link
                  key={marca.id}
                  href={`/marcas/${marca.slug}`}
                  className="group bg-white border border-neutral-100 p-5 flex flex-col items-center gap-3 hover:border-neutral-300 hover:shadow-sm transition-all"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={marca.logo_url!}
                    alt={marca.nombre}
                    className="h-10 w-full object-contain grayscale group-hover:grayscale-0 transition-all duration-300"
                    loading="lazy"
                  />
                  <span className="text-[10px] tracking-widest uppercase text-neutral-400 group-hover:text-neutral-700 transition-colors text-center leading-tight">
                    {marca.nombre}
                  </span>
                </Link>
              ))}
            </div>
            <div className="text-center mt-8 sm:hidden">
              <Link href="/marcas"
                className="text-xs tracking-widest uppercase text-neutral-400 hover:text-neutral-700 transition-colors">
                Ver todas las marcas →
              </Link>
            </div>
          </div>
        </section>
      )}

      {/* ── Novedades ── */}
      {carruselNuevos.length > 0 && (
        <CarruselProductos
          productos={carruselNuevos}
          titulo={tituloNuevos}
          subtitulo={subtituloNuevos}
          verTodosHref="/productos"
        />
      )}

      {/* ── Blog strip horizontal ── */}
      <BlogStrip posts={posts} />

      {/* ── Packs de regalo ── */}
      {packsDestacados.length > 0 && (
        <section className="py-16 px-6 bg-[#fdf6f4]">
          <div className="container-main">
            <div className="flex flex-col gap-4 mb-8">
              <div>
                <p className="text-xs tracking-[0.3em] uppercase mb-2 text-[#C4857A]">Especiales</p>
                <h2 className="text-3xl font-light text-neutral-900" style={{ fontFamily: "var(--font-cormorant)" }}>
                  Packs de regalo
                </h2>
              </div>
              <div className="flex justify-start sm:justify-end">
                <Link href="/packs" className="px-8 py-4 text-sm tracking-widest uppercase font-bold bg-white border-2 border-[#C4857A] text-[#C4857A] hover:bg-[#C4857A] hover:text-white transition-colors w-full sm:w-fit">
                  Ver todos los packs →
                </Link>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
              {packsDestacados.map((pack) => {
                const ahorro = pack.precio_original ? pack.precio_original - pack.precio_pack : null;
                const pct = ahorro && pack.precio_original ? Math.round((ahorro / pack.precio_original) * 100) : null;
                return (
                  <Link key={pack.id} href={`/packs/${pack.slug}`}
                    className="group flex gap-4 bg-white border border-neutral-200 hover:border-[#C4857A] transition-colors p-4">
                    <div className="relative w-20 h-20 shrink-0 bg-neutral-50 border border-neutral-100">
                      {pack.imagen_url ? (
                        <Image src={pack.imagen_url} alt={pack.nombre} fill sizes="80px" className="object-contain p-1" />
                      ) : (
                        <div className="flex items-center justify-center h-full text-3xl">🎁</div>
                      )}
                    </div>
                    <div className="flex flex-col justify-center min-w-0">
                      <p className="text-sm font-medium text-neutral-900 line-clamp-2 mb-1">{pack.nombre}</p>
                      <div className="flex items-baseline gap-2">
                        <span className="text-base font-semibold text-[#3D2018]">{pack.precio_pack.toFixed(2)} €</span>
                        {pack.precio_original && (
                          <span className="text-xs text-neutral-400 line-through">{pack.precio_original.toFixed(2)} €</span>
                        )}
                      </div>
                      {pct && <span className="text-xs text-[#C4857A] mt-0.5">-{pct}% de descuento</span>}
                    </div>
                  </Link>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* ── Banner profesionales ── */}
      <section className="py-16 px-6 bg-neutral-900">
        <div className="container-main flex flex-col sm:flex-row items-center justify-between gap-8">
          <div>
            <p className="text-xs tracking-[0.3em] uppercase mb-2" style={{ color: "var(--color-oro)" }}>
              Para profesionales
            </p>
            <h2 className="text-3xl font-light text-white" style={{ fontFamily: "var(--font-cormorant)" }}>
              Precios exclusivos para salones y clínicas
            </h2>
            <p className="text-sm text-neutral-400 mt-2 max-w-md">
              Regístrate como profesional y accede a tarifas especiales en toda la gama de productos.
            </p>
          </div>
          <Link
            href="/profesionales"
            className="whitespace-nowrap px-8 py-4 text-xs tracking-widest uppercase border text-white hover:bg-white hover:text-neutral-900 transition-colors"
            style={{ borderColor: "var(--color-oro)" }}
          >
            Saber más
          </Link>
        </div>
      </section>

      {/* ── Categorías estáticas fallback (sin productos) ── */}
      {!tieneProductos && (
        <section className="py-20 px-6 bg-white">
          <div className="max-w-4xl mx-auto">
            <p className="text-center text-xs tracking-[0.3em] uppercase text-neutral-400 mb-12" style={{ fontFamily: "var(--font-inter)" }}>
              Nuestras categorías
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-neutral-100">
              {CATEGORIAS_ESTATICAS.map((cat) => (
                <div key={cat} className="bg-white flex flex-col items-center justify-center gap-4 py-12 px-6">
                  <div className="w-10 h-px" style={{ backgroundColor: "var(--color-oro)" }} />
                  <span className="text-xs tracking-[0.2em] uppercase text-neutral-600 text-center" style={{ fontFamily: "var(--font-inter)" }}>
                    {cat}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

    </main>
  );
}

const CATEGORIAS_ESTATICAS = ["Tintes & Color", "Champús & Máscaras", "Perfumería", "Estética"];

function SubscriptionForm() {
  return (
    <form
      action={async (formData: FormData) => {
        "use server";
        const email = formData.get("email");
        console.log("Nuevo suscriptor:", email);
      }}
      className="w-full max-w-md"
    >
      <p className="text-xs tracking-widest uppercase text-neutral-400 mb-4">
        Avísame cuando abramos
      </p>
      <div className="flex gap-0">
        <input
          type="email"
          name="email"
          required
          placeholder="tu@email.com"
          className="input-clean flex-1 border-r-0"
          aria-label="Tu dirección de email"
        />
        <button type="submit" className="btn-primary whitespace-nowrap px-8">
          Apuntarme
        </button>
      </div>
      <p className="text-xs text-neutral-400 mt-3">Sin spam. Sólo avisamos del lanzamiento.</p>
    </form>
  );
}
