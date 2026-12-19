import { NextRequest, NextResponse } from "next/server";

export const maxDuration = 60;

// TEMPORAL — genera una imagen con el modelo de imagen del blog (Gemini) para la
// tarjeta de felicitación. Borrar este archivo tras usarlo.
export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.get("key") !== "gen-imagen-2026") {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const prompt = req.nextUrl.searchParams.get("prompt") ?? "";
  const ratio = req.nextUrl.searchParams.get("ratio") ?? "2:3";
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !prompt) {
    return NextResponse.json({ error: "falta prompt o GEMINI_API_KEY" }, { status: 400 });
  }

  const modelo = process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image";
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Referer: "https://esenciadebelleza.es" },
      signal: AbortSignal.timeout(55_000),
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: ratio } },
      }),
    }
  );
  if (!res.ok) {
    return NextResponse.json({ error: `Gemini ${res.status}` }, { status: 502 });
  }

  const data = await res.json();
  const part = (data.candidates?.[0]?.content?.parts ?? []).find(
    (p: { inlineData?: { data?: string } }) => p.inlineData?.data
  );
  if (!part) return NextResponse.json({ error: "sin imagen en la respuesta" }, { status: 502 });

  return new NextResponse(Buffer.from(part.inlineData.data, "base64"), {
    headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
  });
}
