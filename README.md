# BirdRange

A static, fully-client-side site that highlights US counties where any set of
bird species' ranges overlap, using eBird's lifetime per-county species lists.

```
docs/                          ← what gets served (GitHub Pages root)
├── index.html
├── app.js                     ← search + overlap + county lookup, all in JS
├── style.css
└── data/
    ├── species_county_index.json  (~8 MB — every US county's species list)
    └── taxonomy.json              (~1.7 MB — eBird species taxonomy)

build_index.py                 ← run periodically to refresh the two JSON files
ebird.py                       ← eBird API client used only by build_index.py
fips.py                        ← state postal → FIPS prefix mapping
```

The site has **no backend**. The frontend loads the two JSON files at startup
(~2–3 MB gzipped) and does all search ranking, set intersection, and county
lookups in the browser. After first load it's cached.

## Run locally

```bash
python3 -m http.server -d docs 8000
```

Open <http://localhost:8000>. Any static-file server works (`npx serve docs`,
`darkhttpd docs`, etc.) — there's nothing to install.

## Refresh the data

When you want fresh eBird data (annual is plenty), get a key at
<https://ebird.org/api/keygen>, drop it in `key.txt` (gitignored) or set
`EBIRD_API_KEY`, then:

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python build_index.py            # ~3 min at polite concurrency 6
# .venv/bin/python build_index.py 10        # bump concurrency
# .venv/bin/python build_index.py --resume  # skip already-cached counties
```

`build_index.py` walks every US county and writes both
`docs/data/species_county_index.json` and `docs/data/taxonomy.json`. Commit
the refreshed files and re-deploy.

## Deploy to GitHub Pages

1. Push the repo to GitHub.
2. **Settings → Pages**: set the source to **Deploy from a branch**, branch
   `main`, folder `/docs`.
3. Wait ~30 seconds for the first deploy. Your site is at
   `https://<user>.github.io/<repo>/`.

That's it. The whole site is the contents of `docs/`. No build step, no
secrets in the deploy, no eBird key on the server — the eBird key is only
used during local data refresh.

### What the user downloads

- `species_county_index.json` (~8 MB raw; ~2 MB over the wire after gzip,
  which GitHub Pages applies automatically)
- `taxonomy.json` (~1.7 MB raw; ~400 KB gzipped)
- US counties geojson loaded from a public CDN

After the first visit the browser caches everything, so subsequent visits
are instant.

## Behavior notes

- **Range = anywhere this species has ever been recorded in eBird's
  database for that county.** That includes vagrants. With several species
  selected, the intersection naturally tightens the result.
- When *no* county contains every selected species, the map highlights the
  next-best tier — counties tied at the highest species count — in amber,
  with a "Best match (M of N)" legend.
- US territories (PR, VI, GU, etc.) are skipped because the Plotly counties
  GeoJSON used by the frontend doesn't include them.

## Accessibility

- All categorical highlight colors come from the Okabe-Ito palette and are
  designed to be distinguishable across the most common forms of color
  vision deficiency (deuteranopia, protanopia, tritanopia). The "all
  species" highlight is bluish green; "best match" is orange.
- Every interactive control has at least a 44×44 px touch target on mobile.
