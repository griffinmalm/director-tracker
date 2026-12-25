// Cloudflare Worker: returns anyone's recent Letterboxd diary films as JSON.
//   https://<worker address>/?user=griffinmalm
// It stores nothing except a 15-minute cache, so Letterboxd isn't asked again on every visit.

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

const reply = (status, body, cache = 'no-store') => new Response(JSON.stringify(body), {status, headers: {
  'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': SITE, 'cache-control': cache}});

export default {
  async fetch(request) {
    if (request.method !== 'GET') return reply(405, {error: 'Only GET is supported.'});
    const user = (new URL(request.url).searchParams.get('user') || '').toLowerCase();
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
  },
};
