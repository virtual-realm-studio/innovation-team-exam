export default {
  async fetch(request, env, ctx) {
    // 直接托管根目录下的静态文件
    return env.ASSETS.fetch(request);
  },
};
