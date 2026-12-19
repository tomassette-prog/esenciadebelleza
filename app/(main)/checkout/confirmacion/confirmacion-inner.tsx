"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import Script from "next/script";
import { useCarrito } from "@/context/CarritoContext";
import { confirmarPedidoCeca, confirmarPedidoStripe } from "@/actions/checkout";
import { capturarPagoPaypal } from "@/actions/paypal";
import { trackEventoMeta, trackEventoGA } from "@/components/layout/MetaPixel";

type Estado = "cargando" | "exito" | "error" | "pago_pendiente";

interface OrderData {
  orderId: string;
  email: string;
  metodo?: string;
  total?: string;
}

export default function ConfirmacionInner() {
  const searchParams = useSearchParams();
  const { vaciar, totalPrecio } = useCarrito();
  const [estado, setEstado] = useState<Estado>("cargando");
  const [orderData, setOrderData] = useState<OrderData | null>(null);
  const [pagoRealizado, setPagoRealizado] = useState(false);

  const compraRegistrada = useRef(false);

  useEffect(() => {
    const totalCompra = totalPrecio;
    function compraOk(transaccion: string) {
      if (compraRegistrada.current) return;
      compraRegistrada.current = true;
      trackEventoMeta("Purchase", { value: totalCompra.toFixed(2), currency: "EUR" });
      trackEventoGA("purchase", { transaction_id: transaccion, value: totalCompra, currency: "EUR" });
      vaciar();
    }
    const numOper   = searchParams.get("num_oper")    ?? "";
    const sessionId = searchParams.get("session_id")  ?? "";
    const resultado = searchParams.get("resultado")   ?? "";
    const metodo    = searchParams.get("metodo")      ?? "";
    const pedidoId  = searchParams.get("pedido")      ?? "";

    // Pago cancelado. Salvo en Cecabank: su confirmación la da la notificación
    // firmada del banco, y el retorno puede llegar como "ko" incluso con el pago
    // hecho (sesión antigua, cierre prematuro…), así que se verifica igualmente.
    const esCeca = Boolean(numOper) && metodo !== "paypal";
    if (resultado === "ko" && !esCeca) {
      setEstado("error");
      return;
    }

    // ── Flujo Contra reembolso ──────────────────────────────────────────────
    if (metodo === "contrarembolso" && pedidoId) {
      compraOk(pedidoId);
      setOrderData({ orderId: pedidoId, email: "" });
      setEstado("exito");
      return;
    }
    // ── Flujo Bizum ─────────────────────────────────────────────────────────
    if (metodo === "bizum" && pedidoId) {
      compraOk(pedidoId);
      setOrderData({ orderId: pedidoId, email: "", metodo: "bizum", total: searchParams.get("total") ?? "" });
      setEstado("exito");
      return;
    }
    // ── Flujo Stripe ────────────────────────────────────────────────────────
    if (sessionId) {
      confirmarPedidoStripe(sessionId).then(({ ok, email, pedidoId }) => {
        if (ok) {
          compraOk(pedidoId || sessionId);
          if (email && pedidoId) {
            setOrderData({ orderId: pedidoId, email });
          }
          setEstado("exito");
        } else {
          setEstado("error");
        }
      });
      return;
    }

    // ── Flujo PayPal ────────────────────────────────────────────────────────
    if (metodo === "paypal" && numOper) {
      capturarPagoPaypal(numOper).then((res) => {
        if (res.ok) {
          compraOk(numOper);
          setOrderData({ orderId: numOper, email: "" });
          setEstado("exito");
        } else {
          setEstado("error");
        }
      });
      return;
    }

    // ── Flujo Cecabank ──────────────────────────────────────────────────────
    if (!numOper) {
      setEstado("error");
      return;
    }

    // Si el cliente vuelve por la URL de éxito del TPV, el pago ya está hecho:
    // el mensaje acompaña la espera de la confirmación firmada del banco.
    if (resultado !== "ko") setPagoRealizado(true);

    // La notificación firmada del banco puede tardar: se consulta durante ~25 s
    // antes de dar el pago por pendiente de verificación. Nunca se pide al
    // cliente repetir el pago (riesgo de cobro doble).
    (async () => {
      try {
        for (let intento = 0; intento < 8; intento++) {
          const { ok, email, pedidoId } = await confirmarPedidoCeca(numOper);
          if (ok) {
            compraOk(numOper);
            if (email && pedidoId) {
              setOrderData({ orderId: pedidoId, email });
            }
            setEstado("exito");
            return;
          }
          if (intento < 7) await new Promise((r) => setTimeout(r, 3000));
        }
      } catch {
        // Sin conexión en mitad de la verificación: mismo estado que "sin confirmar"
      }
      setEstado("pago_pendiente");
    })();
  }, [searchParams, vaciar]);

  return (
    <main className="container-main py-20">
      <div className="max-w-lg mx-auto text-center">
        {estado === "cargando" && (
          <div className="flex flex-col items-center gap-4">
            <div className="w-12 h-12 border-2 border-neutral-300 border-t-neutral-900 rounded-full animate-spin" />
            <p className="text-sm text-neutral-500">
              {pagoRealizado ? "Pago realizado — confirmando con tu banco…" : "Verificando pago..."}
            </p>
            {pagoRealizado && (
              <p className="text-xs text-neutral-400">Solo unos segundos. No cierres esta página.</p>
            )}
          </div>
        )}

        {estado === "exito" && (
          <>
            {/* Google Customer Reviews opt-in */}
            {orderData && (
              <>
                <Script src="https://apis.google.com/js/platform.js?onload=renderOptIn" strategy="afterInteractive" />
<Script id="gcr-optin" strategy="afterInteractive" dangerouslySetInnerHTML={{
                  __html: `
                    window.renderOptIn = function() {
                      window.gapi.load('surveyoptin', function() {
                        window.gapi.surveyoptin.render(${JSON.stringify({
                          merchant_id: 5816732573,
                          order_id: orderData.orderId,
                          email: orderData.email,
                          delivery_country: "ES",
                          estimated_delivery_date: new Date(Date.now() + 4 * 86400000).toISOString().split('T')[0],
                        })});
                      });
                    }
                  `
                }} />
              </>
            )}
            <div className="w-16 h-16 bg-green-50 border border-green-200 rounded-full flex items-center justify-center mx-auto mb-6">
              <svg className="w-8 h-8 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4.5 12.75l6 6 9-13.5" />
              </svg>
            </div>
            <h1
              className="text-3xl font-light text-neutral-900 mb-3"
              style={{ fontFamily: "var(--font-cormorant)" }}
            >
              {orderData?.metodo === "bizum" ? "Pedido recibido — falta el pago" : "Pedido confirmado"}
            </h1>
            {orderData?.metodo === "bizum" ? (
              <div className="text-left bg-orange-50 border-2 border-orange-300 rounded-xl p-6 mb-6">
                <p className="font-semibold text-orange-900 mb-3">
                  📱 Para confirmar tu pedido, realiza el pago por Bizum
                </p>
                <p className="text-neutral-700 mb-1">
                  Envía <strong>{orderData.total ? `${orderData.total} €` : "el importe de tu pedido"}</strong> por Bizum al:
                </p>
                <p className="text-2xl font-bold text-orange-900 mb-3">622 00 44 08</p>
                <p className="text-neutral-700">
                  En el <strong>concepto</strong> indica tu número de pedido:{" "}
                  <strong>#{orderData.orderId.slice(0, 8).toUpperCase()}</strong>
                </p>
                <p className="text-xs text-neutral-500 mt-3">
                  Te hemos enviado estas instrucciones por email (si no las ves, revisa la carpeta de spam).
                  Tu pedido quedará confirmado en cuanto recibamos el Bizum.
                </p>
              </div>
            ) : (
              <>
                <p className="text-neutral-600 mb-2">
                  Recibirás un email de confirmación en los próximos minutos con el número de seguimiento y detalles de tu pedido.
                </p>
                <p className="text-sm text-neutral-500 mb-8">
                  Si no lo recibiste, revisa tu carpeta de spam.
                </p>
              </>
            )}
            <Link
              href="/"
              className="inline-block px-8 py-3 bg-rose-100 text-rose-900 rounded-full hover:bg-rose-200 transition-colors font-medium text-sm"
            >
              Volver a la tienda
            </Link>
          </>
        )}

        {estado === "pago_pendiente" && (
          <>
            <div className="w-16 h-16 bg-orange-50 border border-orange-200 rounded-full flex items-center justify-center mx-auto mb-6">
              <svg className="w-8 h-8 text-orange-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 6v6l4 2m6-2a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </div>
            <h1
              className="text-3xl font-light text-neutral-900 mb-3"
              style={{ fontFamily: "var(--font-cormorant)" }}
            >
              Tu pago está en verificación
            </h1>
            <p className="text-neutral-600 mb-2">
              Si has completado el pago, <strong>no lo repitas</strong>: lo estamos verificando con
              el banco y recibirás la confirmación por email en unos minutos.
            </p>
            <p className="text-sm text-neutral-500 mb-8">
              Si no has pagado o tienes cualquier duda, escríbenos y lo revisamos contigo.
            </p>
            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              <Link
                href="https://wa.me/34604825305"
                className="inline-block px-8 py-3 bg-rose-100 text-rose-900 rounded-full hover:bg-rose-200 transition-colors font-medium text-sm"
              >
                Contactar por WhatsApp
              </Link>
              <Link
                href="/"
                className="inline-block px-8 py-3 border border-neutral-300 text-neutral-700 rounded-full hover:border-neutral-500 transition-colors font-medium text-sm"
              >
                Volver a la tienda
              </Link>
            </div>
          </>
        )}

        {estado === "error" && (
          <>
            <div className="w-16 h-16 bg-red-50 border border-red-200 rounded-full flex items-center justify-center mx-auto mb-6">
              <svg className="w-8 h-8 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </div>
            <h1
              className="text-3xl font-light text-neutral-900 mb-3"
              style={{ fontFamily: "var(--font-cormorant)" }}
            >
              Pago no confirmado
            </h1>
            <p className="text-neutral-600 mb-8">
              No pudimos confirmar tu pago. Por favor, intenta de nuevo.
            </p>
            <Link
              href="/checkout"
              className="inline-block px-8 py-3 bg-rose-100 text-rose-900 rounded-full hover:bg-rose-200 transition-colors font-medium text-sm"
            >
              Volver al checkout
            </Link>
          </>
        )}
      </div>
    </main>
  );
}
