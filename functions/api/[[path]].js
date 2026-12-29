/**
 * Таймер-бар · книга отзывов
 * Любой неизвестный путь под /api/ → 404 JSON.
 * Страницы и статику обслуживает сам Cloudflare Pages (эта функция их не трогает).
 */

export async function onRequest() {
  return new Response(
    JSON.stringify({
      ok: false,
      error: 'not_found',
      message: 'Такого адреса нет.'
    }),
    {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    }
  );
}
