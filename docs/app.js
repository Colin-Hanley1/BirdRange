// BirdRange frontend — Leaflet map of US counties; shades counties by how many
// of the selected species have eBird records there.

const COUNTIES_URL =
  "https://raw.githubusercontent.com/plotly/datasets/master/geojson-counties-fips.json";

// Colorblind-safe chip palette derived from Okabe-Ito (used across deuteranopia,
// protanopia, and tritanopia studies as a categorically distinguishable set),
// slightly muted to sit comfortably on the cream UI.
const COLORS = [
  "#3d8567", // bluish green   (Okabe-Ito #009E73)
  "#b04a36", // vermillion     (Okabe-Ito #D55E00)
  "#1f5a87", // blue           (Okabe-Ito #0072B2)
  "#c9a227", // mustard yellow (Okabe-Ito #F0E442 darkened)
  "#9c5984", // reddish purple (Okabe-Ito #CC79A7)
  "#4a98c4", // sky blue       (Okabe-Ito #56B4E9)
  "#d99100", // orange         (Okabe-Ito #E69F00)
  "#5b463c", // dark warm gray
];

const HIGHLIGHT_FULL = "#3d8567";      // bluish green — every selected species present
const HIGHLIGHT_PARTIAL = "#d99100";   // orange — best match when full overlap is empty
const COUNTY_IDLE = "#dccfa9";         // soft tan
const COUNTY_STROKE = "#b39c70";       // muted border
const COUNTY_PARTIAL = "#c98654";      // warm tan ramp for some-species counties

// Where the prebuilt static data lives, relative to index.html.
const DATA_TAXONOMY_URL = "./data/taxonomy.json";
const DATA_INDEX_URL = "./data/species_county_index.json";

const SUGGESTION_LIMIT = 12;
const FAMILY_LIMIT = 6;

// For chips past the curated 8 we cycle through colorblind-safer hues
// (avoiding the green↔red and red↔orange confusion zones) and alternate
// lightness so adjacent chips remain distinguishable.
function chipColor(i) {
  if (i < COLORS.length) return COLORS[i];
  const idx = i - COLORS.length;
  const safeHues = [200, 30, 280, 165, 235, 320, 50, 15];
  const hue = safeHues[idx % safeHues.length];
  const lightness = 36 + ((idx / safeHues.length) | 0) * 9;
  return `hsl(${hue}, 48%, ${lightness}%)`;
}

const state = {
  species: [], // [{speciesCode, comName, sciName, color}]
  countiesLayer: null,
  countiesGeo: null,
  countyIndex: [], // [{fips, name, state, search}]
  lastResult: null,
  // Static data loaded once at init from /data/*.json
  taxonomy: [],                // [{speciesCode, comName, sciName, familyCode, familyComName}]
  taxaByCode: new Map(),       // speciesCode -> taxon
  countyToSpecies: {},         // fips -> [speciesCode, ...]
  speciesToCounties: new Map(),// speciesCode -> Set<fips>
  familyGroups: new Map(),     // familyCode -> [taxon, ...]
  indexBuiltAt: "",
  dataReady: false,
};

const els = {
  search: document.getElementById("search"),
  suggestions: document.getElementById("suggestions"),
  chips: document.getElementById("chips"),
  run: document.getElementById("run"),
  status: document.getElementById("status"),
  results: document.getElementById("results"),
  resultsClose: document.getElementById("resultsClose"),
  overlapCount: document.getElementById("overlapCount"),
  overlapLabel: document.getElementById("overlapLabel"),
  overlapStat: document.getElementById("overlapStat"),
  speciesStats: document.getElementById("speciesStats"),
  legend: document.getElementById("legend"),
  legendTopSwatch: document.getElementById("legendTopSwatch"),
  legendTopLabel: document.getElementById("legendTopLabel"),
  builtAtLabel: document.getElementById("builtAtLabel"),
  clearAllBtn: document.getElementById("clearAllBtn"),
  // County browse modal
  browseCountyBtn: document.getElementById("browseCountyBtn"),
  countyModal: document.getElementById("countyModal"),
  modalTitle: document.getElementById("modalTitle"),
  modalBack: document.getElementById("modalBack"),
  modalClose: document.getElementById("modalClose"),
  countyPickerView: document.getElementById("countyPickerView"),
  countyDetailView: document.getElementById("countyDetailView"),
  countySearch: document.getElementById("countySearch"),
  countyResults: document.getElementById("countyResults"),
  countyPickerHint: document.getElementById("countyPickerHint"),
  countyDetailCount: document.getElementById("countyDetailCount"),
  speciesFilter: document.getElementById("speciesFilter"),
  countySpeciesList: document.getElementById("countySpeciesList"),
};

