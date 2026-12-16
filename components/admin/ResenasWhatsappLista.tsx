"use client";

import { useState } from "react";
import type { PedidoResenaWhatsapp, ProductoResenaWhatsapp } from "@/actions/resenas";

// Lista de pedidos entregados con enlace de reseña por producto: copiar
// enlace o abrir WhatsApp con el mensaje preparado.

function normalizarTelefono(telefono: string | null): string | null {
  if (!telefono) return null;
  const digitos = telefono.replace(/\D/g, "").replace(/^00/, "");
  if (!digitos) return null;
  // Los números móviles españoles se guardan sin prefijo internacional
  if (digitos.length === 9) return `34${digitos}`;
  return digitos;
}

function mensajeWhatsApp(producto: string, enlace: string): string {
  return `Hola 👋 ¿Qué tal te ha ido con ${producto}? Si tienes un minuto, tu reseña nos ayuda mucho: ${enlace} ¡Gracias!`;
}

function AccionesProducto({
  producto,
  telefono,
}: {
  producto: ProductoResenaWhatsapp;
  telefono: string | null;
}) {
  const [copiado, setCopiado] = useState(false);
  const destino = normalizarTelefono(telefono);
  const texto = encodeURIComponent(mensajeWhatsApp(producto.nombre, producto.enlace));
  const waHref = destino
    ? `https://wa.me/${destino}?text=${texto}`
    : `https://wa.me/?text=${texto}`;

  const copiar = async () => {
    try {
      await navigator.clipboard.writeText(producto.enlace);
    } catch {
      // Sin API de portapapeles (http, navegadores antiguos): seleccionar el texto
      const input = document.createElement("input");
      input.value = producto.enlace;
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      document.body.removeChild(input);
    }
    setCopiado(true);
    setTimeout(() => setCopiado(false), 2000);
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={copiar}
        className="text-xs px-3 py-1.5 border border-neutral-200 hover:bg-neutral-100 transition-colors"
      >
        {copiado ? "¡Copiado! ✓" : "Copiar enlace"}
      </button>
      <a
        href={waHref}
        target="_blank"
        rel="noopener noreferrer"
        className="text-xs px-3 py-1.5 bg-[#25D366] text-white hover:bg-[#1ebe5b] transition-colors"
      >
        {destino ? "Enviar por WhatsApp" : "Enviar por WhatsApp (sin teléfono)"}
      </a>
    </div>
  );
}

export function ResenasWhatsappLista({ pedidos }: { pedidos: PedidoResenaWhatsapp[] }) {
  const [ocultarConResena, setOcultarConResena] = useState(false);

  const pedidosVisibles = pedidos
    .map((p) => ({
      ...p,
      productos: ocultarConResena ? p.productos.filter((prod) => !prod.resenaRecibida) : p.productos,
    }))
    .filter((p) => p.productos.length > 0);

  return (
    <div className="space-y-6">
      <label className="flex items-center gap-2 text-sm text-neutral-600 cursor-pointer w-fit">
        <input
          type="checkbox"
          checked={ocultarConResena}
          onChange={(e) => setOcultarConResena(e.target.checked)}
          className="accent-neutral-900"
        />
        Ocultar productos con reseña recibida
      </label>

      {pedidosVisibles.length === 0 ? (
        <p className="text-sm text-neutral-500">
          {pedidos.length === 0
            ? "No hay pedidos entregados en los últimos 30 días."
            : "Todos los productos de estos pedidos tienen reseña recibida."}
        </p>
      ) : (
        <div className="space-y-4">
          {pedidosVisibles.map((pedido) => (
            <div key={pedido.id} className="rounded-lg border border-neutral-200 bg-white p-5 space-y-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-sm font-medium text-neutral-900">
                  {pedido.referencia}{" "}
                  <span className="text-xs text-neutral-400 font-normal">· {pedido.fecha}</span>
                </p>
                <p className="text-xs text-neutral-500">
                  {pedido.email}
                  {pedido.telefono && <span> · 📞 {pedido.telefono}</span>}
                </p>
              </div>

              <div className="divide-y divide-neutral-100">
                {pedido.productos.map((producto) => (
                  <div key={producto.productoId} className="flex flex-wrap items-center justify-between gap-3 py-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <p className="text-sm text-neutral-800 truncate">{producto.nombre}</p>
                      {producto.resenaRecibida && (
                        <span className="shrink-0 text-[10px] px-2 py-0.5 rounded-full bg-green-100 text-green-800">
                          Reseña recibida
                        </span>
                      )}
                    </div>
                    <AccionesProducto producto={producto} telefono={pedido.telefono} />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
