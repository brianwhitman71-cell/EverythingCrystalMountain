// Everything Crystal Mountain — Cloudflare Worker.
// Serves the static site (assets binding) and a small same-origin fetch proxy at /api/proxy so the
// page no longer depends on flaky public CORS proxies for sources that lack CORS headers.
// Only the hosts below can be proxied; responses are cached at Cloudflare's edge for `ttl` seconds.

const ALLOWED_HOSTS = new Set([
  'api.membershipworks.com',      // Enumclaw Chamber events (ICS)
  'wcc.sc.egov.usda.gov',         // NRCS SNOTEL report generator (CSV)
  'wcc.sc.egov.usda.gov.',
  'www.lawsonsfinest.com',        // tap-list JSON (legacy, Sugarbush template)
]);

const UA = 'EverythingCrystalMountain/1.0 (+https://everythingcrystalmountain.brianwhitman71.workers.dev)';

function withCors(res, extra = {}) {
  const h = new Headers(res.headers);
  h.set('access-control-allow-origin', '*');
  h.set('access-control-allow-methods', 'GET, OPTIONS');
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
}

function json(obj, status = 200) {
  return withCors(new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } }));
}

async function proxy(request, url) {
  if (request.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }));
  if (request.method !== 'GET') return json({ error: 'GET only' }, 405);
  const target = url.searchParams.get('url') || '';
  let t;
  try { t = new URL(target); } catch { return json({ error: 'bad url' }, 400); }
  if (t.protocol !== 'https:' || !ALLOWED_HOSTS.has(t.hostname)) return json({ error: 'host not allowed', host: t.hostname }, 403);
  const ttl = Math.min(3600, Math.max(60, parseInt(url.searchParams.get('ttl') || '300', 10) || 300));
  let upstream;
  try {
    upstream = await fetch(t.href, {
      headers: { 'user-agent': UA, 'accept': '*/*' },
      cf: { cacheTtl: ttl, cacheEverything: true },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return json({ error: 'upstream fetch failed', detail: String(e && e.message || e) }, 502);
  }
  const body = await upstream.arrayBuffer();
  const res = new Response(body, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') || 'text/plain; charset=utf-8',
      'cache-control': `public, max-age=${ttl}`,
      'x-proxy-upstream-status': String(upstream.status),
    },
  });
  return withCors(res);
}

