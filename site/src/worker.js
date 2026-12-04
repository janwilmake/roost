// The Roost website. Static pages come from ./public; this Worker adds:
//   /download  the latest DMG on GitHub
//   /buy       the pricing on the landing page
//   /api/cloud the multiplayer API (src/cloud.js), with Roost Team billing (src/billing.js)
import { handleCloud } from './cloud.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname.startsWith('www.')) return Response.redirect(`https://${url.hostname.slice(4)}${url.pathname}${url.search}`, 301);
    if (url.pathname.startsWith('/api/cloud')) return handleCloud(request, env, url);
    if (url.pathname === '/buy') return Response.redirect(`${url.origin}/#pricing`, 302);
    if (url.pathname === '/download') return Response.redirect(env.DOWNLOAD_URL, 302);
    return env.ASSETS.fetch(request);
  },
};
