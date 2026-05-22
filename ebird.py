"""Thin async eBird client. Just the endpoints we actually need:

  - load_taxonomy(): species list for autocomplete
  - list_subnational2(state): county region codes for a US state
  - species_list(region): every species code ever recorded in that region

Range data is precomputed by build_index.py and queried in-memory by
index_store.py — the server doesn't call eBird at request time.
"""

from __future__ import annotations

import asyncio
import random
from dataclasses import dataclass

import httpx

EBIRD_BASE = "https://api.ebird.org/v2"
MAX_RETRIES = 3
RETRY_BASE_DELAY = 1.5


@dataclass(frozen=True)
class Taxon:
    species_code: str
    com_name: str
    sci_name: str
    family_code: str = ""
    family_com_name: str = ""


class EBirdClient:
    def __init__(self, api_key: str, concurrency: int = 6):
        if not api_key:
            raise ValueError("eBird API key is required")
        self._sem = asyncio.Semaphore(concurrency)
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(20.0, connect=10.0),
            headers={"X-eBirdApiToken": api_key},
            base_url=EBIRD_BASE,
        )
        self._taxonomy: list[Taxon] | None = None
        self._taxonomy_lock = asyncio.Lock()

    async def close(self) -> None:
        await self._client.aclose()

    async def _get_json(self, path: str, params: dict | None = None):
        for attempt in range(MAX_RETRIES):
            async with self._sem:
                try:
                    resp = await self._client.get(path, params=params)
                except httpx.HTTPError:
                    resp = None
            if resp is not None and resp.status_code == 200:
                try:
                    return resp.json()
                except ValueError:
                    pass
            if resp is not None and resp.status_code in (400, 404):
                return None  # don't retry client errors
            if attempt < MAX_RETRIES - 1:
                delay = RETRY_BASE_DELAY * (2 ** attempt) + random.uniform(0, 0.5)
                await asyncio.sleep(delay)
        return None

    async def load_taxonomy(self) -> list[Taxon]:
        if self._taxonomy is not None:
            return self._taxonomy
        async with self._taxonomy_lock:
            if self._taxonomy is not None:
                return self._taxonomy
            data = await self._get_json(
                "/ref/taxonomy/ebird",
                params={"fmt": "json", "cat": "species", "locale": "en"},
            )
            if not data:
                raise RuntimeError("Failed to load eBird taxonomy")
            self._taxonomy = [
                Taxon(
                    species_code=row["speciesCode"],
                    com_name=row.get("comName", ""),
                    sci_name=row.get("sciName", ""),
                    family_code=row.get("familyCode", "") or "",
                    family_com_name=row.get("familyComName", "") or "",
                )
                for row in data
                if row.get("category") == "species"
            ]
            return self._taxonomy

    async def list_subnational2(self, state_region_code: str) -> list[str]:
        """Return county region codes (e.g. 'US-MT-077') for a US state."""
        data = await self._get_json(f"/ref/region/list/subnational2/{state_region_code}")
        if not data:
            return []
        return [row["code"] for row in data if "code" in row]

    async def species_list(self, region_code: str) -> list[str]:
        """All species codes ever recorded in the given region."""
        data = await self._get_json(f"/product/spplist/{region_code}")
        if not isinstance(data, list):
            return []
        return data
