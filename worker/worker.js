// Cloudflare Worker behind Director Tracker, so visitors don't need their own TMDB key.
//   /check?user=name        is everything set up? (open this in a browser)
//   /diary?user=name        that person's recent Letterboxd diary films
//   /tmdb/...               the TMDB lookups the app needs, and nothing else
//   /runtimes?ids=1,2       runtimes for up to 40 films in one request
//   /types?ids=1,2          show types for up to 40 shows in one request
//   /saved/ID               GET, PUT or DELETE one person's saved list
// Needs a secret called TMDB_KEY, and a D1 database bound as DB and set up with worker/schema.sql.
// Saved lists are locked by the visitor's browser. The key is in their private link, which never
// comes here, so they can't be read from the database. Nothing else about visitors is stored.

const SITE = 'https://griffinmalm.github.io'; // only pages on this site can read the answer
const CACHE_SECONDS = 900;

const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};
const char = (code, whole) => code <= 0x10ffff ? String.fromCodePoint(code) : whole;
const decode = text => text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, dec, name) =>
  hex ? char(parseInt(hex, 16), whole) : dec ? char(+dec, whole) : ENTITIES[name] ?? whole);

export function parseFeed(xml) {
  const films = [];
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = name => {
      const found = item.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
      if (!found) return '';
      const cdata = found[1].match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
      return (cdata ? cdata[1] : decode(found[1])).trim();
    };
    const title = tag('letterboxd:filmTitle');
    if (!title) continue; // lists and other posts
    const film = {title, year: +tag('letterboxd:filmYear') || 0, watched: tag('letterboxd:watchedDate')};
    if (+tag('tmdb:movieId')) film.movie = +tag('tmdb:movieId');
    if (+tag('tmdb:tvId')) film.tv = +tag('tmdb:tvId');
    films.push(film);
  }
  return films;
}

const TMDB_CACHE_SECONDS = 86400;
const BATCH = 40; // the free plan allows 50 outgoing requests per visit

const reply = (status, body, cache = 'no-store') => new Response(JSON.stringify(body), {status, headers: {
  'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': SITE, 'cache-control': cache}});

async function diary(name) {
  const user = (name || '').toLowerCase();
  if (!/^[a-z0-9_]{1,40}$/.test(user)) return reply(400, {error: 'Add a Letterboxd username, like ?user=name'});
  let feed;
  try {
    feed = await fetch(`https://letterboxd.com/${user}/rss/`, {
      headers: {'user-agent': 'director-tracker'},
      cf: {cacheTtlByStatus: {'200-299': CACHE_SECONDS, '404': 60, '500-599': 0}},
    });
  } catch {
    return reply(502, {error: "Couldn't reach Letterboxd."});
  }
  if (feed.status === 404) return reply(404, {error: 'No Letterboxd account with that name.'});
  if (!feed.ok) return reply(502, {error: `Letterboxd refused the request (${feed.status}).`});
  return reply(200, parseFeed(await feed.text()), `public, max-age=${CACHE_SECONDS}`);
}

const PATHS = /^\/(search\/(movie|tv|person)|movie\/\d+(\/release_dates)?|tv\/\d+(\/season\/\d+)?|person\/\d+)$/;
const PARAMS = {query: /^.{1,200}$/s, primary_release_year: /^\d{4}$/, append_to_response: /^(credits|aggregate_credits|movie_credits,tv_credits)$/};

function tmdb(env, path, params = {}) {
  const url = new URL('https://api.themoviedb.org/3' + path), headers = {};
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const key = (env.TMDB_KEY || '').trim();
  if (key.length > 60) headers.authorization = 'Bearer ' + key; else url.searchParams.set('api_key', key);
  return fetch(url.href, {headers, cf: {cacheTtlByStatus: {'200-299': TMDB_CACHE_SECONDS, '400-599': 0}}});
}

async function lookup(env, path, search) {
  if (!PATHS.test(path)) return reply(404, {error: 'Not available.'});
  const params = {};
  for (const [k, v] of search) {
    if (!Object.hasOwn(PARAMS, k) || !PARAMS[k].test(v)) return reply(400, {error: 'Not available.'});
    params[k] = v;
  }
  const r = await tmdb(env, path, params);
  // A bad key here is the site's problem, not the visitor's.
  if (r.status === 401) return reply(503, {error: "The site's TMDB key isn't working."});
  const headers = {'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': SITE,
    'cache-control': r.ok ? 'public, max-age=3600' : 'no-store'};
  return new Response(r.body, {status: r.status, headers});
}

