const SESSION_COOKIE = "rh_italia_session";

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

function exigirAmbiente(env) {
  return Boolean(env.DB && env.RH_SESSION_SECRET);
}

async function buscarMembro(db, passaporte) {
  return db.prepare(`
    SELECT passaporte, nome, cargo
    FROM membros
    WHERE passaporte = ?
    LIMIT 1
  `).bind(passaporte).first();
}

async function estadoPonto(db, passaporte) {
  const jornada = await db.prepare(`
    SELECT *
    FROM ponto_jornadas
    WHERE passaporte = ?
      AND status = 'em_andamento'
    ORDER BY id DESC
    LIMIT 1
  `).bind(passaporte).first();

  const historico = await db.prepare(`
    SELECT *
    FROM ponto_jornadas
    WHERE passaporte = ?
    ORDER BY id DESC
    LIMIT 30
  `).bind(passaporte).all();

  return {
    jornada: jornada || null,
    historico: historico.results || []
  };
}

export async function onRequestGet({ request, env }) {
  if (!exigirAmbiente(env)) {
    return json({ erro: "Servidor não configurado." }, 503);
  }

  const sessao = await verificarSessao(request, env.RH_SESSION_SECRET);
  if (!sessao) return json({ erro: "Sessão inválida ou expirada." }, 401);

  try {
    const dados = await estadoPonto(env.DB, sessao.sub);
    return json({
      sucesso: true,
      membro: {
        passaporte: sessao.sub,
        nome: sessao.nome,
        cargo: sessao.cargo
      },
      ...dados
    });
  } catch (error) {
    console.error("Erro ao consultar ponto:", error);
    return json({ erro: "Não foi possível consultar o ponto." }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  if (!exigirAmbiente(env)) {
    return json({ erro: "Servidor não configurado." }, 503);
  }

  const origem = request.headers.get("Origin");
  if (origem && origem !== new URL(request.url).origin) {
    return json({ erro: "Origem não autorizada." }, 403);
  }

  const sessao = await verificarSessao(request, env.RH_SESSION_SECRET);
  if (!sessao) return json({ erro: "Sessão inválida ou expirada." }, 401);

  try {
    const body = await request.json();
    const acao = String(body?.acao || "").toLowerCase();

    const permitidas = ["inicio", "pausa", "retorno", "encerramento"];
    if (!permitidas.includes(acao)) {
      return json({ erro: "Ação inválida." }, 400);
    }

    const db = env.DB;
    const passaporte = sessao.sub;
    const membro = await buscarMembro(db, passaporte);

    if (!membro) {
      return json({ erro: "Cadastro do membro não encontrado." }, 404);
    }

    const agora = new Date().toISOString();

    const controle = await db.prepare(`
      SELECT bloqueado_ate
      FROM ponto_controle
      WHERE passaporte = ?
    `).bind(passaporte).first();

    if (
      controle?.bloqueado_ate &&
      new Date(controle.bloqueado_ate).getTime() > Date.now()
    ) {
      return json({ erro: "Aguarde antes de registrar outra ação." }, 429);
    }

    const jornada = await db.prepare(`
      SELECT *
      FROM ponto_jornadas
      WHERE passaporte = ?
        AND status = 'em_andamento'
      ORDER BY id DESC
      LIMIT 1
    `).bind(passaporte).first();

    if (acao === "inicio") {
      if (jornada) {
        return json({ erro: "Você já possui um ponto em andamento." }, 409);
      }

      const resultado = await db.prepare(`
        INSERT INTO ponto_jornadas
          (passaporte, nome_membro, cargo_membro, inicio_em, status,
           segundos_trabalhados, segundos_pausados, criado_em, atualizado_em)
        VALUES (?, ?, ?, ?, 'em_andamento', 0, 0, ?, ?)
      `).bind(
        passaporte,
        membro.nome,
        membro.cargo,
        agora,
        agora,
        agora
      ).run();

      const jornadaId = resultado.meta.last_row_id;

      await db.prepare(`
        INSERT INTO ponto_eventos
          (jornada_id, passaporte, tipo, registrado_em)
        VALUES (?, ?, 'inicio', ?)
      `).bind(jornadaId, passaporte, agora).run();
    } else {
      if (!jornada) {
        return json({ erro: "Nenhum ponto em andamento foi encontrado." }, 409);
      }

      if (acao === "pausa") {
        const ultimoEvento = await db.prepare(`
          SELECT tipo, registrado_em
          FROM ponto_eventos
          WHERE jornada_id = ?
          ORDER BY id DESC
          LIMIT 1
        `).bind(jornada.id).first();

        if (!ultimoEvento || !["inicio", "retorno"].includes(ultimoEvento.tipo)) {
          return json({ erro: "O ponto não está em período de trabalho." }, 409);
        }

        const segundos = Math.max(
          0,
          Math.floor((Date.now() - new Date(ultimoEvento.registrado_em).getTime()) / 1000)
        );

        await db.prepare(`
          UPDATE ponto_jornadas
          SET segundos_trabalhados = segundos_trabalhados + ?,
              atualizado_em = ?
          WHERE id = ?
        `).bind(segundos, agora, jornada.id).run();
      }

      if (acao === "retorno") {
        const ultimoEvento = await db.prepare(`
          SELECT tipo, registrado_em
          FROM ponto_eventos
          WHERE jornada_id = ?
          ORDER BY id DESC
          LIMIT 1
        `).bind(jornada.id).first();

        if (!ultimoEvento || ultimoEvento.tipo !== "pausa") {
          return json({ erro: "O ponto não está pausado." }, 409);
        }

        const segundos = Math.max(
          0,
          Math.floor((Date.now() - new Date(ultimoEvento.registrado_em).getTime()) / 1000)
        );

        await db.prepare(`
          UPDATE ponto_jornadas
          SET segundos_pausados = segundos_pausados + ?,
              atualizado_em = ?
          WHERE id = ?
        `).bind(segundos, agora, jornada.id).run();
      }

      if (acao === "encerramento") {
        const ultimoEvento = await db.prepare(`
          SELECT tipo, registrado_em
          FROM ponto_eventos
          WHERE jornada_id = ?
          ORDER BY id DESC
          LIMIT 1
        `).bind(jornada.id).first();

        if (!ultimoEvento || !["inicio", "retorno"].includes(ultimoEvento.tipo)) {
          return json({ erro: "Retorne da pausa antes de encerrar o ponto." }, 409);
        }

        const segundos = Math.max(
          0,
          Math.floor((Date.now() - new Date(ultimoEvento.registrado_em).getTime()) / 1000)
        );

        const total = Number(jornada.segundos_trabalhados || 0) + segundos;

        await db.prepare(`
          UPDATE ponto_jornadas
          SET segundos_trabalhados = ?,
              encerramento_em = ?,
              status = 'encerrado',
              atualizado_em = ?
          WHERE id = ?
        `).bind(total, agora, agora, jornada.id).run();
      }

      await db.prepare(`
        INSERT INTO ponto_eventos
          (jornada_id, passaporte, tipo, registrado_em)
        VALUES (?, ?, ?, ?)
      `).bind(jornada.id, passaporte, acao, agora).run();
    }

    await db.prepare(`
      INSERT INTO ponto_controle (passaporte, bloqueado_ate, atualizado_em)
      VALUES (?, ?, ?)
      ON CONFLICT(passaporte) DO UPDATE SET
        bloqueado_ate = excluded.bloqueado_ate,
        atualizado_em = excluded.atualizado_em
    `).bind(
      passaporte,
      new Date(Date.now() + 15000).toISOString(),
      agora
    ).run();

    const atualizado = await estadoPonto(db, passaporte);

    return json({
      sucesso: true,
      mensagem: "Registro realizado.",
      ...atualizado
    });
  } catch (error) {
    console.error("Erro ao registrar ponto:", error);
    return json({ erro: "Não foi possível registrar a ação." }, 500);
  }
                       }
