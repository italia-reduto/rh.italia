
const SESSION_COOKIE = "rh_italia_session";
const SESSION_SECONDS = 60 * 60 * 12;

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
      return json({
        erro: data?.mensagem || "Passaporte ou senha incorretos."
      }, 401);
    }

    const membro = data.membro;
    const identidade = String(
      membro.passaporte ?? membro.matricula ?? ""
    ).trim();

    if (!/^\d{1,20}$/.test(identidade) || identidade !== passaporte) {
      return json({ erro: "Cadastro retornou dados inválidos." }, 401);
    }

    const agora = Math.floor(Date.now() / 1000);

    const token = await signSession({
      sub: identidade,
      nome: String(membro.nome || "Integrante").slice(0, 100),
      cargo: String(membro.cargo || "Membro").slice(0, 80),
      iat: agora,
      exp: agora + SESSION_SECONDS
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
