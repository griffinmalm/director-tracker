# Director Tracker

Shows how much of each director's filmography you've seen, using your Letterboxd export.

Open the site: https://griffinmalm.github.io/director-tracker/

You need:

1. A free [TMDB API key](https://www.themoviedb.org/settings/api)
2. Your Letterboxd export (Settings, Data, Export your data)

The whole app is `index.html`. Your key and film history stay in your browser. Film titles and director names are sent to TMDB to look them up.

A scheduled job (`.github/workflows/diary.yml`) saves recent films from the diary of the user in `letterboxd-username.txt` to `diary.json`. The app adds them if you tick the diary box.

This product uses the TMDB API but is not endorsed or certified by TMDB.
