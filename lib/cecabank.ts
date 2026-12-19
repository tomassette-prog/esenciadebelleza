/**
 * lib/cecabank.ts
 *
 * Integración con Cecabank TPV Virtual (pasarela de pago por tarjeta).
 * Documentación: https://pgw.ceca.es
 *
 * Flujo:
 *  1. generarCamposCeca()  → cliente hace POST a la URL del TPV
 *  2. Cecabank procesa el pago y redirige a URL_OK / URL_NOK
 *  3. verificarFirmaCeca() → confirmación del resultado en URL_OK
 */
import * as crypto from "crypto";

const CECA_GATEWAY_URL = "https://pgw.ceca.es/tpvweb/tpv/compra.action";

/** Código numérico legible para Num_operacion: MMDDHHmmss (10 dígitos) */
export function generarNumOper(): string {
  const now = new Date();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const min = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${mm}${dd}${hh}${min}${ss}`;
}

/** Rellena con ceros a la izquierda, igual que PHP str_pad($v, $len, '0', STR_PAD_LEFT) */
function pad(value: string, length: number): string {
  return value.padStart(length, "0");
}

function firma(partes: string[]): string {
  const clave   = process.env.CECA_SECRET_KEY!.trim();
  const cifrado = process.env.CECA_CIFRADO ?? "SHA2"; // SHA1 o SHA2
  const joined  = partes.join("");

  if (cifrado === "SHA2") {
    const raw = clave + joined.replace(/&amp;/g, "&");
    return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
  }
  // SHA1: tal cual, igual que el plugin oficial de Cecabank
  return crypto.createHash("sha1").update(clave + joined, "utf8").digest("hex");
}

// ── Generar campos para el formulario POST al TPV ─────────────────────────────
export function generarCamposCeca(params: {
  numOper:         string;
  importeCentimos: number;   // ej: 1595 para €15,95
  urlOk:           string;
  urlNok:          string;
  urlNot?:         string;   // URL de notificación server-to-server (opcional)
}): { gatewayUrl: string; campos: Record<string, string> } {
  const { numOper, importeCentimos, urlOk, urlNok } = params;
  const urlNot = params.urlNot ?? "https://esenciadebelleza.es/api/ceca/notificacion";

  // Campos de credenciales con padding obligatorio (igual que el plugin PHP oficial)
  const merchantId  = pad(process.env.CECA_MERCHANT_ID!,  9);
  const acquirerBin = pad(process.env.CECA_ACQUIRER_BIN!, 10);
  const terminalId  = pad(process.env.CECA_TERMINAL_ID!,  8);
  const importe     = String(importeCentimos);
  const tipoMoneda  = "978"; // EUR
  const exponente   = "2";
  const cifrado     = process.env.CECA_CIFRADO ?? "SHA2";

  // La firma se calcula con los valores ya rellenos
  const f = firma([
    merchantId, acquirerBin, terminalId,
    numOper, importe, tipoMoneda, exponente,
    cifrado, urlOk, urlNok,
  ]);

  return {
    gatewayUrl: CECA_GATEWAY_URL,
    campos: {
      MerchantID:     merchantId,
      AcquirerBIN:    acquirerBin,
      TerminalID:     terminalId,
      URL_OK:         urlOk,
      URL_NOK:        urlNok,
      URL_NOT:        urlNot,   // Notificación server-to-server
      Firma:          f,
      Cifrado:        cifrado,
      Num_operacion:  numOper,
      Importe:        importe,
      TipoMoneda:     tipoMoneda,
      Exponente:      exponente,
      Pago_soportado: "SSL",
      Idioma:         "1",
    },
  };
}

// ── Verificar la firma que Cecabank envía en la respuesta ─────────────────────
export function verificarFirmaCeca(params: {
  merchantId:  string;
  acquirerBin: string;
  terminalId:  string;
  numOper:     string;
  importe:     string;
  tipoMoneda:  string;
  exponente:   string;
  referencia:  string;
  firmaRecibida: string;
}): boolean {
  const { merchantId, acquirerBin, terminalId, numOper, importe,
          tipoMoneda, exponente, referencia, firmaRecibida } = params;

  const base = [
    pad(merchantId, 9), pad(acquirerBin, 10), pad(terminalId, 8),
    numOper, importe, tipoMoneda, exponente, referencia,
  ];
  const cifrado = process.env.CECA_CIFRADO ?? "SHA2";

  // Según la versión de la especificación de Cecabank, la firma de la respuesta
  // incluye o no el campo Cifrado al final. Se aceptan ambas: solo quien tiene
  // la clave secreta puede producir cualquiera de las dos.
  const candidatas = [firma(base), firma([...base, cifrado])];

  try {
    const recibida = Buffer.from(firmaRecibida.toUpperCase());
    return candidatas.some((c) =>
      recibida.length === Buffer.from(c).length &&
      crypto.timingSafeEqual(recibida, Buffer.from(c))
    );
  } catch {
    return false;
  }
}
