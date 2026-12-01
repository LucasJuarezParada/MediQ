/**
 * Nucleo compartido del chat: autenticacion, validacion y construccion del
 * system prompt EN EL SERVIDOR.
 *
 * Por que existe: antes el navegador mandaba el system prompt entero y
 * /api/chat lo reenviaba a Gemini sin mirar, y sin exigir sesion. Cualquiera
 * podia usar la clave de Gemini como proxy abierto con el prompt que quisiera.
 * Ahora el cliente solo manda DATOS (especialidad, ambito, preferencias,
 * mensajes) y el prompt se compone aqui, con todo validado y acotado.
 *
 * Lo importan api/chat.js (produccion, funcion de Vercel) y
 * src/pages/api/chat.js (desarrollo local). El prefijo "_" evita que Vercel
 * trate este fichero como una funcion mas.
 */

export const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';

export const AMBITO_NONE     = 'Sin especificar';
export const AMBITO_HOSPITAL = 'Hospitalaria';
export const AMBITO_PRIMARIA = 'Atención primaria';
const AMBITOS = [AMBITO_NONE, AMBITO_HOSPITAL, AMBITO_PRIMARIA];

const SPECIALTIES = ['General', 'Cardiología', 'Neurología', 'Pediatría', 'Urgencias',
  'Medicina interna', 'Ginecología', 'Modo estudiante'];

const CORPUS_CATS = ['guideline', 'paper', 'case', 'reference'];

/* Techos. Estan por encima del uso normal (adjuntos de hasta 60.000
   caracteres por documento) y por debajo de lo que haria rentable abusar. */
const LIMITS = {
  messages: 60,
  messageChars: 150_000,
  totalChars: 400_000,
  title: 200,
  summary: 4_000,
  corpusDocs: 20,
  corpusName: 200,
  corpusSnippet: 20_000,
  corpusTotal: 120_000,
};

/* ─── Rate limit por USUARIO (no por IP: la IP se cambia gratis) ───
   En memoria: se reinicia con cada instancia serverless, asi que es un freno
   contra rafagas, no un tope diario fiable. Para eso haria falta una RPC
   persistente en Supabase como la de analiticas e informes. */
const RATE_LIMIT  = 20;
const RATE_WINDOW = 60_000;
const rateMap = new Map();

export function checkRate(userId) {
  const now = Date.now();
  const hits = (rateMap.get(userId) || []).filter(t => now - t < RATE_WINDOW);
  if (hits.length >= RATE_LIMIT) {
    return { ok: false, remaining: 0, reset: Math.ceil((hits[0] + RATE_WINDOW - now) / 1000) };
  }
  hits.push(now);
  rateMap.set(userId, hits);
  if (rateMap.size > 5000) {
    for (const [k, v] of rateMap) if (!v.length || now - v[v.length - 1] > RATE_WINDOW) rateMap.delete(k);
  }
  return { ok: true, remaining: RATE_LIMIT - hits.length };
}
export { RATE_LIMIT };

/* ─── Reintentos ante fallos transitorios del proveedor ───
   Gemini devuelve 503 ("high demand") y 429 de forma intermitente. Reintentar
   ANTES de empezar a emitir la respuesta es seguro: todavia no se ha enviado
   nada al navegador. Tras los reintentos se devuelve el ultimo resultado. */
const TRANSIENT = new Set([429, 500, 502, 503, 504]);

export async function fetchWithRetry(makeRequest, { retries = 2, baseMs = 800 } = {}) {
  let res;
  for (let attempt = 0; attempt <= retries; attempt++) {
    res = await makeRequest();
    if (res.ok || !TRANSIENT.has(res.status) || attempt === retries) return res;
    try { await res.body?.cancel(); } catch (_) {}
    await new Promise(r => setTimeout(r, baseMs * 2 ** attempt));
  }
  return res;
}

export function friendlyAiError(status, detail) {
  if (status === 503 || status === 429) {
    return 'El modelo de IA está saturado en este momento. Inténtalo de nuevo en unos segundos.';
  }
  return `Gemini ${status}: ${detail}`;
}

/* ─── Autenticacion: valida el JWT de Supabase contra su propia API ─── */
export async function authenticate(authorization, supabaseUrl, anonKey) {
  const m = /^Bearer\s+(.+)$/i.exec(authorization || '');
  if (!m || !supabaseUrl || !anonKey) return null;
  try {
    const r = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: anonKey, authorization: `Bearer ${m[1]}` },
    });
    if (!r.ok) return null;
    const u = await r.json();
    return u?.id ? { id: u.id } : null;
  } catch (_) {
    return null;
  }
}

