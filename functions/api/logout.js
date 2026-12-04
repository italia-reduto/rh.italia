export async function onRequestPost() {
  return new Response(
    JSON.stringify({ sucesso: true }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": "rh_italia_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict"
      }
    }
  );
}