// ---------- Static data loading ----------

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function familyShortName(name) {
  if (!name) return "";
  const idx = name.indexOf("(");
  return (idx >= 0 ? name.slice(0, idx) : name).trim();
}

async function loadStaticData() {
  const [taxoResp, indexResp] = await Promise.all([
    fetch(DATA_TAXONOMY_URL),
    fetch(DATA_INDEX_URL),
  ]);
  if (!taxoResp.ok) throw new Error(`Couldn't load taxonomy (HTTP ${taxoResp.status})`);
  if (!indexResp.ok) throw new Error(`Couldn't load county index (HTTP ${indexResp.status})`);

  const [taxonomy, indexData] = await Promise.all([taxoResp.json(), indexResp.json()]);

  state.taxonomy = taxonomy;
  state.taxaByCode = new Map(taxonomy.map((t) => [t.speciesCode, t]));
  state.countyToSpecies = indexData.counties || {};
  state.indexBuiltAt = indexData.built_at || indexData.built_at_partial || "";

  // Inverted species → counties (Set per species).
  const inverted = new Map();
  for (const [fips, spList] of Object.entries(state.countyToSpecies)) {
    if (!Array.isArray(spList)) continue;
    for (const sp of spList) {
      let set = inverted.get(sp);
      if (!set) { set = new Set(); inverted.set(sp, set); }
      set.add(fips);
    }
  }
  state.speciesToCounties = inverted;

  // Family code → list of taxa.
  const families = new Map();
  for (const t of taxonomy) {
    if (!t.familyCode) continue;
    let arr = families.get(t.familyCode);
    if (!arr) { arr = []; families.set(t.familyCode, arr); }
    arr.push(t);
  }
  state.familyGroups = families;
  state.dataReady = true;
}

// ---------- Local search (port of the old /api/search ranking) ----------

function localSearch(rawQuery) {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return { species: [], families: [] };

  const escaped = escapeRegex(needle);
  const reWord = new RegExp(`\\b${escaped}\\b`);
  const reWPrefix = new RegExp(`\\b${escaped}\\w*`);

  // Bucket 0: common name ends with the query as a whole word
  // Bucket 1: common name has the query as a whole word elsewhere
  // Bucket 2: sci name has the query as a whole word
  // Bucket 3: common name has a word starting with query
  // Bucket 4: sci name has a word starting with query
  // Bucket 5: common name substring fallback
  // Bucket 6: sci name substring fallback
  const buckets = [[], [], [], [], [], [], []];
  const seenFamilies = new Set();
  const famStarts = [];
  const famContains = [];

  for (const t of state.taxonomy) {
    const com = (t.comName || "").toLowerCase();
    const sci = (t.sciName || "").toLowerCase();
    if (reWord.test(com)) {
      if (com.trimEnd().endsWith(needle)) buckets[0].push(t);
      else buckets[1].push(t);
    } else if (reWord.test(sci)) {
      buckets[2].push(t);
    } else if (reWPrefix.test(com)) {
      buckets[3].push(t);
    } else if (reWPrefix.test(sci)) {
      buckets[4].push(t);
    } else if (com.includes(needle)) {
      buckets[5].push(t);
    } else if (sci.includes(needle)) {
      buckets[6].push(t);
    }
    if (t.familyCode && !seenFamilies.has(t.familyCode)) {
      const short = familyShortName(t.familyComName).toLowerCase();
      if (short.startsWith(needle)) {
        famStarts.push(t.familyCode);
        seenFamilies.add(t.familyCode);
      } else if (short.includes(needle)) {
        famContains.push(t.familyCode);
        seenFamilies.add(t.familyCode);
      }
    }
  }

  // Within each bucket prefer species actually present in the US index.
  const presenceOf = (t) =>
    state.speciesToCounties.get(t.speciesCode)?.size ?? 0;
  const species = [];
  for (const bucket of buckets) {
    bucket.sort((a, b) => presenceOf(b) - presenceOf(a));
    for (const t of bucket) {
      species.push({
        speciesCode: t.speciesCode,
        comName: t.comName,
        sciName: t.sciName,
      });
      if (species.length >= SUGGESTION_LIMIT) break;
    }
    if (species.length >= SUGGESTION_LIMIT) break;
  }

  // Family ranking: prefix hits first; within each, larger families first.
  const sortBySize = (codes) =>
    codes.sort(
      (a, b) =>
        (state.familyGroups.get(b)?.length ?? 0) -
        (state.familyGroups.get(a)?.length ?? 0)
    );
  const rankedFams = [...sortBySize(famStarts), ...sortBySize(famContains)].slice(
    0,
    FAMILY_LIMIT
  );
  const families = rankedFams
    .map((code) => {
      const members = (state.familyGroups.get(code) || [])
        .slice()
        .sort((a, b) => a.comName.toLowerCase().localeCompare(b.comName.toLowerCase()));
      if (!members.length) return null;
      return {
        familyCode: code,
        familyName: familyShortName(members[0].familyComName),
        memberCount: members.length,
        members: members.map((m) => ({
          speciesCode: m.speciesCode,
          comName: m.comName,
          sciName: m.sciName,
        })),
      };
    })
    .filter(Boolean);

  return { species, families };
}

