/**
 * scripts/mc-descriptions-batch.ts
 *
 * Driver de la cola de descripciones de Merchant Center.
 * Lee el TSV descargado desde Merchant Center ("Descargar productos"), selecciona
 * los ítems cuya descripción queda por debajo de un umbral y llama, uno por uno,
 * al endpoint de producción /api/cron/descripciones (que genera el texto con la
 * GEMINI_API_KEY de Vercel y actualiza productos_padre.descripcion_general).
 *
 * Uso:
 *   npm run mc:descriptions -- --csv=<ruta.tsv> --dry-run   ← muestra la selección sin escribir
 *   npm run mc:descriptions -- --csv=<ruta.tsv> --limite=5  ← prueba con 5 productos
 *   npm run mc:descriptions -- --csv=<ruta.tsv>             ← lote completo
 *
 * Opciones: --umbral=200 (caracteres), --desde=N, --limite=N, --endpoint=<url>
 * Requiere: DESCRIPCIONES_TOKEN en .env.local (el mismo secreto que el del
 * endpoint en producción).
 */

import { readFileSync } from "fs";
import { join } from "path";
import { config } from "dotenv";

config({ path: join(__dirname, "..", ".env.local") });

const arg = (nombre: string) => process.argv.find((a) => a.startsWith(`--${nombre}=`))?.split("=")[1];
const CSV = arg("csv");
const UMBRAL = parseInt(arg("umbral") ?? "200", 10);
const DESDE = parseInt(arg("desde") ?? "0", 10);
const LIMITE = arg("limite") ? parseInt(arg("limite")!, 10) : Infinity;
const DRY_RUN = process.argv.includes("--dry-run");
const ENDPOINT = arg("endpoint") ?? "https://esenciadebelleza.es/api/cron/descripciones";
const TOKEN = process.env.DESCRIPCIONES_TOKEN;

if (!CSV) {
  console.error("Falta --csv=<ruta al TSV de Merchant Center>");
  process.exit(1);
}
if (!DRY_RUN && !TOKEN) {
  console.error("Falta DESCRIPCIONES_TOKEN en .env.local");
  process.exit(1);
}

const CONCURRENCIA = 3;

function cargarIds(ruta: string): Array<{ id: string; slug: string }> {
  const lineas = readFileSync(ruta, "utf8").split(/\r?\n/).filter((l) => l.trim());
  const cabecera = lineas[0].split("\t").map((h) => h.trim().toLowerCase());
  const iId = cabecera.indexOf("id");
  const iDesc = cabecera.indexOf("descripción");
  const iEnlace = cabecera.indexOf("enlace");
  if (iId < 0 || iDesc < 0) {
    console.error("El TSV no tiene columnas 'id' y 'descripción'. Cabecera:", cabecera.join(", "));
    process.exit(1);
  }
  const items: Array<{ id: string; slug: string }> = [];
  const vistos = new Set<string>();
  for (const linea of lineas.slice(1)) {
    const cols = linea.split("\t");
    const id = (cols[iId] || "").trim();
    const desc = (cols[iDesc] || "").trim();
    if (!id || desc.length >= UMBRAL || vistos.has(id)) continue;
    vistos.add(id);
    // Los items "Encontrados por Google" llevan id numérico: el endpoint los
    // resuelve por el slug de la URL del producto.
    const enlace = (cols[iEnlace] || "").trim();
    const slug = enlace ? enlace.split("?")[0].split("/").filter(Boolean).pop() ?? "" : "";
    items.push({ id, slug });
  }
  return items;
}

interface RespuestaEndpoint {
  ok: boolean;
  id: string;
  generada: boolean;
  motivo?: string;
}

async function procesar(item: { id: string; slug: string }): Promise<{ estado: "generada" | "omitida" | "fallo"; detalle: string }> {
  for (let intento = 1; intento <= 3; intento++) {
    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${TOKEN}`,
        },
        body: JSON.stringify({ id: item.id, slug: item.slug }),
      });
      const data = (await res.json()) as RespuestaEndpoint;
      if (res.ok) {
        return data.generada
          ? { estado: "generada", detalle: "" }
          : { estado: "omitida", detalle: data.motivo ?? "" };
      }
      const motivo = data.motivo ?? JSON.stringify(data).slice(0, 120);
      if (res.status === 429 || res.status >= 500) {
        if (intento === 3) return { estado: "fallo", detalle: `HTTP ${res.status}: ${motivo}` };
        await new Promise((r) => setTimeout(r, 5000 * intento));
        continue;
      }
      return { estado: "fallo", detalle: `HTTP ${res.status}: ${motivo}` };
    } catch (e) {
      if (intento < 3) {
        await new Promise((r) => setTimeout(r, 5000 * intento));
        continue;
      }
      return { estado: "fallo", detalle: String(e) };
    }
  }
  return { estado: "fallo", detalle: "3 intentos agotados" };
}

async function main() {
  console.log("── Esencia de Belleza — Descripciones MC Batch ──");
  console.log(`CSV: ${CSV}`);
  console.log(`Endpoint: ${ENDPOINT}`);
  console.log(`Modo: ${DRY_RUN ? "dry-run (sin escritura)" : "escritura vía endpoint"} — umbral ${UMBRAL} caracteres`);

  const todos = cargarIds(CSV!);
  const items = todos.slice(DESDE, Number.isFinite(LIMITE) ? DESDE + LIMITE : undefined);
  console.log(`Descripciones < ${UMBRAL} chars en el CSV: ${todos.length} — a procesar: ${items.length}`);

  if (DRY_RUN) {
    console.log(`Primeros: ${items.slice(0, 10).map((i) => i.slug || i.id).join(", ")}${items.length > 10 ? "…" : ""}`);
    return;
  }

  let generadas = 0;
  let omitidas = 0;
  let fallos = 0;
  let hechos = 0;

  const cola = [...items];
  await Promise.all(Array.from({ length: CONCURRENCIA }, async () => {
    while (cola.length > 0) {
      const item = cola.shift();
      if (!item) break;
      const r = await procesar(item);
      if (r.estado === "generada") generadas++;
      else if (r.estado === "omitida") omitidas++;
      else { fallos++; console.error(`  ✗ ${item.slug || item.id.slice(0, 8)}: ${r.detalle}`); }
      hechos++;
      if (hechos % 25 === 0) {
        console.log(`  Progreso: ${hechos}/${items.length} — generadas ${generadas}, omitidas ${omitidas}, fallos ${fallos}`);
      }
    }
  }));

  console.log(`\n✓ Completado: ${generadas} generadas, ${omitidas} omitidas, ${fallos} fallos`);
}

main().catch((e) => { console.error(e); process.exit(1); });
