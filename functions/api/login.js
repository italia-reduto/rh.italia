const SESSION_COOKIE = "rh_italia_session";
const SESSION_SECONDS = 60 * 60 * 12;

// Proteção contra tentativas: 5 erros bloqueiam o passaporte por 10 minutos
const MAX_TENTATIVAS = 5;
const BLOQUEIO_MS = 10 * 60 * 1000;
const JANELA_MS = 15 * 60 * 1000;   // erros antigos (sem novas tentativas) são esquecidos
let tabelaPronta = false;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers
    }
  });
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function signSession(payload, secret) {
  const encoded = base64url(
    new TextEncoder().encode(JSON.stringify(payload))
  );

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(encoded)
  );

  return `${encoded}.${base64url(new Uint8Array(signature))}`;
}

async function prepararTabela(db) {
  if (tabelaPronta) return;
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS login_tentativas (
       passaporte TEXT PRIMARY KEY,
       falhas INTEGER NOT NULL DEFAULT 0,
       ultima_falha INTEGER NOT NULL DEFAULT 0,
       bloqueado_ate INTEGER NOT NULL DEFAULT 0
     )`
  ).run();
  tabelaPronta = true;
}

async function segundosDeBloqueio(db, passaporte, agora) {
  const linha = await db
    .prepare("SELECT bloqueado_ate FROM login_tentativas WHERE passaporte = ?")
    .bind(passaporte)
    .first();

  if (linha && linha.bloqueado_ate > agora) {
    return Math.ceil((linha.bloqueado_ate - agora) / 1000);
  }
  return 0;
}

async function registrarFalha(db, passaporte, agora) {
  await db.prepare(
    `INSERT INTO login_tentativas (passaporte, falhas, ultima_falha, bloqueado_ate)
     VALUES (?1, 1, ?2, 0)
     ON CONFLICT(passaporte) DO UPDATE SET
       falhas = CASE WHEN ?2 - ultima_falha > ?3 THEN 1 ELSE falhas + 1 END,
       ultima_falha = ?2,
       bloqueado_ate = 0`
  ).bind(passaporte, agora, JANELA_MS).run();

  const linha = await db
    .prepare("SELECT falhas FROM login_tentativas WHERE passaporte = ?")
    .bind(passaporte)
    .first();

  const falhas = linha ? linha.falhas : 1;

  if (falhas >= MAX_TENTATIVAS) {
    await db
      .prepare("UPDATE login_tentativas SET falhas = 0, bloqueado_ate = ? WHERE passaporte = ?")
      .bind(agora + BLOQUEIO_MS, passaporte)
      .run();
    return { bloqueado: true };
  }

  // limpeza de registros antigos
  await db
    .prepare("DELETE FROM login_tentativas WHERE ultima_falha < ? AND bloqueado_ate < ?")
    .bind(agora - 24 * 60 * 60 * 1000, agora)
    .run();

  return { bloqueado: false, restantes: MAX_TENTATIVAS - falhas };
}

async function limparFalhas(db, passaporte) {
  await db
    .prepare("DELETE FROM login_tentativas WHERE passaporte = ?")
    .bind(passaporte)
    .run();
}

function respostaBloqueio(segundos) {
  const minutos = Math.ceil(segundos / 60);
  return json({
    erro: `Acesso bloqueado por excesso de tentativas. Tente novamente em ${minutos} ${minutos === 1 ? "minuto" : "minutos"}.`,
    bloqueadoSegundos: segundos
  }, 429);
}

export async function onRequestPost({ request, env }) {
  const origin = request.headers.get("Origin");

  if (origin && origin !== new URL(request.url).origin) {
    return json({ erro: "Origem não autorizada." }, 403);
  }

  if (
    !env.SUPABASE_URL ||
    !env.SUPABASE_ANON_KEY ||
    !env.RH_SESSION_SECRET
  ) {
    return json({ erro: "Autenticação não configurada no servidor." }, 503);
  }

  try {
    let body;

    try {
      body = await request.json();
    } catch {
      return json({ erro: "Requisição inválida." }, 400);
    }

    const passaporte = String(body?.passaporte || "").trim();
    const senha = String(body?.senha || "");

    if (!/^\d{1,20}$/.test(passaporte) || !senha || senha.length > 256) {
      return json({ erro: "Passaporte ou senha inválidos." }, 400);
    }

    const db = env.DB;
    const agora = Date.now();
    let limitador = false;

    if (db) {
      try {
        await prepararTabela(db);
        limitador = true;
        const segundos = await segundosDeBloqueio(db, passaporte, agora);
        if (segundos > 0) return respostaBloqueio(segundos);
      } catch (error) {
        limitador = false;
        console.error("Limitador de tentativas indisponível:", error?.message || error);
      }
    }

    const endpoint =
      `${env.SUPABASE_URL.replace(/\/$/, "")}/rest/v1/rpc/login_membro`;

    const supabaseHeaders = {
      "Content-Type": "application/json",
      "apikey": env.SUPABASE_ANON_KEY
    };

    // Chaves antigas (JWT, começam com "eyJ") usam Authorization.
    // Chaves novas (sb_publishable_...) usam apenas o apikey.
    if (env.SUPABASE_ANON_KEY.startsWith("eyJ")) {
      supabaseHeaders["Authorization"] = `Bearer ${env.SUPABASE_ANON_KEY}`;
    }

    const response = await fetch(endpoint, {
      method: "POST",
      headers: supabaseHeaders,
      body: JSON.stringify({
        p_passaporte: passaporte,
        p_senha: senha
      })
    });

    const result = await response.json().catch(() => null);
    const data = Array.isArray(result) ? result[0] : result;

    if (!response.ok) {
      console.error("Falha na RPC de login:", response.status);
      return json({ erro: "Não foi possível validar o acesso." }, 502);
    }

    if (!data || data.sucesso !== true || !data.membro) {
      const mensagemRpc = String(data?.mensagem || "").trim();

      // Se o próprio banco já bloqueou, repassa o aviso dele
      if (/bloquead|tentativas/i.test(mensagemRpc)) {
        return json({ erro: mensagemRpc }, 429);
      }

      // Avisos que não são de senha errada (ex.: conta desativada) não contam como tentativa
      const senhaErrada = !mensagemRpc || /senha|passaporte|incorret|inv[aá]lid|credencia/i.test(mensagemRpc);
      if (!senhaErrada) {
        return json({ erro: mensagemRpc }, 401);
      }

      let erro = "Passaporte ou senha incorretos.";
      let extra = {};

      if (limitador) {
        try {
          const falha = await registrarFalha(db, passaporte, agora);

          if (falha.bloqueado) {
            return json({
              erro: "Acesso bloqueado por excesso de tentativas. Tente novamente em 10 minutos.",
              bloqueadoSegundos: BLOQUEIO_MS / 1000
            }, 429);
          }

          erro = `Passaporte ou senha incorretos. Você tem mais ${falha.restantes} ${falha.restantes === 1 ? "tentativa" : "tentativas"}.`;
          extra = { restantes: falha.restantes };
        } catch (error) {
          console.error("Falha ao registrar tentativa:", error?.message || error);
        }
      }

      return json({ erro, ...extra }, 401);
    }

    const membro = data.membro;
    const identidade = String(
      membro.passaporte ?? membro.matricula ?? ""
    ).trim();

    if (!/^\d{1,20}$/.test(identidade) || identidade !== passaporte) {
      return json({ erro: "Cadastro retornou dados inválidos." }, 401);
    }

    if (limitador) {
      try {
        await limparFalhas(db, passaporte);
      } catch (error) {
        console.error("Falha ao zerar tentativas:", error?.message || error);
      }
    }

    const agoraSeg = Math.floor(Date.now() / 1000);

    const token = await signSession({
      sub: identidade,
      nome: String(membro.nome || "Integrante").slice(0, 100),
      cargo: String(membro.cargo || "Membro").slice(0, 80),
      iat: agoraSeg,
      exp: agoraSeg + SESSION_SECONDS
    }, env.RH_SESSION_SECRET);

    const cookie =
      `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Lax`;

    return json(
      { sucesso: true, membro },
      200,
      { "Set-Cookie": cookie }
    );

  } catch (error) {
    console.error("Erro interno no login:", error);
    return json({ erro: "Falha interna ao realizar login." }, 500);
  }
  }
        