// ---------- Local overlap ----------

function localOverlap(codes) {
  const seen = new Set();
  const uniqCodes = [];
  for (const c of codes) {
    if (!seen.has(c)) { seen.add(c); uniqCodes.push(c); }
  }
  let intersection = null;
  const speciesPayload = uniqCodes.map((code) => {
    const counties = state.speciesToCounties.get(code) || new Set();
    if (intersection === null) intersection = new Set(counties);
    else {
      for (const fips of [...intersection]) {
        if (!counties.has(fips)) intersection.delete(fips);
      }
    }
    const tx = state.taxaByCode.get(code);
    return {
      speciesCode: code,
      comName: tx?.comName || code,
      sciName: tx?.sciName || "",
      counties: [...counties].sort(),
      countyCount: counties.size,
    };
  });
  const overlap = intersection ? [...intersection].sort() : [];
  return {
    species: speciesPayload,
    overlap,
    overlapCount: overlap.length,
    indexBuiltAt: state.indexBuiltAt,
  };
}

// ---------- Local county detail ----------

function localCountyDetail(fips) {
  const spList = state.countyToSpecies[fips];
  if (!spList || spList.length === 0) return null;
  const species = spList.map((sc) => {
    const t = state.taxaByCode.get(sc);
    return {
      speciesCode: sc,
      comName: t?.comName || sc,
      sciName: t?.sciName || "",
    };
  });
  species.sort((a, b) =>
    a.comName.toLowerCase().localeCompare(b.comName.toLowerCase())
  );
  return { fips, speciesCount: species.length, species };
}

// ---------- Map ----------

const map = L.map("map", {
  center: [38.5, -97],
  zoom: 4,
  zoomControl: true,
  preferCanvas: true,
  worldCopyJump: false,
});

L.tileLayer(
  "https://{s}.basemaps.cartocdn.com/rastertiles/voyager_nolabels/{z}/{x}/{y}{r}.png",
  {
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
    subdomains: "abcd",
    maxZoom: 10,
    minZoom: 3,
  }
).addTo(map);

const labelsPane = map.createPane("labels");
labelsPane.style.zIndex = 650;
labelsPane.style.pointerEvents = "none";
L.tileLayer(
  "https://{s}.basemaps.cartocdn.com/rastertiles/voyager_only_labels/{z}/{x}/{y}{r}.png",
  { pane: "labels", subdomains: "abcd", maxZoom: 10 }
).addTo(map);

