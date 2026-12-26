// Cloudflare Worker behind Director Tracker, so visitors don't need their own TMDB key.
//   /check?user=name        is everything set up? (open this in a browser)
//   /diary?user=name        that person's recent Letterboxd diary films
//   /films                  POST a list of films, get their TMDB matches and directors
//   /directors              POST a list of TMDB person ids, get their filmographies (?update for a newer copy)
//   /episodes?n=0           episodes of the shows Letterboxd lists one by one
//   /people?q=name          people with that name who have directed something
//   /tmdb/..., /runtimes and /types are for older copies of the page
//   /saved/ID               GET, PUT or DELETE one person's saved list
//   /shared/ID              GET a view-only list, or POST {token, data} to publish it (empty data turns it off)
// Needs a secret called TMDB_KEY, and a D1 database bound as DB and set up with worker/schema.sql.
// Saved lists are locked by the visitor's browser. The key is in their private link, which never
// comes here, so they can't be read from the database. Nothing else about visitors is stored:
// the shared matches and filmographies don't say who asked for them.

import {lookups, EPISODE_SHOWS} from './films.js';

const SITE = 'https://griffinmalm.github.io'; // only pages on this site can read the answer
const CACHE_SECONDS = 60; // short, so the refresh button finds new films, but it can't flood Letterboxd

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
  return reply(200, parseFeed(await feed.text()));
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

