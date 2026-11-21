export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // 1. 根目录、index.html、favicon.ico 直接返回
    if (path === "/" || path === "/index.html" || path === "/favicon.ico") {
      return env.ASSETS.fetch(request);
    }

    // 2. 其他路径先尝试从静态资源中获取
    const response = await env.ASSETS.fetch(request);

    // 3. 资源不存在 → 302 重定向到根目录
    if (response.status === 404) {
      return Response.redirect(`${url.origin}/`, 302);
    }

    // 4. 存在的静态文件（如 /style.css、/app.js）正常返回
    return response;
  },
};