async function loadCounties() {
  const resp = await fetch(COUNTIES_URL);
  const geo = await resp.json();
  state.countiesGeo = geo;
  buildCountyIndex(geo);
  state.countiesLayer = L.geoJSON(geo, {
    style: baseStyle,
    onEachFeature: (feature, layer) => {
      layer.on("click", () => showCountyPopup(feature, layer));
    },
  }).addTo(map);
}

function buildCountyIndex(geo) {
  state.countyIndex = [];
  for (const f of geo.features) {
    if (!f.id || !f.properties || !f.properties.NAME) continue;
    const stateAbbr = stateFromFips(f.id) || "";
    const name = f.properties.NAME;
    const lsad = f.properties.LSAD || "";
    const display = `${name}${lsad ? " " + lsad : ""}, ${stateAbbr}`;
    state.countyIndex.push({
      fips: f.id,
      name,
      display,
      state: stateAbbr,
      search: (name + " " + stateAbbr).toLowerCase(),
    });
  }
}

function renderPopupBlock(names, kind) {
  if (names.length === 0) return "";
  const cls = kind === "in" ? "in" : "out";
  const labelText = kind === "in" ? "Recorded here" : "Not recorded";
  const lis = names.map((n) => `<li>${escapeHtml(n)}</li>`).join("");
  return (
    `<div class='popup-block'>` +
    `<div class='popup-label'>${labelText} <span class='popup-count'>${names.length}</span></div>` +
    `<ul class='popup-list ${cls}'>${lis}</ul>` +
    `</div>`
  );
}

function showCountyPopup(feature, layer) {
  const name = feature.properties && feature.properties.NAME;
  const lsad = feature.properties && feature.properties.LSAD;
  const stateAbbr = stateFromFips(feature.id);
  const displayName = `${name || feature.id}${lsad ? " " + lsad : ""}${stateAbbr ? ", " + stateAbbr : ""}`;
  const result = state.lastResult;
  let detail = `<strong>${escapeHtml(displayName)}</strong>`;
  if (result) {
    const present = result.species
      .filter((s) => s.counties.includes(feature.id))
      .map((s) => s.comName);
    const absent = result.species
      .filter((s) => !s.counties.includes(feature.id))
      .map((s) => s.comName);
    detail += "<div class='popup-section'>";
    detail += renderPopupBlock(present, "in");
    detail += renderPopupBlock(absent, "out");
    detail += "</div>";
  }
  detail += `<button class="popup-cta" onclick="__openCountyDetail(this)" data-fips="${feature.id}" data-name="${escapeHtml(displayName)}">View all species here</button>`;
  const popupMaxWidth = Math.min(320, Math.floor(window.innerWidth * 0.86));
  layer.bindPopup(detail, {
    maxWidth: popupMaxWidth,
    minWidth: 200,
    autoPan: true,
    autoPanPaddingTopLeft: [10, 20],
    autoPanPaddingBottomRight: [10, 20],
  }).openPopup();
}

// Inline onclick handler — survives Leaflet's popup DOM rebuild cycle.
window.__openCountyDetail = function (btn) {
  openCountyDetail(btn.dataset.fips, btn.dataset.name);
  map.closePopup();
};

const STATE_FROM_FIPS = {
  "01":"AL","02":"AK","04":"AZ","05":"AR","06":"CA","08":"CO","09":"CT","10":"DE",
  "11":"DC","12":"FL","13":"GA","15":"HI","16":"ID","17":"IL","18":"IN","19":"IA",
  "20":"KS","21":"KY","22":"LA","23":"ME","24":"MD","25":"MA","26":"MI","27":"MN",
  "28":"MS","29":"MO","30":"MT","31":"NE","32":"NV","33":"NH","34":"NJ","35":"NM",
  "36":"NY","37":"NC","38":"ND","39":"OH","40":"OK","41":"OR","42":"PA","44":"RI",
  "45":"SC","46":"SD","47":"TN","48":"TX","49":"UT","50":"VT","51":"VA","53":"WA",
  "54":"WV","55":"WI","56":"WY"
};
function stateFromFips(fips) {
  if (!fips || fips.length < 5) return null;
  return STATE_FROM_FIPS[fips.slice(0, 2)] || null;
}