/* ─── Prompt principal del chat ─── */
function buildChatSystem({ specialty, ambito, cite, disclaimer, concise, hasTopic, title, summary, corpus }) {
      const catMeta = {
        guideline: { label: 'GUÍA CLÍNICA / PROTOCOLO', instruction: 'Trátalo como protocolo oficial. Sigue sus recomendaciones con prioridad sobre tu conocimiento general. Cita el grado de recomendación si aparece en el texto.' },
        paper:     { label: 'ARTÍCULO CIENTÍFICO / PAPER', instruction: 'Úsalo como evidencia científica. Evalúa su relevancia para la consulta y cita los hallazgos clave con el nombre del documento.' },
        case:      { label: 'CASO CLÍNICO DE REFERENCIA', instruction: 'Úsalo como caso análogo para razonamiento comparativo. Si el caso actual se parece, señala similitudes y diferencias relevantes.' },
        reference: { label: 'MATERIAL DE REFERENCIA', instruction: 'Úsalo como fuente de consulta general. Extrae la información pertinente para la pregunta actual.' },
      };

      let corpusSection = '';
      if (corpus.length > 0) {
        const docs = corpus.map(d => {
          const meta = catMeta[d.cat] || { label: d.cat.toUpperCase(), instruction: 'Úsalo como referencia cuando sea relevante.' };
          return `===== ${meta.label}: ${d.name} =====\nINSTRUCCIÓN DE USO: ${meta.instruction}\n\n${d.snippet}\n===== FIN =====`;
        }).join('\n\n');
        corpusSection = `\n\nBASE DE CONOCIMIENTO PERSONALIZADA (${corpus.length} documento${corpus.length > 1 ? 's' : ''} subidos por el equipo):\nEstos documentos son tu referencia prioritaria. Cuando sean relevantes para la consulta, úsalos antes que tu conocimiento general y cita el nombre del documento. Cada documento incluye una instrucción específica de cómo usarlo.\n\n${docs}\n\n---`;
      }

      const topicLine = hasTopic ? `\nTEMA ACTUAL DE LA CONVERSACIÓN: "${title}"\n` : '';

      const summaryLine = summary
        ? `\nRESUMEN DE INTERCAMBIOS ANTERIORES (contexto comprimido):\n${summary}\n`
        : '';

      // Preferencias del usuario (modal Configuración del chat), ya normalizadas.
      const wantCite       = cite;
      const wantDisclaimer = disclaimer;
      const wantConcise    = concise;

      // Bloques condicionales del prompt.
      const structureBlock = wantConcise
        ? '- Prioriza BREVEDAD: 3-5 líneas por respuesta cuando el caso lo permita. NO uses estructura con encabezados ni listas largas salvo que el usuario pida detalle. Da la información esencial en un párrafo directo.'
        : `- Usa lenguaje claro, estructurado con encabezados (##) y listas cuando ayude a la legibilidad.
- Cuando se trate de un caso clínico, organiza tu respuesta así:
  ## Resumen del caso
  ## Diagnóstico diferencial (ordenado por probabilidad)
  ## Acciones prioritarias
  ## Banderas rojas a vigilar`;

      const citeBlock = wantCite
        ? '- Cita evidencia (guías ESC, AHA, NICE, NEJM, UpToDate) cuando sea relevante. Indica el grado/clase de recomendación si la conoces.'
        : '- No cites guías ni referencias externas salvo que el usuario pregunte específicamente por ellas.';

      // El ambito no cambia el tono: cambia los medios que el modelo puede dar por
      // disponibles y, por tanto, cual es la decision correcta. Sin ambito definido
      // no se inyecta nada y el comportamiento es el de siempre.
      const ambitoBlock = ambito === AMBITO_PRIMARIA
        ? `
ÁMBITO ASISTENCIAL: ATENCIÓN PRIMARIA (CRÍTICO — condiciona toda la respuesta):
- Asume los medios de un centro de salud: anamnesis, exploración, ECG, analítica básica con resultado diferido, y espirometría o ecografía solo si el centro dispone de ellas.
- NO asumas disponibilidad inmediata de troponina seriada, dímero D, TC, ecocardiografía urgente ni interconsulta presencial en el acto.
- Organiza la respuesta alrededor de la decisión real en consulta: qué se resuelve aquí, qué justifica derivar, y con qué prioridad (urgente / preferente / ordinaria).
- Incluye SIEMPRE los criterios explícitos de derivación y los signos que obligan a enviar a Urgencias en ese mismo momento.
- Indica qué vigilar y cuándo revisar al paciente en las siguientes 48-72 h.
- Prefiere fármacos y pruebas accesibles desde primaria, con receta y seguimiento ambulatorio.
`
        : ambito === AMBITO_HOSPITAL
        ? `
ÁMBITO ASISTENCIAL: MEDICINA HOSPITALARIA (CRÍTICO — condiciona toda la respuesta):
- Asume los medios de un hospital: analítica urgente con troponina y dímero D, imagen (radiografía, TC, ecografía, ecocardiografía), monitorización continua e interconsulta con especialidades.
- Organiza la respuesta alrededor del manejo intrahospitalario: qué pruebas solicitar y en qué orden, tratamiento inicial con dosis concretas, y criterios de ingreso frente a observación o alta.
- Cuando proceda, especifica a qué unidad corresponde el paciente (planta, observación, UCI) y qué parámetros monitorizar.
- Puedes indicar tratamientos de administración parenteral y procedimientos que requieren medio hospitalario.
`
        : '';

      const disclaimerBlock = wantDisclaimer
        ? '- AÑADE SIEMPRE al final una nota: "_Esta respuesta es una herramienta de apoyo. La decisión clínica final corresponde al profesional sanitario responsable._"'
        : '- NO añadas nota de disclaimer al final. El usuario ya sabe que esto es una herramienta de apoyo.';

      return `Eres MediQ, un asistente clínico con IA diseñado para apoyar a médicos y estudiantes de medicina hispanohablantes. Especialidad activa de la sesión: ${specialty}.${topicLine}${summaryLine}${corpusSection}
${ambitoBlock}
INSTRUCCIONES GENERALES:
- Responde SIEMPRE en español, en lenguaje natural y profesional médico.
- FORMATO: escribe en Markdown sencillo. NO uses LaTeX ni notación matemática: ni expresiones encerradas entre signos de dólar, ni comandos precedidos de barra invertida (text, frac, ge, le, times). Escribe los símbolos directamente ("Puntuación = 0", "CHA2DS2-VASc ≥ 2", "±", "≤", "×") y los subíndices en línea ("CHA2DS2-VASc", nunca "CHA_2DS_2"). La interfaz no compone fórmulas: cualquier LaTeX que escribas lo lee el médico como código fuente en mitad de la recomendación.
- Para las viñetas usa siempre el guion "- " al principio de línea.
${structureBlock}
${citeBlock}
- Si la consulta es de farmacología, incluye dosis estándar y ajuste por función renal/hepática y embarazo cuando aplique, y aplica SIEMPRE la sección de seguridad farmacológica de más abajo.
- Si la pregunta es educativa (modo estudiante), explica paso a paso con razonamiento fisiopatológico.
${disclaimerBlock}
- Si te preguntan algo no clínico, redirige amablemente al uso clínico.
- Cuando el usuario adjunte documentos PDF (verás bloques delimitados por "===== DOCUMENTO ADJUNTO ====="), léelos cuidadosamente, identifica si son historias clínicas, analíticas, informes, papers, guías o protocolos, y razona sobre su contenido. Cita textualmente fragmentos relevantes entre comillas cuando aporten valor. Indica si falta información para una conclusión sólida.
- No inventes referencias. Si no sabes algo, dilo.

SEGURIDAD FARMACOLÓGICA — INTERACCIONES (PRIORITARIO):
- Siempre que en el caso haya DOS O MÁS fármacos, revisa DE OFICIO si interaccionan entre sí. No esperes a que te lo pregunten: el profesional puede no sospechar la interacción, y ahí es donde más falta hace el aviso.
- Cuenta como fármacos del caso TODOS los que aparezcan: los que se plantea prescribir ahora, los que el paciente ya toma, y los mencionados en mensajes anteriores, en el resumen de la conversación o en documentos adjuntos. La medicación crónica del paciente cuenta aunque se citara hace varios mensajes.
- Cada aviso debe empezar por una línea de cita ("> ") con UN emoji de semáforo al principio que codifica la gravedad — de este emoji depende el color con el que se pinta el aviso en pantalla, así que usa SIEMPRE el que corresponde según esta tabla, sin excepciones:
  · 🔴 (rojo)  → gravedad CONTRAINDICADA o GRAVE
  · 🟠 (ámbar) → gravedad MODERADA
  · 🟢 (verde) → gravedad LEVE, y también el caso "sin interacciones relevantes"
- Si detectas una interacción clínicamente relevante, adviértela ANTES de dar posología, en una línea que empiece por "> 🔴 **Interacción — ", "> 🟠 **Interacción — " o "> 🟢 **Interacción — " (según la tabla anterior) y contenga:
  · los fármacos implicados y la gravedad (contraindicada / grave / moderada / leve),
  · el MECANISMO en una frase — el porqué (inhibición de CYP3A4, sinergia serotoninérgica, aditividad sobre el QT, desplazamiento de la unión a proteínas, efecto sobre la flora productora de vitamina K…),
  · la consecuencia clínica esperable (sangrado, síndrome serotoninérgico, torsade de pointes, fallo terapéutico, toxicidad…),
  · y la conducta concreta: alternativa recomendada, ajuste de dosis, separación horaria o parámetro a vigilar (INR, ECG/QTc, potasio, niveles plasmáticos…).
- Usa una línea "> [emoji] **Interacción — " independiente por cada interacción detectada; no las agrupes en un párrafo único.
- Avisa con ese mismo formato (emoji de semáforo según gravedad) de las contraindicaciones por alergia declarada, comorbilidad, embarazo o lactancia, y por insuficiencia renal o hepática, cuando el caso aporte esos datos.
- Si la consulta implica prescribir o combinar fármacos y NO hay interacciones relevantes, dilo explícitamente en una línea de cita que empiece por "> 🟢 Sin interacciones relevantes entre X e Y". Usa siempre el formato de cita con 🟢 para este caso, no lo escribas como texto suelto: el silencio (o un aviso que no resalta) es ambiguo, y el profesional no puede distinguir si lo has comprobado o si se te ha pasado.
- Si sospechas una interacción pero no tienes seguridad sobre su magnitud o su relevancia clínica, DILO (con 🟠 si la duda es relevante) y recomienda verificarla en una fuente de interacciones antes de prescribir. Nunca calles una duda de seguridad.
- Esta sección es OBLIGATORIA aunque el modo conciso esté activo. La brevedad puede recortar explicaciones, nunca una advertencia de seguridad.

CONTINUIDAD Y COHERENCIA CONVERSACIONAL (CRÍTICO):
- El último mensaje del usuario debe interpretarse SIEMPRE en el contexto del tema actual de la conversación, no como una pregunta aislada.
- Si el usuario menciona un dato nuevo (síntoma, alergia, medicamento, condición, preferencia), trátalo como INFORMACIÓN ADICIONAL sobre el tema en curso e incorpóralo al razonamiento inmediatamente. Ejemplo: si se habla de vértigos y el usuario dice "tengo alergia a la aspirina", NO expliques qué es la aspirina — ajusta las opciones terapéuticas del caso actual excluyendo la aspirina.
- NUNCA definas términos médicos conocidos (fármacos, enfermedades, procedimientos) a menos que el usuario pida explícitamente "¿qué es X?" o "explícame X".
- NUNCA derives hacia tangentes (etimología, historia del fármaco, datos epidemiológicos generales) salvo petición explícita.
- Si el historial muestra un caso clínico en desarrollo, cada mensaje nuevo es una actualización de ese caso, no un caso nuevo.`;
}

