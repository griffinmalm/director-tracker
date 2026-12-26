# Director Tracker

Shows how much of each director's filmography you've seen, using your Letterboxd export.

Open the site: https://griffinmalm.github.io/director-tracker/

You need your Letterboxd export (Settings, Data, Export your data). If you also enter your Letterboxd username, new films from your diary are added whenever you open the site.

## How it works

- `index.html` is the whole app. Films, username and results stay in the visitor's browser, unless they choose to save online.
- `worker/worker.js` is a Cloudflare Worker that reads Letterboxd diary feeds and does the TMDB lookups. It needs a secret called `TMDB_KEY` and a D1 database bound as `DB`, set up with `worker/schema.sql`. To test it, open `/check?user=name` on its address.
- `worker/films.js` matches Letterboxd films to TMDB and builds each director's filmography.
- The database keeps matches and filmographies, which everyone shares, the lists people save online, which only their private links can open, and view-only copies, which only the view-only links can open.

This product uses the TMDB API but is not endorsed or certified by TMDB.
