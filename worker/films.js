// Works out which TMDB title a Letterboxd film is, and what each director has made.
// The results are the same for everyone, so worker.js keeps them in the database and shares them.

const SHORT_MAX = 39, TVM = 10770;
const norm = s => { const n = (s || '').normalize('NFKD').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, ''); return n || s; };
const yr = d => +(d || '').slice(0, 4) || 0;

/* ---------- shows whose episodes Letterboxd lists as separate films ----------
   TMDB show ids. Every episode counts for its directors, titled like "Black Mirror: San Junipero". */
export const EPISODE_SHOWS = [
  42009, // Black Mirror
  86831, // Love, Death & Robots
];
const tidy = t => t === t.toUpperCase() ? t.toLowerCase().replace(/(^|[\s-])\p{L}/gu, c => c.toUpperCase()) : t;
function episodeRecord(show, season, e) {
  const short = e.runtime > 0 && e.runtime <= SHORT_MAX, genres = (show.genres || []).map(g => g.id);
  const crew = (e.crew || []).filter(c => c.job === 'Director');
  return {id: `t${show.id}s${e.season_number}e${e.episode_number}`, title: `${show.name}: ${tidy(e.name)}`, date: e.air_date || '', year: yr(e.air_date), short,
    genres: short ? genres : [...genres, TVM], poster: season.poster_path || show.poster_path, directors: [...new Map(crew.map(c => [c.id, {id: c.id, name: c.name}])).values()]};
}

const directorsOnly = crew => (crew || []).filter(c => c.job === 'Director');