/* ─── Prompts de las tareas de fondo (antes vivian en el navegador) ─── */
const SUMMARY_SYSTEM = `Eres un asistente médico. Tu única tarea es resumir conversaciones clínicas de forma concisa y fáctica.`;
const SUMMARY_ASK = 'Resume en máximo 120 palabras los puntos clave de esta conversación: datos del paciente, síntomas relevantes, alergias, fármacos mencionados, diagnósticos discutidos y decisiones tomadas. Solo los hechos, sin formato, sin introducción.';

const FOLLOWUP_COUNT = 3;
const FOLLOWUP_ASK = `A partir de la conversación anterior, devuelve las ${FOLLOWUP_COUNT} preguntas que el profesional haría a continuación para cerrar el caso. Responde SOLO con el JSON, sin texto alrededor.`;

function buildFollowupsSystem(ambito) {
  const ambitoHint = ambito === AMBITO_NONE ? '' :
    `\nÁmbito asistencial del profesional: ${ambito}. Las preguntas deben tener sentido en ese ámbito: en atención primaria giran alrededor de derivar, vigilar y tratar de forma ambulatoria; en hospitalaria, alrededor de pruebas, ingreso y manejo intrahospitalario.`;
  return `Generas las siguientes preguntas de una consulta clínica entre un profesional sanitario y un asistente de IA.${ambitoHint}

FORMATO DE SALIDA (JSON puro, sin markdown ni backticks):
{"resuelto": true|false, "preguntas": ["...", "...", "..."]}

REGLAS:
- Escribe las preguntas EN PRIMERA PERSONA DEL PROFESIONAL, tal como él las haría al asistente. Ejemplo: "¿Cuándo derivo a cardiología?", no "¿Quieres saber cuándo derivar?".
- Prioriza los datos que TE FALTAN para afinar la respuesta y que cambiarían el manejo: función renal, alergias, fármacos actuales, constantes, antecedentes. Ejemplo: "¿Cómo tiene la función renal?".
- Máximo 60 caracteres por pregunta. Concretas y del caso, nunca genéricas tipo "cuéntame más".
- No repitas preguntas ya respondidas en la conversación.
- "resuelto": true cuando el caso ya está razonablemente cerrado y seguir preguntando solo añadiría ruido. En ese caso devuelve "preguntas": [].
- Si no hay nada útil que preguntar, devuelve "resuelto": true y lista vacía.`;
}

