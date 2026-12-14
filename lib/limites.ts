// Límite de unidades por producto y canal para pedidos grandes.
// El tope protege el stock: un pedido voluminoso con producto dañado o
// caducado deja la línea sin cubrir, así que los volúmenes se atienden
// por WhatsApp antes de confirmarlos.
export const MAX_UNIDADES_POR_PRODUCTO = 4;

export const WHATSAPP_NUM = "34604825305";
export const WHATSAPP_URL = `https://wa.me/${WHATSAPP_NUM}`;

export function mensajeMaxUnidades(nombre: string, cantidad: number): string {
  return `"${nombre}" tiene ${cantidad} unidades. El máximo es ${MAX_UNIDADES_POR_PRODUCTO} por producto. Si necesitas más cantidad, indícanoslo por WhatsApp.`;
}