async function batch(env, ids, path, field) {
  const list = [...new Set((ids || '').split(','))];
  if (list.length > BATCH || !list.every(id => /^\d{1,10}$/.test(id))) return reply(400, {error: `Send 1 to ${BATCH} ids.`});
  let failed = 0;
  const pairs = await Promise.all(list.map(async id => {
    const r = await tmdb(env, `/${path}/${id}`);
    if (r.ok) return [id, (await r.json())[field] ?? null];
    await r.body?.cancel();
    if (r.status !== 404) failed = r.status;
    return [id, null];
  }));
  // Fail the whole batch so the app tries again, rather than saving gaps.
  if (failed) return reply(failed === 429 ? 429 : 503, {error: 'TMDB is busy. Try again.'});
  return reply(200, Object.fromEntries(pairs), 'public, max-age=3600');
}

const MAX_SAVED = 5000, MAX_SIZE = 600000; // lists, and characters in each: keeps well inside the free plan

async function saved(request, env, id, search) {
  if (!/^[\da-f]{64}$/.test(id)) return reply(404, {error: 'Not available.'});
  if (!env.DB) return reply(501, {error: "Saving online isn't set up."});
  const find = () => env.DB.prepare('SELECT data, version FROM lists WHERE id = ?').bind(id).first();
  const gone = () => reply(404, {error: 'Nothing is saved at that link.'});
  if (request.method === 'GET') { const row = await find(); return row ? reply(200, row) : gone(); }
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM lists WHERE id = ?').bind(id).run();
    return reply(200, {deleted: true});
  }
  // `version` is the one this device last saw. 0 creates the list.
  const version = search.get('version') || '';
  if (!/^\d{1,9}$/.test(version)) return reply(400, {error: 'Add a version.'});
  if (+request.headers.get('content-length') > MAX_SIZE) return reply(413, {error: 'That list is too big to save.'});
  const data = await request.text(), now = Date.now();
  if (data.length > MAX_SIZE) return reply(413, {error: 'That list is too big to save.'});
  if (!/^[\w-]+$/.test(data)) return reply(400, {error: "That isn't a saved list."});
  const {meta} = await (+version
    ? env.DB.prepare('UPDATE lists SET data = ?, version = version + 1, updated = ? WHERE id = ? AND version = ?').bind(data, now, id, +version)
    : env.DB.prepare('INSERT INTO lists (id, data, version, updated) SELECT ?, ?, 1, ? WHERE (SELECT count(*) FROM lists) < ? ON CONFLICT DO NOTHING').bind(id, data, now, MAX_SAVED)
  ).run();
  if (meta.changes) return reply(200, {version: +version + 1});
  if (await find()) return reply(409, {error: 'Another device saved first.'});
  return +version ? gone() : reply(507, {error: 'The site has no room for more saved lists.'});
}

async function check(env, user) {
  const key = env.TMDB_KEY ? await tmdb(env, '/configuration') : null;
  const feed = user ? await diary(user) : null, films = feed && await feed.json();
  const saving = !env.DB ? 'Not set up' : await env.DB.prepare('SELECT id FROM lists LIMIT 1').first().then(() => 'Working', () => "The database isn't answering");
  return reply(200, {
    saving,
    tmdb: !key ? 'No secret called TMDB_KEY yet' : key.ok ? 'Working' : `TMDB refused the key (${key.status})`,
    letterboxd: !feed ? 'Add ?user=name to test this' : feed.ok ? `Working, ${films.length} films` : films.error,
  });
}

export default {
  async fetch(request, env) {
    const {pathname, searchParams} = new URL(request.url), saving = pathname.startsWith('/saved/');
    if (saving && request.method === 'OPTIONS') return new Response(null, {status: 204, headers: {
      'access-control-allow-origin': SITE, 'access-control-allow-methods': 'GET, PUT, DELETE', 'access-control-max-age': '86400'}});
    if (request.method !== 'GET' && !(saving && /^(PUT|DELETE)$/.test(request.method))) return reply(405, {error: 'Not available.'});
    try {
      if (pathname === '/check') return await check(env, searchParams.get('user'));
      // Keeps other websites off the key. Scripts can fake this, but can only reach the lookups above.
      if (request.headers.get('origin') !== SITE) return reply(403, {error: 'This only works from Director Tracker.'});
      if (pathname === '/diary') return await diary(searchParams.get('user'));
      if (pathname === '/runtimes') return await batch(env, searchParams.get('ids'), 'movie', 'runtime');
      if (pathname === '/types') return await batch(env, searchParams.get('ids'), 'tv', 'type');
      if (pathname.startsWith('/tmdb/')) return await lookup(env, pathname.slice(5), searchParams);
      if (saving) return await saved(request, env, pathname.slice(7), searchParams);
    } catch {
      return reply(502, {error: saving ? "The database isn't answering." : "Couldn't reach TMDB."});
    }
    return reply(404, {error: 'Not available.'});
  },
};