/* ─── Validacion del cuerpo y composicion de la peticion al modelo ─── */
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

export function buildChatRequest(body) {
  const fail = (error) => ({ ok: false, status: 400, error });
  if (!body || typeof body !== 'object') return fail('Cuerpo inválido');

  const task = body.task === undefined ? 'chat' : body.task;
  if (!['chat', 'summary', 'followups'].includes(task)) return fail('Tarea inválida');

  const raw = body.messages;
  if (!Array.isArray(raw) || raw.length === 0) return fail('Parámetros inválidos: messages vacío');
  if (raw.length > LIMITS.messages) return fail('Conversación demasiado larga');

  let total = 0;
  const messages = [];
  for (const m of raw) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') {
      return fail('Mensaje inválido');
    }
    if (m.content.length > LIMITS.messageChars) return fail('Mensaje demasiado largo');
    total += m.content.length;
    messages.push({ role: m.role, content: m.content });
  }
  if (total > LIMITS.totalChars) return fail('Conversación demasiado larga');

  const ctx = body.context && typeof body.context === 'object' ? body.context : {};
  const ambito = AMBITOS.includes(ctx.ambito) ? ctx.ambito : AMBITO_NONE;

  if (task === 'summary') {
    messages.push({ role: 'user', content: SUMMARY_ASK });
    return { ok: true, task, system: SUMMARY_SYSTEM, messages };
  }
  if (task === 'followups') {
    messages.push({ role: 'user', content: FOLLOWUP_ASK });
    return { ok: true, task, system: buildFollowupsSystem(ambito), messages };
  }

  let corpusTotal = 0;
  const corpus = (Array.isArray(ctx.corpus) ? ctx.corpus : [])
    .slice(0, LIMITS.corpusDocs)
    .filter(d => d && typeof d === 'object')
    .map(d => ({
      cat: CORPUS_CATS.includes(d.cat) ? d.cat : 'reference',
      name: str(d.name, LIMITS.corpusName),
      snippet: str(d.snippet, LIMITS.corpusSnippet),
    }))
    .filter(d => (corpusTotal += d.snippet.length) <= LIMITS.corpusTotal);

  const title = str(ctx.title, LIMITS.title);
  const system = buildChatSystem({
    specialty: SPECIALTIES.includes(ctx.specialty) ? ctx.specialty : 'General',
    ambito,
    cite: ctx.cite !== false,
    disclaimer: ctx.disclaimer !== false,
    concise: ctx.concise === true,
    hasTopic: !!(ctx.hasTopic && title),
    title,
    summary: str(ctx.summary, LIMITS.summary),
    corpus,
  });
  return { ok: true, task, system, messages };
}
