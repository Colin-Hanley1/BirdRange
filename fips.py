"""US state postal code to 2-digit FIPS code mapping.

Used to scope point-in-polygon county lookups to the state we're already
querying eBird at — the obs payload includes lat/lng but no subnational
codes, so the locator only has to walk one state's counties per observation.
"""

STATE_FIPS: dict[str, str] = {
    "AL": "01", "AK": "02", "AZ": "04", "AR": "05", "CA": "06",
    "CO": "08", "CT": "09", "DE": "10", "DC": "11", "FL": "12",
    "GA": "13", "HI": "15", "ID": "16", "IL": "17", "IN": "18",
    "IA": "19", "KS": "20", "KY": "21", "LA": "22", "ME": "23",
    "MD": "24", "MA": "25", "MI": "26", "MN": "27", "MS": "28",
    "MO": "29", "MT": "30", "NE": "31", "NV": "32", "NH": "33",
    "NJ": "34", "NM": "35", "NY": "36", "NC": "37", "ND": "38",
    "OH": "39", "OK": "40", "OR": "41", "PA": "42", "RI": "44",
    "SC": "45", "SD": "46", "TN": "47", "TX": "48", "UT": "49",
    "VT": "50", "VA": "51", "WA": "53", "WV": "54", "WI": "55",
    "WY": "56",
}

US_STATE_CODES: list[str] = [f"US-{abbrev}" for abbrev in STATE_FIPS.keys()]


def ebird_to_county_fips(region_code: str) -> str | None:
    """Convert eBird subnational2 code (e.g. 'US-MT-077') to 5-digit county FIPS ('30077')."""
    parts = region_code.split("-")
    if len(parts) != 3 or parts[0] != "US":
        return None
    state_fips = STATE_FIPS.get(parts[1])
    if state_fips is None or len(parts[2]) != 3:
        return None
    return state_fips + parts[2]
