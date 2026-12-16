import { getPedidosResenasWhatsapp } from "@/actions/resenas";
import { ResenasWhatsappLista } from "@/components/admin/ResenasWhatsappLista";

export const dynamic = "force-dynamic";

export const metadata = { title: "Reseñas WhatsApp | Admin" };

export default async function AdminResenasWhatsappPage() {
  const pedidos = await getPedidosResenasWhatsapp();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Enviar reseñas por WhatsApp</h1>
        <p className="text-sm text-neutral-500 mt-1">
          Pedidos entregados en los últimos 30 días. Copia el enlace de reseña de cada producto o
          envíalo directamente por WhatsApp mientras charlas con el cliente.
        </p>
      </div>

      <ResenasWhatsappLista pedidos={pedidos} />
    </div>
  );
}