function baseStyle() {
  return {
    fillColor: COUNTY_IDLE,
    weight: 0.4,
    color: COUNTY_STROKE,
    fillOpacity: 0.18,
  };
}

function applyResult(result) {
  if (!state.countiesLayer) return;
  const n = result.species.length;
  const counts = new Map();
  for (const sp of result.species) {
    for (const fips of sp.counties) {
      counts.set(fips, (counts.get(fips) || 0) + 1);
    }
  }

  let maxCount = 0;
  for (const c of counts.values()) if (c > maxCount) maxCount = c;
  const bestFips = [];
  for (const [fips, c] of counts) {
    if (c === maxCount) bestFips.push(fips);
  }
  const isPartial = maxCount > 0 && maxCount < n;
  const topColor = isPartial ? HIGHLIGHT_PARTIAL : HIGHLIGHT_FULL;

  state.bestMatch = { count: maxCount, fips: bestFips, isPartial };

  state.countiesLayer.setStyle((feature) => {
    const c = counts.get(feature.id) || 0;
    if (c === 0) {
      return { fillColor: COUNTY_IDLE, weight: 0.4, color: COUNTY_STROKE, fillOpacity: 0.14 };
    }
    if (c === maxCount && maxCount > 0) {
      return {
        fillColor: topColor,
        weight: 0.9,
        color: isPartial ? "#7d5300" : "#1f4d3a",
        fillOpacity: 0.72,
      };
    }
    const share = maxCount > 0 ? c / maxCount : 0;
    const opacity = 0.28 + 0.32 * share;
    return {
      fillColor: COUNTY_PARTIAL,
      weight: 0.5,
      color: "#5e3d1c",
      fillOpacity: opacity,
    };
  });
  els.legend.hidden = false;
  els.legendTopSwatch.style.background = topColor;
  els.legendTopLabel.textContent = isPartial
    ? `Best match (${maxCount} of ${n})`
    : "All species recorded";

  const focus = result.overlap.length > 0 ? result.overlap : bestFips;
  if (focus.length > 0) {
    const focusSet = new Set(focus);
    const features = state.countiesGeo.features.filter((f) =>
      focusSet.has(f.id)
    );
    if (features.length > 0) {
      const bounds = L.geoJSON({ type: "FeatureCollection", features }).getBounds();
      if (bounds.isValid()) map.fitBounds(bounds, { padding: [60, 60], maxZoom: 7 });
    }
  }
}

// ---------- Search / autocomplete ----------

let suggestionIndex = -1;
let activeSuggestions = [];
let searchAbort = null;
let searchTimer = null;

function debounceSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 150);
}

function runSearch() {
  const q = els.search.value.trim();
  if (!q) {
    els.suggestions.hidden = true;
    return;
  }
  if (!state.dataReady) return;
  renderSuggestions(localSearch(q));
}

function renderSuggestions(data) {
  activeSuggestions = [];
  suggestionIndex = -1;
  const fams = data.families || [];
  const spp = data.species || [];

  if (fams.length === 0 && spp.length === 0) {
    els.suggestions.hidden = true;
    els.suggestions.innerHTML = "";
    return;
  }

  let html = "";
  for (const f of fams) {
    const i = activeSuggestions.length;
    activeSuggestions.push({ type: "family", ...f });
    html += `
      <li data-i="${i}" class="suggest-family">
        <div class="row">
          <span class="com">All ${escapeHtml(f.familyName)}</span>
          <span class="badge">${f.memberCount} species</span>
        </div>
      </li>`;
  }
  for (const sp of spp) {
    const i = activeSuggestions.length;
    activeSuggestions.push({ type: "species", ...sp });
    html += `
      <li data-i="${i}">
        <span class="com">${escapeHtml(sp.comName)}</span>
        <span class="sci">${escapeHtml(sp.sciName)}</span>
      </li>`;
  }
  els.suggestions.innerHTML = html;
  els.suggestions.hidden = false;
  for (const li of els.suggestions.children) {
    li.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const i = parseInt(li.getAttribute("data-i"));
      pickSuggestion(activeSuggestions[i]);
    });
  }
}

