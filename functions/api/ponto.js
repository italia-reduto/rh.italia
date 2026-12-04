
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function dateISO(value) {
  return value ? new Date(value).getTime() : null;
}

function validPassaporte(value) {
  return /^\d{1,20}$/.test(String(value || ""));
}

async function getEvents(db, jornadaId) {
  const result = await db.prepare(`
    SELECT tipo, registrado_em
    FROM ponto_eventos
    WHERE jornada_id = ?
    ORDER BY registrado_em ASC, id ASC
  `).bind(jornadaId).all();

  return result.results || [];
}

function calculatePauses(events, now = Date.now()) {
  const pauses = [];
  let pauseStart = null;

  for (const event of events) {
    const time = dateISO(event.registrado_em);

    if (event.tipo === "pausa") {
      pauseStart = time;
    }

    if (event.tipo === "retorno" && pauseStart !== null) {
      pauses.push({
        startAt: pauseStart,
        endAt: time
      });
      pauseStart = null;
    }
  }

  if (pauseStart !== null) {
    pauses.push({
      startAt: pauseStart,
      endAt: null
    });
  }

  return pauses;
}

function calculateWork(startedAt, endedAt, pauses) {
  const total = Math.max(0, endedAt - startedAt);

  const pauseTime = pauses.reduce((sum, pause) => {
    return sum + Math.max(
      0,
      (pause.endAt ?? endedAt) - pause.startAt
    );
  }, 0);

  return {
    workMs: Math.max(0, total - pauseTime),
    pauseMs: pauseTime
  };
}

async function getHistory(db, passaporte, de, ate) {
  let query = `
    SELECT *
    FROM ponto_jornadas
    WHERE passaporte = ?
      AND status = 'encerrado'
  `;

  const values = [passaporte];

  if (de) {
    query += " AND inicio_em >= ?";
    values.push(`${de}T00:00:00`);
  }

  if (ate) {
    query += " AND inicio_em <= ?";
    values.push(`${ate}T23:59:59`);
  }

  query += " ORDER BY inicio_em DESC LIMIT 300";

  const result = await db.prepare(query).bind(...values).all();

  const history = [];

  for (const item of result.results || []) {
    const events = await getEvents(db, item.id);
    const pauses = calculatePauses(events);

    const startedAt = dateISO(item.inicio_em);
    const endedAt = dateISO(item.encerramento_em);

    const calculated = calculateWork(
      startedAt,
      endedAt,
      pauses
    );

    history.push({
      startedAt,
      endedAt,
      workMs: calculated.workMs,
      pauseMs: calculated.pauseMs,
      pauses: pauses.length
    });
  }

  return history;
}

async function getCurrentState(db, passaporte) {
  const jornada = await db.prepare(`
    SELECT *
    FROM ponto_jornadas
    WHERE passaporte = ?
      AND status IN ('em_andamento', 'pausado')
    LIMIT 1
  `).bind(passaporte).first();

  if (!jornada) return null;

  const events = await getEvents(db, jornada.id);
  const pauses = calculatePauses(events);

  const startedAt = dateISO(jornada.inicio_em);

  return {
    id: jornada.id,
    startedAt,
    status: jornada.status === "pausado"
      ? "paused"
      : "active",
    pauses,
    pauseStartedAt:
      jornada.status === "pausado"
        ? pauses.at(-1)?.startAt || null
        : null
  };
}

async function addEvent(db, jornadaId, passaporte, tipo, now) {
  await db.prepare(`
    INSERT INTO ponto_eventos (
      jornada_id,
      passaporte,
      tipo,
      registrado_em
    )
    VALUES (?, ?, ?, ?)
  `).bind(
    jornadaId,
    passaporte,
    tipo,
    now
  ).run();
}

async function updateWorkedTime(db, jornada, now) {
  const events = await getEvents(db, jornada.id);

  let lastStart = dateISO(jornada.inicio_em);

  for (const event of events) {
    if (event.tipo === "retorno") {
      lastStart = dateISO(event.registrado_em);
    }
  }

  const seconds = Math.max(
    0,
    Math.floor((now - lastStart) / 1000)
  );

  await db.prepare(`
    UPDATE ponto_jornadas
    SET segundos_trabalhados = segundos_trabalhados + ?,
        atualizado_em = ?
    WHERE id = ?
  `).bind(seconds, new Date(now).toISOString(), jornada.id).run();
}

async function updatePausedTime(db, jornada, now) {
  const events = await getEvents(db, jornada.id);

  let pauseStart = null;

  for (const event of events) {
    if (event.tipo === "pausa") {
      pauseStart = dateISO(event.registrado_em);
    }

    if (event.tipo === "retorno") {
      pauseStart = null;
    }
  }

  if (pauseStart === null) return;

  const seconds = Math.max(
    0,
    Math.floor((now - pauseStart) / 1000)
  );

  await db.prepare(`
    UPDATE ponto_jornadas
    SET segundos_pausados = segundos_pausados + ?,
        atualizado_em = ?
    WHERE id = ?
  `).bind(seconds, new Date(now).toISOString(), jornada.id).run();
}