// TMDB's search finds everyone, and its "known for" label misses people like Greta Gerwig (Acting), so check their credits.
async function people(env, q) {
  if (!q || q.length > 200) return reply(400, {error: 'Type a name to look up.'});
  const search = async page => {
    const r = await tmdb(env, '/search/person', {query: q, page});
    if (!r.ok) throw Error(`TMDB ${r.status}`);
    return (await r.json()).results || [];
  };
  const directs = p => p.known_for_department === 'Directing';
  const [first, second] = await Promise.all([search(1), search(2).catch(() => [])]);
  const all = [...new Map([...first, ...second.filter(directs)].map(p => [p.id, p])).values()].slice(0, 30);
  let failed = 0;
  const found = (await Promise.all(all.map(async p => {
    try {
      const r = await tmdb(env, '/person/' + p.id, {append_to_response: 'movie_credits,tv_credits'});
      if (!r.ok) throw Error();
      const text = await r.text();
      if (!text.includes('"job":"Director"')) return null; // skips reading most actors' long credits
      const d = JSON.parse(text), of = c => (c?.crew || []).filter(x => x.job === 'Director');
      const films = of(d.movie_credits), work = films.length || !directs(p) ? films : of(d.tv_credits);
      if (!work.length) return null;
      const top = work.reduce((a, b) => (b.vote_count || 0) > (a.vote_count || 0) ? b : a);
      return {id: p.id, name: p.name, known: top.title || top.name, votes: top.vote_count || 0};
    } catch { failed++; return null; }
  }))).filter(Boolean).sort((a, b) => b.votes - a.votes).slice(0, 6);
  if (failed && !found.length) return reply(502, {error: "Couldn't reach TMDB."});
  return reply(200, found, failed ? 'no-store' : 'public, max-age=3600');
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

/* ---------- film matches and filmographies, shared by everyone ----------
   Each request answers what the database has, then works out as many of the rest as fits.
   Answers are in the order asked: null means ask again, false means TMDB doesn't have it. */
const MATCH_VERSION = 1, DIR_VERSION = 1; // raise these when films.js changes, so shared results are worked out again
const DIRECTOR_DAYS = 7; // how long a filmography is kept before it's looked up again
const DAY = 86400000, MAX_LOOKUPS = 46; // lookups per request: the free plan allows 50
class Busy extends Error {}
class BadKey extends Error {}

class UsedUp extends Error {}

// Looks things up on TMDB, up to the limit for one request.
function counted(env) {
  const get = async (path, params) => {
    if (get.left < 1) throw new UsedUp();
    get.left--;
    const r = await tmdb(env, path, params).catch(() => { throw new Busy(); });
    if (r.ok) return r.json();
    await r.body?.cancel();
    if (r.status === 404) return null;
    throw r.status === 401 ? new BadKey() : r.status === 429 || r.status >= 500 ? new Busy() : Error('TMDB returned ' + r.status);
  };
  get.left = MAX_LOOKUPS;
  return get;
}
// The shared results are a shortcut, so if the database fails, carry on without them.
async function shared(env, sql, ...values) {
  try { return (await env.DB.prepare(sql).bind(...values).all()).results; } catch { return []; }
}
const raw = items => new Response(`[${items.join(',')}]`, {headers: {
  'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': SITE, 'cache-control': 'no-store'}});
const stopped = e => e instanceof BadKey ? reply(503, {error: "The site's TMDB key isn't working."}) : reply(503, {error: 'TMDB is busy. Try again.'});
async function readList(request, max, valid) {
  if (+request.headers.get('content-length') > 100000) return null;
  let list;
  try { list = JSON.parse(await request.text()); } catch { return null; }
  return Array.isArray(list) && list.length && list.length <= max && list.every(valid) ? list : null;
}
const whole = n => Number.isInteger(n) && n >= 0 && n < 1e10;

async function films(request, env) {
  const list = await readList(request, 100, f => Array.isArray(f) && f.length === 5 && typeof f[0] === 'string' && f[0].length <= 300
    && f.slice(1).every(whole) && (f[0] || f[2] || f[3]));
  if (!list) return reply(400, {error: 'Send up to 100 films.'});
  const keys = list.map(f => JSON.stringify(f)), now = Date.now();
  const have = new Map((await shared(env, 'SELECT key, data FROM matches WHERE key IN (SELECT value FROM json_each(?)) AND v = ? AND expires > ?',
    JSON.stringify(keys), MATCH_VERSION, now)).map(r => [r.key, r.data]));
  const get = counted(env), {film} = lookups(get), fresh = [];
  let error = null;
  for (const [i, [name, year, movie, tv, season]] of list.entries()) {
    if (have.has(keys[i])) continue;
    if (get.left < 20) break; // most films need 2 to 6
    const first = get.left === MAX_LOOKUPS;
    let rec;
    try { rec = await film({name, year, movie, tv, season}); } catch (e) {
      if (e instanceof Busy || e instanceof BadKey) { error = e; break; }
      if (e instanceof UsedUp && !first) break; // it goes first next time, with the whole allowance
      rec = {failed: true};
    }
    have.set(keys[i], JSON.stringify(rec));
    // Films nobody could match aren't kept, so the database only holds titles that TMDB has.
    if (rec && !rec.failed && rec.status !== 'none') fresh.push([keys[i], now + (rec.status === 'ok' ? 90 : 7) * DAY, JSON.stringify(rec)]);
  }
  if (fresh.length) await shared(env, `INSERT INTO matches (key, v, expires, data) SELECT value ->> 0, ?, value ->> 1, value ->> 2 FROM json_each(?) WHERE true
    ON CONFLICT (key) DO UPDATE SET v = excluded.v, expires = excluded.expires, data = excluded.data`, MATCH_VERSION, JSON.stringify(fresh));
  if (error && !have.size) return stopped(error);
  return raw(keys.map(k => have.get(k) ?? 'null'));
}

// With `update`, one that's more than a day old is looked up again: the visitor has seen a film that's missing from it.
async function directors(request, env, update) {
  const list = await readList(request, 25, n => whole(n) && n > 0);
  if (!list) return reply(400, {error: 'Send up to 25 ids.'});
  const now = Date.now(), have = new Map(), old = new Map();
  for (const r of await shared(env, 'SELECT id, v, done, expires, data FROM directors WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(list)))
    r.done && r.v === DIR_VERSION && r.expires > now + (update ? DIRECTOR_DAYS - 1 : 0) * DAY ? have.set(r.id, r.data) : old.set(r.id, r);
  const get = counted(env), {startDirector, continueDirector} = lookups(get);
  let error = null, worked = false;
  for (const id of new Set(list)) {
    if (have.has(id)) continue;
    if (get.left < 2 || error) break;
    try {
      const row = old.get(id), before = row && JSON.parse(row.data);
      // Carry on with one that's partly done. Otherwise start again, reusing runtimes that are already known.
      const d = row && !row.done && row.v === DIR_VERSION && row.expires > now ? before : await startDirector(id, before);
      if (!d) { have.set(id, 'false'); continue; }
      const waiting = d.todo.length;
      error = await continueDirector(d, get.left);
      if (error && !(error instanceof Busy || error instanceof BadKey)) { have.set(id, '{"failed":true}'); error = null; continue; }
      if (d.todo.length < waiting || !waiting) worked = true;
      const done = !d.todo.length;
      if (done) { delete d.todo; d.at = now; }
      const data = JSON.stringify(d);
      const kept = await shared(env, `INSERT INTO directors (id, v, done, expires, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE
        SET v = excluded.v, done = excluded.done, expires = excluded.expires, data = excluded.data RETURNING id`, id, DIR_VERSION, +done, now + (done ? DIRECTOR_DAYS : 1) * DAY, data);
      if (done) have.set(id, data);
      else if (!kept.length) return reply(503, {error: "The database isn't answering, so long filmographies can't be loaded."});
    } catch (e) {
      if (e instanceof Busy || e instanceof BadKey) { error = e; break; }
      have.set(id, '{"failed":true}');
    }
  }
  if (error && !have.size && !worked) return stopped(error);
  return raw(list.map(id => have.get(id) ?? 'null'));
}

async function episodes(env, n) {
  const id = EPISODE_SHOWS[/^\d{1,3}$/.test(n) ? n : -1], key = 'episodes ' + id, now = Date.now();
  if (!id) return reply(404, {error: 'No more shows.'});
  const [row] = await shared(env, 'SELECT data FROM matches WHERE key = ? AND v = ? AND expires > ?', key, MATCH_VERSION, now);
  let data = row?.data;
  if (!data) {
    try { data = JSON.stringify(await lookups(counted(env)).episodes(id)); } catch (e) { return stopped(e); }
    if (data !== '[]') await shared(env, 'INSERT INTO matches (key, v, expires, data) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET v = excluded.v, expires = excluded.expires, data = excluded.data',
      key, MATCH_VERSION, now + 30 * DAY, data);
  }
  return raw([data.slice(1, -1)]);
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

// View-only lists. Whoever has the link can work out the id, so changes also need the owner's token.
async function viewOnly(request, env, id) {
  if (!/^[\da-f]{64}$/.test(id)) return reply(404, {error: 'Not available.'});
  if (!env.DB) return reply(501, {error: "Sharing isn't set up."});
  if (request.method === 'GET') {
    const row = await env.DB.prepare('SELECT data FROM shares WHERE id = ?').bind(id).first();
    return row?.data ? reply(200, row) : reply(404, {error: 'Nothing is shared at that link.'});
  }
  if (+request.headers.get('content-length') > MAX_SIZE + 100) return reply(413, {error: 'That list is too big to share.'});
  let token, data;
  try { ({token, data} = JSON.parse(await request.text())); } catch { /* caught below */ }
  if (typeof token !== 'string' || !/^[\w-]{22}$/.test(token) || typeof data !== 'string' || !/^[\w-]*$/.test(data))
    return reply(400, {error: "That isn't a shared list."});
  if (data.length > MAX_SIZE) return reply(413, {error: 'That list is too big to share.'});
  const owner = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))].map(b => b.toString(16).padStart(2, '0')).join('');
  // A list that's been turned off keeps an empty row, so a device that hasn't heard yet can't bring it back.
  const old = await env.DB.prepare('SELECT owner, data FROM shares WHERE id = ?').bind(id).first();
  if (old && old.owner !== owner) return reply(403, {error: "That list isn't yours to change."});
  if (old && !old.data) return data ? reply(410, {error: 'That link was turned off.'}) : reply(200, {ok: true});
  if (!old && !data) return reply(200, {ok: true});
  const {meta} = await (old
    ? env.DB.prepare('UPDATE shares SET data = ?, updated = ? WHERE id = ? AND owner = ?').bind(data, Date.now(), id, owner)
    : env.DB.prepare('INSERT INTO shares (id, owner, data, updated) SELECT ?, ?, ?, ? WHERE (SELECT count(*) FROM shares) < ? ON CONFLICT DO NOTHING').bind(id, owner, data, Date.now(), MAX_SAVED)
  ).run();
  return meta.changes ? reply(200, {ok: true}) : reply(507, {error: 'The site has no room for more shared lists.'});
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
    const sharing = pathname.startsWith('/shared/');
    const lists = {'/films': films, '/directors': directors}[pathname];
    if (saving && request.method === 'OPTIONS') return new Response(null, {status: 204, headers: {
      'access-control-allow-origin': SITE, 'access-control-allow-methods': 'GET, PUT, DELETE', 'access-control-max-age': '86400'}});
    if (sharing ? !/^(GET|POST)$/.test(request.method) : lists ? request.method !== 'POST' : request.method !== 'GET' && !(saving && /^(PUT|DELETE)$/.test(request.method))) return reply(405, {error: 'Not available.'});
    try {
      if (pathname === '/check') return await check(env, searchParams.get('user'));
      // Keeps other websites off the key. Scripts can fake this, but can only reach the lookups above.
      if (request.headers.get('origin') !== SITE) return reply(403, {error: 'This only works from Director Tracker.'});
      if (pathname === '/diary') return await diary(searchParams.get('user'));
      if (lists) return await lists(request, env, searchParams.has('update'));
      if (pathname === '/people') return await people(env, (searchParams.get('q') || '').trim());
      if (pathname === '/episodes') return await episodes(env, searchParams.get('n') || '');
      if (pathname === '/runtimes') return await batch(env, searchParams.get('ids'), 'movie', 'runtime');
      if (pathname === '/types') return await batch(env, searchParams.get('ids'), 'tv', 'type');
      if (pathname.startsWith('/tmdb/')) return await lookup(env, pathname.slice(5), searchParams);
      if (sharing) return await viewOnly(request, env, pathname.slice(8));
      if (saving) return await saved(request, env, pathname.slice(7), searchParams);
    } catch {
      return reply(502, {error: saving || sharing ? "The database isn't answering." : "Couldn't reach TMDB."});
    }
    return reply(404, {error: 'Not available.'});
  },
};
