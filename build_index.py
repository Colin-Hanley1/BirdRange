"""Build docs/data/species_county_index.json + docs/data/taxonomy.json.

Walks every US county via the eBird API and stores the lifetime species list
for each, plus the trimmed eBird species taxonomy. Together these two files
back the fully-client-side frontend in docs/ (no server needed at runtime).

Usage:
    .venv/bin/python build_index.py             # default concurrency 6
    .venv/bin/python build_index.py 10          # override concurrency
    .venv/bin/python build_index.py 6 --resume  # keep existing county entries

Re-run when you want fresh data (annual is plenty).
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from pathlib import Path

from dotenv import load_dotenv

from ebird import EBirdClient
from fips import US_STATE_CODES, ebird_to_county_fips

load_dotenv()

DATA_DIR = Path(__file__).parent / "docs" / "data"
INDEX_PATH = DATA_DIR / "species_county_index.json"
TAXONOMY_PATH = DATA_DIR / "taxonomy.json"


def load_api_key() -> str:
    key = os.environ.get("EBIRD_API_KEY")
    if key:
        return key
    key_file = Path(__file__).parent / "key.txt"
    if key_file.exists():
        return key_file.read_text().strip()
    raise SystemExit("EBIRD_API_KEY env var not set and key.txt missing")


def parse_args(argv: list[str]) -> tuple[int, bool]:
    concurrency = 6
    resume = False
    for a in argv[1:]:
        if a == "--resume":
            resume = True
        else:
            try:
                concurrency = int(a)
            except ValueError:
                raise SystemExit(f"unexpected argument: {a!r}")
    return concurrency, resume


async def main() -> None:
    concurrency, resume = parse_args(sys.argv)
    api_key = load_api_key()
    client = EBirdClient(api_key, concurrency=concurrency)

    existing: dict[str, list[str]] = {}
    if resume and INDEX_PATH.exists():
        try:
            existing = json.loads(INDEX_PATH.read_text()).get("counties", {})
            print(f"resume: {len(existing)} counties already cached")
        except Exception as exc:  # noqa: BLE001
            print(f"resume: couldn't read existing index ({exc}); starting fresh")
            existing = {}

    print(f"listing counties in {len(US_STATE_CODES)} states (concurrency={concurrency})…")
    state_results = await asyncio.gather(
        *(client.list_subnational2(state) for state in US_STATE_CODES),
        return_exceptions=True,
    )
    all_county_codes: list[str] = []
    for state, result in zip(US_STATE_CODES, state_results):
        if isinstance(result, Exception):
            print(f"  ! {state}: {result}")
            continue
        all_county_codes.extend(result)
    print(f"got {len(all_county_codes)} counties total")

    pending = [
        code
        for code in all_county_codes
        if (ebird_to_county_fips(code) or "") not in existing
    ]
    print(
        f"fetching species lists for {len(pending)} counties "
        f"({len(all_county_codes) - len(pending)} already cached)…"
    )

    county_to_species: dict[str, list[str]] = dict(existing)
    done = [0]
    failures = [0]
    start = time.time()
    flush_lock = asyncio.Lock()

    async def write_partial() -> None:
        async with flush_lock:
            INDEX_PATH.parent.mkdir(parents=True, exist_ok=True)
            tmp = INDEX_PATH.with_suffix(".tmp")
            payload = {
                "version": 1,
                "built_at_partial": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "counties": county_to_species,
            }
            tmp.write_text(json.dumps(payload))
            tmp.replace(INDEX_PATH)

    async def fetch_one(code: str) -> None:
        species = await client.species_list(code)
        fips = ebird_to_county_fips(code)
        done[0] += 1
        if species and fips:
            county_to_species[fips] = species
        else:
            failures[0] += 1
        if done[0] % 25 == 0 or done[0] == len(pending):
            elapsed = time.time() - start
            rate = done[0] / max(elapsed, 0.01)
            eta = (len(pending) - done[0]) / max(rate, 0.01)
            print(
                f"  {done[0]}/{len(pending)} ({done[0] * 100 // max(len(pending), 1)}%)  "
                f"{rate:.1f} req/s  eta ~{int(eta)}s  empty/failed={failures[0]}",
                flush=True,
            )
        if done[0] % 200 == 0:
            await write_partial()

    await asyncio.gather(*(fetch_one(code) for code in pending), return_exceptions=True)

    INDEX_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": 1,
        "built_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "counties": county_to_species,
    }
    tmp = INDEX_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload))
    tmp.replace(INDEX_PATH)

    elapsed = time.time() - start
    size_kb = INDEX_PATH.stat().st_size // 1024
    print(
        f"\ndone in {elapsed:.1f}s. counties: {len(county_to_species)} "
        f"(empty/failed this run: {failures[0]}). file: {INDEX_PATH} ({size_kb} KB)"
    )

    print("fetching taxonomy…")
    taxa = await client.load_taxonomy()
    slim = [
        {
            "speciesCode": t.species_code,
            "comName": t.com_name,
            "sciName": t.sci_name,
            "familyCode": t.family_code,
            "familyComName": t.family_com_name,
        }
        for t in taxa
    ]
    tmp_tax = TAXONOMY_PATH.with_suffix(".tmp")
    tmp_tax.write_text(json.dumps(slim))
    tmp_tax.replace(TAXONOMY_PATH)
    print(
        f"taxonomy: {len(slim)} species. file: {TAXONOMY_PATH} "
        f"({TAXONOMY_PATH.stat().st_size // 1024} KB)"
    )

    await client.close()


if __name__ == "__main__":
    asyncio.run(main())