async function handleGet(request, db, passaporte) {
  const url = new URL(request.url);

  const de = url.searchParams.get("de");
  const ate = url.searchParams.get("ate");

  const [state, history, control] = await Promise.all([
    getCurrentState(db, passaporte),
    getHistory(db, passaporte, de, ate),
    db.prepare(`
      SELECT bloqueado_ate
      FROM ponto_controle
      WHERE passaporte = ?
    `).bind(passaporte).first()
  ]);

  return json({
    state,
    history,
    cooldownUntil: control?.bloqueado_ate
      ? dateISO(control.bloqueado_ate)
      : 0
  });
}

async function handlePost(request, db, body) {
  const action = body.acao;
  const member = body.membro || {};

  const passaporte = String(member.passaporte || "");
  const nome = String(member.nome || "Integrante").slice(0, 100);
  const cargo = String(member.cargo || "Membro").slice(0, 100);

  if (!validPassaporte(passaporte)) {
    return json({ erro: "Matrícula inválida." }, 400);
  }

  const now = Date.now();
  const nowISO = new Date(now).toISOString();

  const jornada = await db.prepare(`
    SELECT *
    FROM ponto_jornadas
    WHERE passaporte = ?
      AND status IN ('em_andamento', 'pausado')
    LIMIT 1
  `).bind(passaporte).first();

  if (action === "iniciar") {
    if (jornada) {
      return json({ erro: "Você já possui uma jornada aberta." }, 409);
    }

    const control = await db.prepare(`
      SELECT bloqueado_ate
      FROM ponto_controle
      WHERE passaporte = ?
    `).bind(passaporte).first();

    if (control?.bloqueado_ate && dateISO(control.bloqueado_ate) > now) {
      return json({
        erro: "Aguarde o período de bloqueio antes de iniciar novamente.",
        cooldownUntil: dateISO(control.bloqueado_ate)
      }, 429);
    }

    const result = await db.prepare(`
      INSERT INTO ponto_jornadas (
        passaporte,
        nome_membro,
        cargo_membro,
        inicio_em,
        status
      )
      VALUES (?, ?, ?, ?, 'em_andamento')
    `).bind(
      passaporte,
      nome,
      cargo,
      nowISO
    ).run();

    const jornadaId = result.meta.last_row_id;

    await addEvent(
      db,
      jornadaId,
      passaporte,
      "inicio",
      nowISO
    );

    return json({ sucesso: true });
  }

  if (!jornada) {
    return json({ erro: "Nenhuma jornada ativa foi encontrada." }, 404);
  }

  if (action === "pausar") {
    if (jornada.status !== "em_andamento") {
      return json({ erro: "A jornada não está em andamento." }, 409);
    }

    await updateWorkedTime(db, jornada, now);

    await db.prepare(`
      UPDATE ponto_jornadas
      SET status = 'pausado', atualizado_em = ?
      WHERE id = ?
    `).bind(nowISO, jornada.id).run();

    await addEvent(db, jornada.id, passaporte, "pausa", nowISO);

    return json({ sucesso: true });
  }

  if (action === "retomar") {
    if (jornada.status !== "pausado") {
      return json({ erro: "A jornada não está pausada." }, 409);
    }

    await updatePausedTime(db, jornada, now);

    await db.prepare(`
      UPDATE ponto_jornadas
      SET status = 'em_andamento', atualizado_em = ?
      WHERE id = ?
    `).bind(nowISO, jornada.id).run();

    await addEvent(db, jornada.id, passaporte, "retorno", nowISO);

    return json({ sucesso: true });
  }

  if (action === "encerrar") {
    if (jornada.status === "em_andamento") {
      await updateWorkedTime(db, jornada, now);
    } else {
      await updatePausedTime(db, jornada, now);
    }

    await db.prepare(`
      UPDATE ponto_jornadas
      SET status = 'encerrado',
          encerramento_em = ?,
          atualizado_em = ?
      WHERE id = ?
    `).bind(nowISO, nowISO, jornada.id).run();

    await addEvent(db, jornada.id, passaporte, "encerramento", nowISO);

    const cooldownUntil = new Date(now + 60000).toISOString();

    await db.prepare(`
      INSERT INTO ponto_controle (passaporte, bloqueado_ate, atualizado_em)
      VALUES (?, ?, ?)
      ON CONFLICT(passaporte)
      DO UPDATE SET
        bloqueado_ate = excluded.bloqueado_ate,
        atualizado_em = excluded.atualizado_em
    `).bind(passaporte, cooldownUntil, nowISO).run();

    return json({
      sucesso: true,
      cooldownUntil: dateISO(cooldownUntil)
    });
  }

  return json({ erro: "Ação não reconhecida." }, 400);
}

export async function onRequest(context) {
  const { request, env } = context;

  try {
    if (!env.DB) {
      return json({ erro: "Banco D1 não está conectado à aplicação." }, 500);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (request.method === "GET") {
      const url = new URL(request.url);
      const passaporte = url.searchParams.get("passaporte");

      if (!validPassaporte(passaporte)) {
        return json({ erro: "Matrícula inválida." }, 400);
      }

      return await handleGet(request, env.DB, passaporte);
    }

    if (request.method === "POST") {
      const body = await request.json();

      return await handlePost(request, env.DB, body);
    }

    return json({ erro: "Método não permitido." }, 405);

  } catch (error) {
    console.error("Erro na API de ponto:", error);

    return json({
      erro: "Erro interno ao processar o ponto.",
      detalhe: error.message
    }, 500);
  }
}