function pickSuggestion(pick) {
  if (!pick) return;
  if (pick.type === "family") {
    addFamily(pick);
  } else {
    addSpecies(pick);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

// ---------- Chips / selection ----------

function addSpecies(s) {
  if (!s) return;
  if (state.species.some((x) => x.speciesCode === s.speciesCode)) return;
  const color = chipColor(state.species.length);
  state.species.push({
    speciesCode: s.speciesCode,
    comName: s.comName,
    sciName: s.sciName || "",
    color,
  });
  renderChips();
  els.search.value = "";
  els.suggestions.hidden = true;
  els.run.disabled = state.species.length === 0;
  setStatus("");
  refreshCountyModalButtons();
}

function addFamily(family) {
  const existing = new Set(state.species.map((s) => s.speciesCode));
  let added = 0;
  for (const m of family.members) {
    if (existing.has(m.speciesCode)) continue;
    state.species.push({
      speciesCode: m.speciesCode,
      comName: m.comName,
      sciName: m.sciName || "",
      color: chipColor(state.species.length),
    });
    added++;
  }
  renderChips();
  els.search.value = "";
  els.suggestions.hidden = true;
  els.run.disabled = state.species.length === 0;
  setStatus(added > 0 ? `Added ${added} ${family.familyName}.` : "", "");
  refreshCountyModalButtons();
}

function removeSpecies(code) {
  state.species = state.species.filter((s) => s.speciesCode !== code);
  state.species.forEach((s, i) => (s.color = chipColor(i)));
  renderChips();
  els.run.disabled = state.species.length === 0;
  refreshCountyModalButtons();
}

function renderChips() {
  const previousCount = els.chips.childElementCount;
  els.chips.innerHTML = state.species
    .map(
      (s) => `
      <span class="chip" style="--col:${s.color}">
        <span class="dot"></span>
        <span>${escapeHtml(s.comName)}</span>
        <button aria-label="remove" data-code="${s.speciesCode}">×</button>
      </span>`
    )
    .join("");
  for (const btn of els.chips.querySelectorAll("button")) {
    btn.addEventListener("click", () => removeSpecies(btn.getAttribute("data-code")));
  }
  if (els.clearAllBtn) els.clearAllBtn.hidden = state.species.length === 0;
  // When the chips row scrolls horizontally (mobile) and a new chip was just
  // added, slide it into view so the user sees what they just added.
  if (state.species.length > previousCount && els.chips.scrollWidth > els.chips.clientWidth) {
    requestAnimationFrame(() => {
      els.chips.scrollTo({ left: els.chips.scrollWidth, behavior: "smooth" });
    });
  }
}

function clearAll() {
  state.species = [];
  state.lastResult = null;
  state.bestMatch = null;
  renderChips();
  els.run.disabled = true;
  els.results.hidden = true;
  els.legend.hidden = true;
  if (state.countiesLayer) state.countiesLayer.setStyle(baseStyle);
  setStatus("");
  refreshCountyModalButtons();
}

// ---------- Run query ----------

function setStatus(msg, kind = "") {
  els.status.textContent = msg;
  els.status.className = kind;
}

function runOverlap() {
  if (state.species.length === 0) return;
  if (!state.dataReady) {
    setStatus("Data still loading…", "busy");
    return;
  }
  setStatus("");
  els.run.disabled = true;
  try {
    const codes = state.species.map((s) => s.speciesCode);
    const data = localOverlap(codes);
    state.lastResult = data;
    renderResults(data);
    applyResult(data);
  } catch (e) {
    setStatus(e.message || String(e), "error");
  } finally {
    els.run.disabled = state.species.length === 0;
  }
}

function renderResults(data) {
  els.results.hidden = false;
  if (els.builtAtLabel) {
    els.builtAtLabel.textContent = (data.indexBuiltAt || "—").slice(0, 10) || "—";
  }

  const n = data.species.length;
  const best = state.bestMatch || { count: 0, fips: [], isPartial: false };
  if (data.overlapCount > 0) {
    els.overlapCount.textContent = data.overlapCount.toLocaleString();
    els.overlapLabel.textContent = `counties where all ${n} species have been recorded`;
    els.overlapStat.classList.remove("partial");
  } else if (best.count > 0) {
    els.overlapCount.textContent = best.fips.length.toLocaleString();
    els.overlapLabel.textContent =
      `counties where ${best.count} of the ${n} species are recorded — ` +
      `no county has all ${n}`;
    els.overlapStat.classList.add("partial");
  } else {
    els.overlapCount.textContent = "0";
    els.overlapLabel.textContent = "no counties match any of the selected species";
    els.overlapStat.classList.remove("partial");
  }
  const colorByCode = Object.fromEntries(state.species.map((s) => [s.speciesCode, s.color]));
  els.speciesStats.innerHTML = data.species
    .map(
      (s) => `
      <li style="--col:${colorByCode[s.speciesCode] || "#4a7c3a"}">
        <span class="dot"></span>
        <span class="name">${escapeHtml(s.comName)}</span>
        <span class="count">${s.countyCount.toLocaleString()} cty</span>
      </li>`
    )
    .join("");
}

// ---------- County browse modal ----------

let countyDetailCache = null; // { fips, displayName, species: [...] }

function setModalOpen(open) {
  document.body.classList.toggle("modal-open", open);
}

function openCountyPicker() {
  els.countyDetailView.hidden = true;
  els.countyPickerView.hidden = false;
  els.modalBack.hidden = true;
  els.modalTitle.textContent = "Browse a county";
  els.countyModal.hidden = false;
  setModalOpen(true);
  // Only autofocus the search on non-touch / wide screens — focusing it on
  // mobile forces the keyboard up and hides the result list.
  if (window.matchMedia && !window.matchMedia("(max-width: 760px)").matches) {
    setTimeout(() => els.countySearch && els.countySearch.focus(), 0);
  }
}

function closeModal() {
  els.countyModal.hidden = true;
  els.countyDetailView.hidden = true;
  els.countyPickerView.hidden = false;
  els.modalBack.hidden = true;
  els.modalTitle.textContent = "Browse a county";
  countyDetailCache = null;
  setModalOpen(false);
}

function renderCountyResults(matches) {
  if (!matches.length) {
    els.countyResults.innerHTML = "";
    els.countyPickerHint.textContent = "No matches.";
    return;
  }
  els.countyPickerHint.textContent = "";
  els.countyResults.innerHTML = matches
    .map(
      (c) => `
      <li data-fips="${c.fips}" data-name="${escapeHtml(c.display)}">
        ${escapeHtml(c.name)} <span class="state">— ${escapeHtml(c.state)}</span>
      </li>`
    )
    .join("");
}

function onCountySearchInput() {
  const q = els.countySearch.value.trim().toLowerCase();
  if (!q) {
    els.countyResults.innerHTML = "";
    els.countyPickerHint.textContent = "Start typing to find a county.";
    return;
  }
  const matches = [];
  for (const c of state.countyIndex) {
    if (c.search.includes(q)) matches.push(c);
    if (matches.length >= 60) break;
  }
  renderCountyResults(matches);
}

els.countyResults && els.countyResults.addEventListener("click", (e) => {
  const li = e.target.closest("li[data-fips]");
  if (!li) return;
  openCountyDetail(li.dataset.fips, li.dataset.name);
});

function openCountyDetail(fips, displayName) {
  els.countyModal.hidden = false;
  setModalOpen(true);
  els.countyPickerView.hidden = true;
  els.countyDetailView.hidden = false;
  els.modalBack.hidden = false;
  els.modalTitle.textContent = displayName;
  els.countySpeciesList.innerHTML = "";
  els.speciesFilter.value = "";
  if (!state.dataReady) {
    els.countyDetailCount.textContent = "data still loading…";
    return;
  }
  const data = localCountyDetail(fips);
  if (!data) {
    els.countyDetailCount.textContent = "no species recorded";
    return;
  }
  countyDetailCache = { fips, displayName, species: data.species };
  els.countyDetailCount.textContent = `${data.speciesCount.toLocaleString()} species recorded`;
  renderCountySpecies(data.species);
}

function renderCountySpecies(species) {
  const selected = new Set(state.species.map((s) => s.speciesCode));
  els.countySpeciesList.innerHTML = species
    .map((s) => {
      const added = selected.has(s.speciesCode);
      return `
        <li>
          <div>
            <div class="name">${escapeHtml(s.comName)}</div>
            <div class="sci">${escapeHtml(s.sciName)}</div>
          </div>
          <button class="add-sp ${added ? "added" : ""}"
                  data-code="${s.speciesCode}"
                  data-name="${escapeHtml(s.comName)}"
                  data-sci="${escapeHtml(s.sciName)}">
            ${added ? "Added" : "Add"}
          </button>
        </li>`;
    })
    .join("");
}

function refreshCountyModalButtons() {
  if (!countyDetailCache) return;
  if (els.countyDetailView.hidden) return;
  const selected = new Set(state.species.map((s) => s.speciesCode));
  for (const btn of els.countySpeciesList.querySelectorAll("button.add-sp")) {
    const isAdded = selected.has(btn.dataset.code);
    btn.classList.toggle("added", isAdded);
    btn.textContent = isAdded ? "Added" : "Add";
  }
}

els.countySpeciesList && els.countySpeciesList.addEventListener("click", (e) => {
  const btn = e.target.closest("button.add-sp");
  if (!btn) return;
  if (btn.classList.contains("added")) return;
  addSpecies({
    speciesCode: btn.dataset.code,
    comName: btn.dataset.name,
    sciName: btn.dataset.sci,
  });
});

els.speciesFilter && els.speciesFilter.addEventListener("input", () => {
  if (!countyDetailCache) return;
  const q = els.speciesFilter.value.trim().toLowerCase();
  if (!q) {
    renderCountySpecies(countyDetailCache.species);
    return;
  }
  const filtered = countyDetailCache.species.filter(
    (s) =>
      s.comName.toLowerCase().includes(q) ||
      s.sciName.toLowerCase().includes(q)
  );
  renderCountySpecies(filtered);
});

// ---------- Wire up ----------

els.search.addEventListener("input", debounceSearch);
els.search.addEventListener("focus", debounceSearch);
els.search.addEventListener("blur", () => {
  setTimeout(() => (els.suggestions.hidden = true), 120);
});
els.search.addEventListener("keydown", (e) => {
  if (els.suggestions.hidden) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    suggestionIndex = Math.min(suggestionIndex + 1, activeSuggestions.length - 1);
    highlightSuggestion();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    suggestionIndex = Math.max(suggestionIndex - 1, 0);
    highlightSuggestion();
  } else if (e.key === "Enter") {
    e.preventDefault();
    const pick = activeSuggestions[suggestionIndex >= 0 ? suggestionIndex : 0];
    pickSuggestion(pick);
  } else if (e.key === "Escape") {
    els.suggestions.hidden = true;
  }
});

function highlightSuggestion() {
  for (const li of els.suggestions.children) {
    const i = parseInt(li.getAttribute("data-i"));
    li.setAttribute("aria-selected", i === suggestionIndex ? "true" : "false");
  }
}

els.run.addEventListener("click", runOverlap);
els.resultsClose.addEventListener("click", () => {
  els.results.hidden = true;
});

els.clearAllBtn && els.clearAllBtn.addEventListener("click", clearAll);

// County modal triggers
els.browseCountyBtn && els.browseCountyBtn.addEventListener("click", openCountyPicker);
els.modalClose && els.modalClose.addEventListener("click", closeModal);
els.modalBack && els.modalBack.addEventListener("click", openCountyPicker);
els.countyModal && els.countyModal.addEventListener("click", (e) => {
  if (e.target === els.countyModal) closeModal();
});
els.countySearch && els.countySearch.addEventListener("input", onCountySearchInput);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !els.countyModal.hidden) {
    closeModal();
  }
});

// ---------- Init ----------
(async function init() {
  setStatus("Loading data…", "busy");
  els.search.disabled = true;
  try {
    await Promise.all([loadCounties(), loadStaticData()]);
    els.search.disabled = false;
    els.run.disabled = state.species.length === 0;
    setStatus("");
  } catch (e) {
    setStatus(e.message || "Couldn't load data.", "error");
    console.error(e);
  }
})();