// WSDOT Traveler Information API — mountain pass conditions for the SR-410 corridor.
// Needs the WSDOT_ACCESS_CODE secret (free, registered to Brian's email on 2026-10-30).
const WSDOT_PASS_IDS = { 3: 'chinook', 2: 'cayuse', 5: 'crystal-greenwater' };
async function wsdotPasses(env) {
  if (!env.WSDOT_ACCESS_CODE) return json({ error: 'WSDOT_ACCESS_CODE secret not set' }, 503);
  const api = `https://wsdot.wa.gov/traffic/api/MountainPassConditions/MountainPassConditionsREST.svc/GetMountainPassConditionsAsJson?AccessCode=${encodeURIComponent(env.WSDOT_ACCESS_CODE)}`;
  let upstream;
  try {
    upstream = await fetch(api, { headers: { 'user-agent': UA, 'accept': 'application/json' }, cf: { cacheTtl: 300, cacheEverything: true }, signal: AbortSignal.timeout(15000) });
  } catch (e) { return json({ error: 'wsdot fetch failed', detail: String(e && e.message || e) }, 502); }
  if (!upstream.ok) return json({ error: 'wsdot ' + upstream.status }, 502);
  let list;
  try { list = JSON.parse((await upstream.text()).replace(/^\uFEFF/, '')); } catch { return json({ error: 'wsdot bad json' }, 502); }
  const ms = s => { const m = /\/Date\((\d+)/.exec(s || ''); return m ? +m[1] : null; };
  const passes = (list || []).filter(p => WSDOT_PASS_IDS[p.MountainPassId]).map(p => ({
    id: p.MountainPassId, key: WSDOT_PASS_IDS[p.MountainPassId], name: p.MountainPassName,
    updated: ms(p.DateUpdated), elevFt: p.ElevationInFeet,
    road: p.RoadCondition || '', weather: p.WeatherCondition || '', tempF: p.TemperatureInFahrenheit,
    advisory: !!p.TravelAdvisoryActive,
    restrictions: [p.RestrictionOne, p.RestrictionTwo].filter(r => r && r.RestrictionText).map(r => ({ dir: r.TravelDirection, text: r.RestrictionText })),
  }));
  const res = new Response(JSON.stringify({ fetched: Date.now(), passes }), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' } });
  return withCors(res);
}

const CRYSTAL_CAMS_URL = 'https://www.crystalmountainresort.com/the-mountain/mountain-report-and-webcams/webcams';
const PAGE_ROUTES = /^\/(report|food|mrveats|eateries|markets|btv|breweries|cannabis|lodging|maple|winter|events|rainier)\/?$/;

// ── Search engines (2026-12-08) ───────────────────────────────────────────────
// Every page is the same HTML document, so without this Google saw 15 copies of the home page, each with a
// canonical pointing at "/". The Worker now rewrites title, description, canonical and og tags per route so
// each page can be indexed on its own, and serves /sitemap.xml + /robots.txt.
const ORIGIN = 'https://everythingcrystalmountain.com';
const SITE = 'Everything Crystal Mountain';
const PAGE_META = {
  '':          { t: SITE, d: null },
  report:      { t: "Today's Mountain Report", d: "Crystal Mountain WA mountain report: open lifts and runs, new snow at base and summit, the resort's daily report and parking notes." },
  winter:      { t: 'Other Fun Winter Activities', d: 'Things to do around Crystal Mountain WA besides skiing: snowshoeing, sledding, the gondola and more winter fun near Greenwater and Enumclaw.' },
  food:        { t: 'Eat & Drink on the Mountain', d: 'Where to eat and drink at Crystal Mountain Resort WA: on-mountain restaurants, lodges and bars.' },
  mrveats:     { t: 'Eat in Greenwater & Enumclaw', d: 'Restaurants, cafes and quick bites on the road to Crystal Mountain, in Greenwater and Enumclaw WA.' },
  rainier:     { t: 'Mt. Rainier National Park', d: 'Visiting Mt. Rainier National Park from Crystal Mountain WA: winter access, roads, views and what is open.' },
  eateries:    { t: 'Fancy Dinners', d: 'Special-occasion dinners near Crystal Mountain WA, from the mountain down to Enumclaw and beyond.' },
  markets:     { t: 'Farmers Markets', d: 'Farmers and night markets near Crystal Mountain WA in Enumclaw and nearby, with days, hours and season dates.' },
  btv:         { t: 'Getting Here, Getting Around', d: 'Driving to Crystal Mountain WA on SR 410: pass conditions, WSDOT road cams, parking reservations and the Crystal Express shuttle.' },
  breweries:   { t: 'Local Breweries & Brew Pubs', d: 'Breweries and brew pubs near Crystal Mountain WA in Enumclaw, Buckley and the Tacoma area.' },
  cannabis:    { t: 'Local Dispensaries', d: 'Licensed cannabis dispensaries nearest to Crystal Mountain WA, and the local rules that apply.' },
  lodging:     { t: 'Local Lodging', d: 'Where to stay for Crystal Mountain WA: slopeside hotels, Greenwater cabins and Enumclaw lodging.' },
  maple:       { t: 'Local PNW Goods', d: 'Local Pacific Northwest goods to bring home from a Crystal Mountain WA trip.' },
  events:      { t: 'Upcoming Events', d: 'Upcoming events at Crystal Mountain Resort WA and in Enumclaw this season.' },
};

function sitemap() {
  const today = new Date().toISOString().slice(0, 10);
  const urls = Object.keys(PAGE_META).map(k => `  <url><loc>${ORIGIN}/${k}</loc><lastmod>${today}</lastmod><changefreq>${k === '' || k === 'report' ? 'hourly' : 'weekly'}</changefreq></url>`).join('\n');
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
    { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
}

function robots() {
  return new Response(`User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${ORIGIN}/sitemap.xml\n`,
    { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
}

function withPageMeta(res, key) {
  const m = PAGE_META[key];
  if (!m || !key) return res;
  const title = `${m.t} · ${SITE}`, href = `${ORIGIN}/${key}`;
  const content = v => ({ element(e) { e.setAttribute('content', v); } });
  return new HTMLRewriter()
    .on('title', { element(e) { e.setInnerContent(title); } })
    .on('meta[name="description"]', content(m.d))
    .on('meta[property="og:title"]', content(title))
    .on('meta[property="og:description"]', content(m.d))
    .on('meta[property="og:url"]', content(href))
    .on('meta[name="twitter:title"]', content(title))
    .on('meta[name="twitter:description"]', content(m.d))
    .on('link[rel="canonical"]', { element(e) { e.setAttribute('href', href); } })
    .transform(res);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // www -> apex, permanent. Done here because the API token cannot write zone redirect rules;
    // run_worker_first is true in wrangler.jsonc so this sees every request, not just /api/*.
    if (url.hostname.startsWith('www.')) {
      url.hostname = url.hostname.slice(4);
      return Response.redirect(url.toString(), 301);
    }
    // The old workers.dev address -> the real domain, so Google indexes one copy and old links still work.
    if (url.hostname.endsWith('.workers.dev') && !url.pathname.startsWith('/api/')) {
      return Response.redirect(ORIGIN + url.pathname + url.search, 301);
    }
    if (url.pathname === '/sitemap.xml') return sitemap();
    if (url.pathname === '/robots.txt') return robots();
    // Brian 12/13: Webcams is the resort's own page now. 302, not 301, so browsers don't cache it forever.
    if (/^\/webcams\/?$/.test(url.pathname)) return Response.redirect(CRYSTAL_CAMS_URL, 302);
    // Page routes (/food, /btv, ...) are the single-page app's own views: serve the home document with a
    // 200 and let the client pick the view from the path. Anything else unknown still gets the 404 page.
    const route = PAGE_ROUTES.exec(url.pathname);
    if (route) return withPageMeta(await env.ASSETS.fetch(new Request(new URL('/', url).toString(), request)), route[1]);
    if (url.pathname === '/api/proxy') return proxy(request, url);
    if (url.pathname === '/api/wsdot/passes') return wsdotPasses(env);
    if (url.pathname.startsWith('/api/')) return json({ error: 'not found' }, 404);
    return env.ASSETS.fetch(request);
  },
};
