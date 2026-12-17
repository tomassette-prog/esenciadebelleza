import sharp from "sharp";

// Rótulo editorial de portada (mismo estilo que las portadas históricas del
// blog): título serif blanco, subtítulo corto y la firma "ESENCIA DE BELLEZA"
// abajo a la izquierda, sobre un degradado oscuro que garantiza legibilidad.
// El texto se compone con sharp: determinista y sin erratas de modelos.

const MARCA = "ESENCIA DE BELLEZA";

// Pila de fuentes con sustitución garantizada tanto en local (Windows) como
// en el runtime de Vercel (Linux): siempre caerá en alguna serif del sistema.
const SERIF = "Georgia, 'Liberation Serif', 'DejaVu Serif', 'Times New Roman', serif";
const SANS = "Arial, 'Liberation Sans', 'DejaVu Sans', sans-serif";

function escaparXml(t: string): string {
  return t
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Parte texto en líneas de como mucho `maxChars` caracteres, sin cortar palabras.
function partirEnLineas(texto: string, maxChars: number, maxLineas: number): string[] {
  const lineas: string[] = [];
  let actual = "";
  for (const palabra of texto.split(/\s+/)) {
    if (!actual) {
      actual = palabra;
    } else if (`${actual} ${palabra}`.length <= maxChars) {
      actual += ` ${palabra}`;
    } else {
      lineas.push(actual);
      actual = palabra;
      if (lineas.length === maxLineas) break;
    }
  }
  if (lineas.length < maxLineas && actual) lineas.push(actual);
  if (lineas.length === maxLineas) {
    // Si sobra texto, recortamos la última línea con elipsis.
    const resto = texto.split(/\s+/);
    const usado = lineas.join(" ").split(/\s+/).length;
    if (resto.length > usado) {
      let ultima = lineas[maxLineas - 1];
      while (`${ultima}…`.length > maxChars && ultima.includes(" ")) {
        ultima = ultima.slice(0, ultima.lastIndexOf(" "));
      }
      lineas[maxLineas - 1] = `${ultima}…`;
    }
  }
  return lineas;
}

export async function componerPortadaConTexto(
  imagen: Buffer,
  titulo: string,
  resumen?: string | null
): Promise<Buffer> {
  const meta = await sharp(imagen).metadata();
  const w = meta.width ?? 1536;
  const h = meta.height ?? 1024;
  const k = w / 1536; // escala respecto al lienzo de referencia 1536×1024

  const tituloLineas = partirEnLineas(titulo, 26, 3);
  const subtitulo = resumen?.trim() ? partirEnLineas(resumen.trim(), 44, 2)[0] : null;

  const margenX = Math.round(88 * k);
  const sizeTitulo = Math.round(64 * k);
  const altoLinea = Math.round(76 * k);
  const sizeSubtitulo = Math.round(29 * k);
  const sizeMarca = Math.round(21 * k);

  // Bloque de texto verticalmente centrado (como las portadas originales).
  const altoBloque =
    tituloLineas.length * altoLinea + (subtitulo ? Math.round(58 * k) : 0);
  const yInicio = Math.round((h - altoBloque) / 2 + sizeTitulo * 0.82);

  const textoTitulo = tituloLineas
    .map(
      (linea, i) =>
        `<text x="${margenX}" y="${yInicio + i * altoLinea}" font-family="${SERIF}" font-size="${sizeTitulo}" fill="#ffffff">${escaparXml(linea)}</text>`
    )
    .join("\n");

  const textoSubtitulo = subtitulo
    ? `<text x="${margenX}" y="${yInicio + tituloLineas.length * altoLinea + Math.round(24 * k)}" font-family="${SERIF}" font-size="${sizeSubtitulo}" fill="#f2e8d5">${escaparXml(subtitulo)}</text>`
    : "";

  const textoMarca = `<text x="${margenX}" y="${h - Math.round(72 * k)}" font-family="${SANS}" font-size="${sizeMarca}" letter-spacing="${Math.round(6 * k)}" fill="#ffffff">${MARCA}</text>`;

  const overlay = Buffer.from(`
    <svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="oscurecer" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#000000" stop-opacity="0.58"/>
          <stop offset="55%" stop-color="#000000" stop-opacity="0.22"/>
          <stop offset="100%" stop-color="#000000" stop-opacity="0.05"/>
        </linearGradient>
        <linearGradient id="pie" x1="0" y1="1" x2="0" y2="0">
          <stop offset="0%" stop-color="#000000" stop-opacity="0.45"/>
          <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <rect width="${w}" height="${h}" fill="url(#oscurecer)"/>
      <rect y="${Math.round(h * 0.62)}" width="${w}" height="${Math.round(h * 0.38)}" fill="url(#pie)"/>
      ${textoTitulo}
      ${textoSubtitulo}
      ${textoMarca}
    </svg>`);

  return sharp(imagen)
    .composite([{ input: overlay }])
    .jpeg({ quality: 85 })
    .toBuffer();
}
