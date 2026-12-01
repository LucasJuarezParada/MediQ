/**
 * Proxy del chat hacia Gemini. ESTE es el endpoint que sirve /api/chat en
 * produccion.
 *
 * OJO — hay DOS ficheros para la misma ruta y no son intercambiables:
 *   · este, api/chat.js, funcion serverless de Vercel, es el que responde
 *     en produccion (Vercel enruta /api/* a esta carpeta antes que a Astro);
 *   · src/pages/api/chat.js, ruta de Astro, es el que responde en local con
 *     `npm run dev`, donde las funciones de esta carpeta no se ejecutan.
 * Si cambias el proveedor o el modelo, cambialo en LOS DOS o produccion y
 * local dejaran de comportarse igual.
 *
 * Se usa la capa compatible con OpenAI de Gemini en vez de su API nativa a
 * proposito: mantiene identico el formato de streaming (data: {...} con
 * choices[0].delta.content), que es justo lo que parsea el cliente en
 * chat.astro. Con la API nativa habria que reescribir tambien ese parseo.
 *
 * Seguridad: exige sesion de Supabase (Authorization: Bearer <access_token>) y
 * NO acepta system prompt del cliente: lo compone el servidor a partir de datos
 * validados (ver _lib/chat-core.js). Sin esto era un proxy abierto a Gemini.
 *
 * Requiere GEMINI_API_KEY en las variables de entorno de Vercel. Sin ella
 * responde 500 con un mensaje explicito: no hay fallback a otro proveedor,
 * para que siempre se sepa que modelo contesto.
 */
import { GEMINI_URL, RATE_LIMIT, authenticate, buildChatRequest, checkRate, fetchWithRetry, friendlyAiError } from './_lib/chat-core.js';

/* El modelo se puede fijar con la variable GEMINI_MODEL sin tocar codigo.
   No es un lujo: Google retira modelos para cuentas nuevas sin previo aviso
   —'gemini-2.5-flash' dejo de servirse asi, con un 404 en produccion— y
   cuando pasa conviene poder cambiarlo desde Vercel en un minuto en vez de
   esperar a un deploy.

   Por defecto se usa el alias 'latest', que Google mantiene apuntando al
   Flash vigente, precisamente para no quedarse anclado a una version
   retirada. Si hiciera falta uno concreto, ponerlo en GEMINI_MODEL. */
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';

/* Techo de tokens de la respuesta. Heredamos 2048 de la epoca de Llama y con
   Gemini se quedo corto: estos modelos razonan internamente antes de
   contestar y ESOS tokens cuentan contra el mismo presupuesto, asi que el
   razonamiento se comia casi todo y la respuesta se cortaba a media frase
   (finish_reason: "length" con apenas 300 caracteres visibles).

   Se sube el techo en vez de recortar el razonamiento a proposito: en una
   herramienta de apoyo clinico, el razonamiento es justo lo que aporta
   valor en un diferencial. Configurable por si hiciera falta ajustarlo. */
const MAX_TOKENS = Number(process.env.GEMINI_MAX_TOKENS) || 8192;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const user = await authenticate(
    req.headers.authorization,
    process.env.PUBLIC_SUPABASE_URL,
    process.env.PUBLIC_SUPABASE_ANON_KEY,
  );
  if (!user) {
    return res.status(401).json({ error: 'Inicia sesión para usar el chat.' });
  }

  const rate = checkRate(user.id);
  res.setHeader('X-RateLimit-Limit',     String(RATE_LIMIT));
  res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
  if (!rate.ok) {
    res.setHeader('Retry-After', String(rate.reset));
    return res.status(429).json({
      error: `Demasiadas peticiones. Espera ${rate.reset}s antes de volver a intentarlo.`,
    });
  }

  const built = buildChatRequest(req.body);
  if (!built.ok) {
    return res.status(built.status).json({ error: built.error });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'El servidor no está configurado: falta GEMINI_API_KEY.' });
  }

  const aiMessages = [
    { role: 'system', content: built.system },
    ...built.messages,
  ];

  let aiRes;
  try {
    aiRes = await fetchWithRetry(() => fetch(GEMINI_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: GEMINI_MODEL,
        messages: aiMessages,
        max_tokens: MAX_TOKENS,
        stream: true,
      }),
    }));
  } catch (err) {
    console.error('[/api/chat] fetch error:', err);
    return res.status(500).json({ error: String(err.message || err) });
  }

  if (!aiRes.ok) {
    // El cuerpo de error puede no ser JSON (502/504 de un proxy, HTML de
    // error). Leerlo como texto primero evita que un fallo del proveedor se
    // convierta aqui en un throw sin mensaje util.
    const raw = await aiRes.text();
    let msg = raw;
    try { const j = JSON.parse(raw); msg = (Array.isArray(j) ? j[0] : j)?.error?.message || raw; } catch (_) {}
    console.error('[/api/chat] Gemini error', aiRes.status, msg);
    return res.status(aiRes.status).json({ error: friendlyAiError(aiRes.status, msg) });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const reader = aiRes.body.getReader();
  const decoder = new TextDecoder();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(decoder.decode(value, { stream: true }));
    }
  } catch (err) {
    console.error('[/api/chat] stream error:', err);
  } finally {
    res.end();
  }
}