// `tmdb(path, params)` returns TMDB's answer, or null if TMDB doesn't have it.
export function lookups(tmdb) {
  async function movieRecord(id, status) {
    const m = await tmdb('/movie/' + id, {append_to_response: 'credits'});
    if (!m) return null;
    const ds = new Map((m.credits?.crew || []).filter(c => c.job === 'Director').map(c => [c.id, {id: c.id, name: c.name}]));
    return {id: m.id, title: m.title, year: yr(m.release_date), directors: [...ds.values()], status};
  }
  // Miniseries ids get a "t" in front, because TMDB numbers films and TV separately.
  // Other shows need a season (Letterboxd lists Beef's first season, though TMDB calls Beef an ongoing series).
  async function seriesRecord(id, status, {year = 0, season = 0, miniOnly = false} = {}) {
    const m = await tmdb('/tv/' + id, {append_to_response: 'aggregate_credits'});
    if (!m || (miniOnly && m.type !== 'Miniseries')) return null;
    const rec = (key, title, date, poster, crew) => ({id: key, title, year: yr(date), status, series: true, date: date || '', poster,
      genres: (m.genres || []).map(g => g.id), directors: [...new Map(crew.map(c => [c.id, {id: c.id, name: c.name}])).values()]});
    if (m.type === 'Miniseries' && !season)
      return rec('t' + m.id, m.name, m.first_air_date, m.poster_path, (m.aggregate_credits?.crew || []).filter(c => c.jobs.some(j => j.job === 'Director')));
    const n = season || (m.seasons || []).find(x => x.season_number > 0 && yr(x.air_date) === year)?.season_number || 1;
    const sn = await tmdb(`/tv/${id}/season/${n}`);
    if (!sn) return null;
    return rec(`t${m.id}s${n}`, n > 1 ? `${m.name}: ${sn.name}` : m.name, sn.air_date, sn.poster_path || m.poster_path,
      (sn.episodes || []).flatMap(e => e.crew || []).filter(c => c.job === 'Director'));
  }

  async function matchFilm(f) {
    const want = norm(f.name);
    const exact = m => norm(m.title) === want || norm(m.original_title) === want;
    const gap = m => f.year ? Math.abs(yr(m.release_date) - f.year) : 0;
    let res = f.year ? (await tmdb('/search/movie', {query: f.name, primary_release_year: f.year}))?.results || [] : [];
    // An obscure exact match can hide a well-known film TMDB dates a year apart, so search wider for those too.
    if (!res.some(m => exact(m) && (m.vote_count || 0) >= 200)) res = res.concat((await tmdb('/search/movie', {query: f.name}))?.results || []);
    res = [...new Map(res.map(m => [m.id, m])).values()];
    const votes = (a, b) => (b.vote_count || 0) - (a.vote_count || 0);
    const releasedThen = async m => ((await tmdb(`/movie/${m.id}/release_dates`))?.results || [])
      .some(c => c.release_dates.some(d => yr(d.release_date) === f.year));
    let pick, status = 'ok', confirmed = false;
    for (const g of [0, 1]) {
      const c = res.filter(m => exact(m) && gap(m) === g).sort(votes);
      if (c.length) {
        pick = c[0];
        // Two similarly known films with the same title and year: a person should check.
        if (c[1] && (c[1].vote_count || 0) * 10 >= (c[0].vote_count || 0)) status = 'check';
        break;
      }
    }
    if (pick && gap(pick) === 0) {
      const near = res.filter(m => exact(m) && gap(m) === 1).sort(votes)[0];
      if (near && near.vote_count >= 200 && near.vote_count >= 10 * (pick.vote_count || 0) && await releasedThen(near)) { pick = near; status = 'ok'; }
    }
    if (!pick) {
      // Letterboxd and TMDB can disagree on the year (festival premiere or later release), so look at every release date.
      const same = res.filter(exact).sort(votes).slice(0, 5);
      for (const m of same) if (await releasedThen(m)) { pick = m; confirmed = true; break; }
      if (!pick) {
        pick = same.filter(m => gap(m) <= 10).sort((a, b) => gap(a) - gap(b))[0] || res.find(m => gap(m) <= 1);
        status = 'check';
      }
    }
    // Letterboxd includes some miniseries, which TMDB files under TV.
    const weak = !pick || !exact(pick) || gap(pick) > 1;
    if (weak || (pick.vote_count || 0) < 200) {
      const tv = ((await tmdb('/search/tv', {query: f.name}))?.results || [])
        .filter(m => (norm(m.name) === want || norm(m.original_name) === want) && (!f.year || Math.abs(yr(m.first_air_date) - f.year) <= 1)).sort(votes);
      for (const m of tv.slice(0, 3)) {
        if (!weak && (m.vote_count || 0) < 10 * Math.max(1, pick.vote_count || 0)) break;
        const rec = await seriesRecord(m.id, 'ok', {year: f.year, miniOnly: !weak || confirmed});
        if (rec) return rec;
      }
    }
    if (weak && !confirmed) {
      const ep = await matchEpisode(f);
      if (ep) return {...ep, status: 'ok'};
    }
    if (pick && !confirmed && (!exact(pick) || gap(pick) > 1)) status = 'guess'; // wrong title or year: not counted until confirmed
    return pick && await movieRecord(pick.id, status) || {status: 'none', directors: []};
  }

  // For any other series: "Show: Episode" from your export.
  async function matchEpisode(f) {
    for (let i = f.name.indexOf(': '), n = 0; i > 0 && n < 2; i = f.name.indexOf(': ', i + 1), n++) {
      const name = norm(f.name.slice(0, i)), ep = norm(f.name.slice(i + 2));
      const shows = ((await tmdb('/search/tv', {query: f.name.slice(0, i)}))?.results || []).filter(m => norm(m.name) === name || norm(m.original_name) === name);
      for (const m of shows.slice(0, 2)) {
        const show = await tmdb('/tv/' + m.id);
        // A season can run into the next year, so include the one that started the year before.
        for (const x of (show?.seasons || []).filter(x => f.year - yr(x.air_date) >= -1 && f.year - yr(x.air_date) <= 2)) {
          const sn = await tmdb(`/tv/${m.id}/season/${x.season_number}`);
          const e = (sn?.episodes || []).find(e => norm(e.name) === ep && Math.abs(yr(e.air_date) - f.year) <= 1);
          if (e) return episodeRecord(show, sn, e);
        }
      }
    }
    return null;
  }

  // f is {name, year, movie, tv, season}. Without a name, only the exact id will do.
  async function film(f) {
    const exact = f.movie ? await movieRecord(f.movie, 'ok') : f.tv ? await seriesRecord(f.tv, 'ok', f) : null;
    return exact || (f.name ? matchFilm(f) : false);
  }

  async function episodes(id) {
    const show = await tmdb('/tv/' + id);
    const seasons = await Promise.all((show?.seasons || []).filter(x => x.season_number > 0).map(x => tmdb(`/tv/${id}/season/${x.season_number}`)));
    return seasons.flatMap(sn => (sn?.episodes || []).map(e => episodeRecord(show, sn, e)));
  }

  // A filmography before its runtimes and show types are known. `todo` lists what's still to ask:
  // a number is a film that needs its runtime, and an object is a show that counts if it's a miniseries.
  async function startDirector(id, old) {
    const p = await tmdb('/person/' + id, {append_to_response: 'movie_credits,tv_credits'});
    if (!p) return false;
    const known = new Map((old?.films || []).filter(f => f.runtime).map(f => [f.id, f.runtime]));
    const films = new Map(directorsOnly(p.movie_credits?.crew).map(c => [c.id,
      {id: c.id, title: c.title, date: c.release_date || '', genres: c.genre_ids || [], video: !!c.video, poster: c.poster_path, short: false}]));
    const todo = [];
    for (const f of films.values()) if (f.date) known.has(f.id) ? setRuntime(f, known.get(f.id)) : todo.push(f.id);
    const titles = new Set([...films.values()].map(f => norm(f.title)));
    for (const c of new Map(directorsOnly(p.tv_credits?.crew).map(c => [c.id, c])).values())
      if (c.first_air_date && !titles.has(norm(c.name))) // same title as a film: usually a recut of it
        todo.push({id: 't' + c.id, title: c.name, date: c.first_air_date, genres: c.genre_ids || [], poster: c.poster_path, short: false, series: true});
    return {id, name: p.name, photo: p.profile_path, films: [...films.values()], todo};
  }
  // Credits don't include runtimes, and TMDB's runtime search mislabels some features, so ask for them one by one.
  const setRuntime = (f, n) => { f.runtime = n || 0; f.short = f.runtime > 0 && f.runtime <= SHORT_MAX; };
  // Does up to `max` of the list. Whatever fails stays on it. Returns the last failure, if any.
  async function continueDirector(d, max) {
    const now = d.todo.splice(0, max), byId = new Map(d.films.map(f => [f.id, f])), again = [];
    let error = null;
    await Promise.all(now.map(async x => {
      try {
        if (typeof x === 'number') setRuntime(byId.get(x), (await tmdb('/movie/' + x))?.runtime);
        else if ((await tmdb('/tv/' + x.id.slice(1)))?.type === 'Miniseries') d.films.push(x);
      } catch (e) { again.push(x); error = e; }
    }));
    d.todo.unshift(...again);
    return error;
  }
  return {film, episodes, startDirector, continueDirector};
}
