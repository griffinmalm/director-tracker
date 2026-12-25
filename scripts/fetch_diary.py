"""Save recent Letterboxd diary films to diary.json.

The username comes from letterboxd-username.txt. Without that file, this only checks that
Letterboxd's feeds can be read, using Letterboxd's own account, and saves nothing.
"""
import json
import pathlib
import re
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

ROOT = pathlib.Path(__file__).resolve().parent.parent
USER_FILE = ROOT / "letterboxd-username.txt"
OUT = ROOT / "diary.json"


def fetch(user):
    request = urllib.request.Request(f"https://letterboxd.com/{user}/rss/", headers={"User-Agent": "director-tracker"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def parse(xml):
    films = []
    for item in ET.fromstring(xml).iter("item"):
        # Tags look like {https://letterboxd.com}filmTitle; keep the last part.
        tags = {child.tag.rsplit("}", 1)[-1]: (child.text or "").strip() for child in item}
        if not tags.get("filmTitle") or not tags.get("watchedDate"):
            continue  # lists and other posts
        film = {"title": tags["filmTitle"], "year": int(tags.get("filmYear") or 0), "watched": tags["watchedDate"]}
        for tag, name in (("movieId", "movie"), ("tvId", "tv")):
            if tags.get(tag, "").isdigit():
                film[name] = int(tags[tag])
        films.append(film)
    return films


def merge(old, new):
    """Keep earlier films, since the feed only holds recent ones."""
    films = {(f["title"], f["year"], f["watched"]): f for f in old + new}
    return sorted(films.values(), key=lambda f: (f["watched"], f["title"]), reverse=True)


def main():
    user = USER_FILE.read_text().strip() if USER_FILE.exists() else ""
    if user and not re.fullmatch(r"[A-Za-z0-9_]+", user):
        sys.exit("letterboxd-username.txt should hold only a username.")
    try:
        xml = fetch(user or "crew")
    except urllib.error.HTTPError as error:
        sys.exit(f"Letterboxd refused the feed: HTTP {error.code}")
    films = parse(xml)
    print(f"Read the feed: {len(xml)} bytes, {len(films)} diary films, {sum('movie' in f for f in films)} with a TMDB film id.")
    if not user:
        print("No username set, so nothing was saved.")
        return
    old = json.loads(OUT.read_text()) if OUT.exists() else []
    films = merge(old, films)
    if films != old:
        OUT.write_text(json.dumps(films, ensure_ascii=False, indent=1) + "\n")
        print(f"Saved {len(films)} films.")


if __name__ == "__main__":
    main()
