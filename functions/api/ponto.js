const SESSION_COOKIE = "rh_italia_session";
const FUSO_BRASILIA_MS = 3 * 60 * 60 * 1000;   // Brasília = UTC-3
const JORNADA_MAX_MS = 24 * 60 * 60 * 1000;    // ponto aberto há mais de 24h é tratado como esquecido

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

async function verificarSessao(request, secret) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(
    new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`)
  );

  if (!match) return null;

  const partes = match[1].split(".");
  if (partes.length !== 2) return null;

  const [payload, assinatura] = partes;

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );

    const valida = await crypto.subtle.verify(
      "HMAC",
      key,
      decodeBase64Url(assinatura),
      new TextEncoder().encode(payload)
    );

    if (!valida) return null;

    const dados = JSON.parse(
      new TextDecoder().decode(decodeBase64Url(payload))
    );

    if (!dados.sub || !dados.exp || dados.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }

    return dados;
  } catch {
    return null;
  }
}

// Meia-noite de hoje no horário de Brasília, em milissegundos UTC
function inicioDoDia(agoraMs) {
  return Math.floor((agoraMs - FUSO_BRASILIA_MS) / 86400000) * 86400000 + FUSO_BRASILIA_MS;
}

async function consultar(db, sql, ...params) {
  try {
    const resultado = await db.prepare(sql).bind(...params).all();
    return resultado.results || [];
  } catch (error) {
    console.error("Consulta falhou:", error?.message || error);
    return null;
  }
}

const TEXTO_EVENTO = {
  inicio: "iniciou o ponto",
  pausa: "entrou em pausa",
  retorno: "retornou da pausa",
  encerramento: "encerrou o ponto"
};

export async function onRequestGet({ request, env }) {
  if (!env.DB || !env.RH_SESSION_SECRET) {
    return json({ erro: "Servidor não configurado." }, 503);
  }

  const sessao = await verificarSessao(request, env.RH_SESSION_SECRET);
  if (!sessao) return json({ erro: "Sessão inválida ou expirada." }, 401);

  try {
    const db = env.DB;
    const agora = Date.now();
    const diaIso = new Date(inicioDoDia(agora)).toISOString();

    const [membrosDb, jornadas, ultimosEventos, fotosDb, eventos] = await Promise.all([
      consultar(db, "SELECT passaporte, nome, cargo FROM membros"),
      consultar(
        db,
        `SELECT id, passaporte, nome_membro, cargo_membro, inicio_em, encerramento_em, status
         FROM ponto_jornadas
         WHERE status = 'em_andamento' OR inicio_em >= ? OR encerramento_em >= ?`,
        diaIso, diaIso
      ),
      consultar(
        db,
        `SELECT jornada_id, tipo, registrado_em
         FROM ponto_eventos
         WHERE id IN (
           SELECT MAX(id) FROM ponto_eventos
           WHERE jornada_id IN (SELECT id FROM ponto_jornadas WHERE status = 'em_andamento')
           GROUP BY jornada_id
         )`
      ),
      consultar(db, "SELECT passaporte, foto FROM membros WHERE foto IS NOT NULL AND foto != ''"),
      consultar(
        db,
        `SELECT e.tipo, e.registrado_em, j.nome_membro
         FROM ponto_eventos e
         JOIN ponto_jornadas j ON j.id = e.jornada_id
         ORDER BY e.id DESC
         LIMIT 12`
      )
    ]);

    if (jornadas === null) {
      return json({ erro: "Não foi possível consultar o ponto." }, 500);
    }

    // 1) Quem existe: cadastro de membros + qualquer um que já tenha ponto hoje
    const pessoas = new Map();

    for (const m of membrosDb || []) {
      const p = String(m.passaporte ?? "").trim();
      if (!p) continue;
      pessoas.set(p, { passaporte: p, nome: m.nome, cargo: m.cargo });
    }

    for (const j of jornadas) {
      const p = String(j.passaporte ?? "").trim();
      if (p && !pessoas.has(p)) {
        pessoas.set(p, { passaporte: p, nome: j.nome_membro, cargo: j.cargo_membro });
      }
    }

    // 2) Situação de ponto de cada um
    const ultimoPorJornada = new Map();
    for (const e of ultimosEventos || []) ultimoPorJornada.set(e.jornada_id, e);

    const fotoPorPassaporte = new Map();
    for (const f of fotosDb || []) fotoPorPassaporte.set(String(f.passaporte), f.foto);

    const situacao = new Map();
    const sit = (p) => {
      if (!situacao.has(p)) situacao.set(p, { aberta: null, presenteHoje: false, saida: null });
      return situacao.get(p);
    };

    for (const j of jornadas) {
      const p = String(j.passaporte ?? "").trim();
      if (!p) continue;
      const s = sit(p);
      const inicioMs = Date.parse(j.inicio_em);

      if (j.status === "em_andamento") {
        if (Number.isFinite(inicioMs) && agora - inicioMs <= JORNADA_MAX_MS) {
          if (!s.aberta || inicioMs > Date.parse(s.aberta.inicio_em)) s.aberta = j;
          s.presenteHoje = true;
        }
      } else if (j.status === "encerrado") {
        if (j.inicio_em >= diaIso || (j.encerramento_em && j.encerramento_em >= diaIso)) {
          s.presenteHoje = true;
        }
        if (j.encerramento_em && j.encerramento_em >= diaIso) {
          if (!s.saida || j.encerramento_em > s.saida) s.saida = j.encerramento_em;
        }
      }
    }

    const membros = [...pessoas.values()].map((pessoa) => {
      const s = situacao.get(pessoa.passaporte);
      let status = "offline";
      let desde = null;
      let pausaDesde = null;

      if (s?.aberta) {
        const ultimo = ultimoPorJornada.get(s.aberta.id);
        desde = s.aberta.inicio_em;
        if (ultimo?.tipo === "pausa") {
          status = "pausa";
          pausaDesde = ultimo.registrado_em;
        } else {
          status = "online";
        }
      }

      return {
        passaporte: pessoa.passaporte,
        nome: String(pessoa.nome || "Integrante"),
        cargo: String(pessoa.cargo || "Membro"),
        foto: fotoPorPassaporte.get(pessoa.passaporte) || null,
        status,
        presenteHoje: Boolean(s?.presenteHoje),
        desde,
        pausaDesde,
        saida: status === "offline" ? (s?.saida || null) : null
      };
    });

    const atividade = (eventos || [])
      .filter((e) => TEXTO_EVENTO[e.tipo])
      .map((e) => ({
        texto: `${e.nome_membro || "Um membro"} ${TEXTO_EVENTO[e.tipo]}`,
        quando: e.registrado_em
      }));

    return json({
      ok: true,
      agora: new Date(agora).toISOString(),
      eu: {
        passaporte: String(sessao.sub),
        nome: sessao.nome,
        cargo: sessao.cargo,
        foto: fotoPorPassaporte.get(String(sessao.sub)) || null
      },
      resumo: { ticketsAbertos: 0, metasPendentes: 0 },
      membros,
      tickets: [],
      metas: [],
      atividade
    });
  } catch (error) {
    console.error("Erro no painel:", error);
    return json({ erro: "Não foi possível carregar o painel." }, 500);
  }
      }
