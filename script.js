const CONFIG = {
  tractGeoJsonUrl:
    "https://services.arcgis.com/fLeGjb7u4uXqeF9q/arcgis/rest/services/Census_Tracts_2020/FeatureServer/0/query?where=1%3D1&outFields=GEOID,TRACTCE,NAME&returnGeometry=true&outSR=4326&f=geojson",
  districtGeoJsonUrl:
    "https://services.arcgis.com/fLeGjb7u4uXqeF9q/arcgis/rest/services/Planning_Districts/FeatureServer/0/query?where=1%3D1&outFields=dist_name,abbrev&returnGeometry=true&outSR=4326&f=geojson",
  acsProfileVars: ["NAME", "DP03_0009PE", "DP03_0099PE", "DP03_0119PE", "DP05_0001E"],
  acsEducationVars: ["NAME", "B15003_001E", "B15003_022E", "B15003_023E", "B15003_024E", "B15003_025E"],
  acsHousingVars: ["NAME", "B25070_001E", "B25070_010E", "B25070_011E"],
  acsIncomeVars: ["NAME", "B19013_001E"],
  yearsToTry: [2024, 2023, 2022],
  stateFips: "42",
  countyFips: "101",
};

const state = {
  geoMode: "tract",
  analysisMode: "snapshot",
  selectedId: null,
  activeYear: null,
  yearsLoaded: [],
  trendWindow: null,
  domainWeights: { employment: 20, education: 20, housing: 20, health: 20, poverty: 20 },
  filters: { excludeZeroPopulation: true, minPopulation: 200, minRenters: 100 },
  sort: { key: "overall", direction: "desc" },
  fillOpacity: 0.78,
  activeMetric: "overall",
  rows: [],
  baseRows: [],
  dataByGeoYear: { tract: new Map(), district: new Map() },
  geojsonByGeo: { tract: null, district: null },
  tractToDistrict: new Map(),
  districtMeta: new Map(),
  lastUpdatedISO: null,
  map: null,
  layers: { tract: null, district: null },
};

const domainMeta = {
  overall: { label: "Overall Welfare", colorRamp: ["#7f1d1d", "#b45309", "#d1a440", "#7ba36e", "#1f6f57"] },
  employment: { label: "Employment", colorRamp: ["#7f1d1d", "#b45309", "#d1a440", "#7ba36e", "#1f6f57"] },
  education: { label: "Education", colorRamp: ["#7f1d1d", "#b45309", "#d1a440", "#7ba36e", "#1f6f57"] },
  housing: { label: "Housing", colorRamp: ["#7f1d1d", "#b45309", "#d1a440", "#7ba36e", "#1f6f57"] },
  health: { label: "Health", colorRamp: ["#7f1d1d", "#b45309", "#d1a440", "#7ba36e", "#1f6f57"] },
  poverty: { label: "Poverty", colorRamp: ["#7f1d1d", "#b45309", "#d1a440", "#7ba36e", "#1f6f57"] },
};

const trendSeriesMeta = [
  { key: "overall", label: "Overall", color: "#17577a" },
  { key: "employmentScore", label: "Employment", color: "#9d174d" },
  { key: "educationScore", label: "Education", color: "#b45309" },
  { key: "housingScore", label: "Housing", color: "#166534" },
  { key: "healthScore", label: "Health", color: "#0e7490" },
  { key: "povertyScore", label: "Poverty", color: "#a53c32" },
];

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Request failed (${response.status}) for ${url}`);
  }
  return response.json();
}

function numberOrNull(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (n <= -222222222) return null;
  return n;
}

function normalizeName(name) {
  return name.replace("; Philadelphia County; Pennsylvania", "");
}

async function fetchAcsYear(year) {
  const common = `for=tract:*&in=state:${CONFIG.stateFips}%20county:${CONFIG.countyFips}`;
  const profileUrl = `https://api.census.gov/data/${year}/acs/acs5/profile?get=${CONFIG.acsProfileVars.join(",")}&${common}`;
  const educationUrl = `https://api.census.gov/data/${year}/acs/acs5?get=${CONFIG.acsEducationVars.join(",")}&${common}`;
  const housingUrl = `https://api.census.gov/data/${year}/acs/acs5?get=${CONFIG.acsHousingVars.join(",")}&${common}`;
  const incomeUrl = `https://api.census.gov/data/${year}/acs/acs5?get=${CONFIG.acsIncomeVars.join(",")}&${common}`;

  const [profile, education, housing, income] = await Promise.all([
    fetchJson(profileUrl),
    fetchJson(educationUrl),
    fetchJson(housingUrl),
    fetchJson(incomeUrl),
  ]);
  return { year, profile, education, housing, income };
}

async function fetchAvailableAcsYears() {
  const out = [];
  for (const year of CONFIG.yearsToTry) {
    try {
      out.push(await fetchAcsYear(year));
    } catch (_error) {
      // Skip unavailable year and continue.
    }
  }
  if (out.length === 0) {
    throw new Error("No ACS years could be loaded.");
  }
  return out.sort((a, b) => b.year - a.year);
}

function parseTractRows(profileData, educationData, housingData, incomeData) {
  const profileHeader = profileData[0];
  const educationHeader = educationData[0];
  const housingHeader = housingData[0];
  const incomeHeader = incomeData[0];

  const incomeMap = new Map();
  for (const row of incomeData.slice(1)) {
    const obj = Object.fromEntries(incomeHeader.map((key, i) => [key, row[i]]));
    const id = `${obj.state}${obj.county}${obj.tract}`;
    incomeMap.set(id, numberOrNull(obj.B19013_001E));
  }

  const educationMap = new Map();
  for (const row of educationData.slice(1)) {
    const obj = Object.fromEntries(educationHeader.map((key, i) => [key, row[i]]));
    const id = `${obj.state}${obj.county}${obj.tract}`;

    const age25Plus = numberOrNull(obj.B15003_001E);
    const bachelor = numberOrNull(obj.B15003_022E);
    const master = numberOrNull(obj.B15003_023E);
    const professional = numberOrNull(obj.B15003_024E);
    const doctorate = numberOrNull(obj.B15003_025E);
    const bachelorsPlusCount =
      bachelor === null || master === null || professional === null || doctorate === null
        ? null
        : bachelor + master + professional + doctorate;

    const bachelorsPlusPct =
      age25Plus && Number.isFinite(bachelorsPlusCount) ? (bachelorsPlusCount / age25Plus) * 100 : null;

    educationMap.set(id, {
      age25Plus,
      educationRaw: bachelorsPlusPct === null ? null : 100 - bachelorsPlusPct,
    });
  }

  const profileMap = new Map();
  for (const row of profileData.slice(1)) {
    const obj = Object.fromEntries(profileHeader.map((key, i) => [key, row[i]]));
    const id = `${obj.state}${obj.county}${obj.tract}`;
    const edu = educationMap.get(id) || { age25Plus: null, educationRaw: null };

    profileMap.set(id, {
      id,
      geoid: id,
      name: normalizeName(obj.NAME),
      population: numberOrNull(obj.DP05_0001E),
      age25Plus: edu.age25Plus,
      employmentRaw: numberOrNull(obj.DP03_0009PE),
      educationRaw: edu.educationRaw,
      healthRaw: numberOrNull(obj.DP03_0099PE),
      povertyRaw: numberOrNull(obj.DP03_0119PE),
      medianIncome: incomeMap.get(id) ?? null,
    });
  }

  const rows = [];
  for (const row of housingData.slice(1)) {
    const obj = Object.fromEntries(housingHeader.map((key, i) => [key, row[i]]));
    const id = `${obj.state}${obj.county}${obj.tract}`;
    const base = profileMap.get(id);
    if (!base) continue;

    const totalRenters = numberOrNull(obj.B25070_001E);
    const rent50to60 = numberOrNull(obj.B25070_010E);
    const rent60plus = numberOrNull(obj.B25070_011E);
    const severeRenters =
      rent50to60 === null || rent60plus === null ? null : rent50to60 + rent60plus;

    const housingRaw =
      totalRenters && Number.isFinite(severeRenters) ? (severeRenters / totalRenters) * 100 : null;

    rows.push({ ...base, totalRenters, housingRaw });
  }

  return rows;
}

function geometryToPolygons(geometry) {
  if (!geometry) return [];
  if (geometry.type === "Polygon") return [geometry.coordinates];
  if (geometry.type === "MultiPolygon") return geometry.coordinates;
  return [];
}

function pointInRing(point, ring) {
  const [x, y] = point;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInGeometry(point, geometry) {
  const polygons = geometryToPolygons(geometry);
  for (const polygon of polygons) {
    const outer = polygon[0];
    if (!outer || !pointInRing(point, outer)) continue;
    let inHole = false;
    for (const hole of polygon.slice(1)) {
      if (pointInRing(point, hole)) {
        inHole = true;
        break;
      }
    }
    if (!inHole) return true;
  }
  return false;
}

function featureCenter(feature) {
  const geometry = feature.geometry;
  const polygons = geometryToPolygons(geometry);
  if (polygons.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const polygon of polygons) {
    for (const ring of polygon) {
      for (const [x, y] of ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return [(minX + maxX) / 2, (minY + maxY) / 2];
}

function buildTractDistrictIndex(tractGeojson, districtGeojson) {
  const out = new Map();
  const districts = districtGeojson.features.map((f) => ({
    id: f.properties.abbrev,
    geometry: f.geometry,
  }));

  for (const tract of tractGeojson.features) {
    const tractId = tract.properties.GEOID;
    const center = featureCenter(tract);
    if (!center) continue;

    let assigned = null;
    for (const d of districts) {
      if (pointInGeometry(center, d.geometry)) {
        assigned = d.id;
        break;
      }
    }
    if (assigned) out.set(tractId, assigned);
  }

  return out;
}

function weightedAverage(parts) {
  const valid = parts.filter((p) => p.value !== null && p.weight !== null && p.weight > 0);
  if (valid.length === 0) return null;
  const denom = valid.reduce((sum, p) => sum + p.weight, 0);
  if (denom === 0) return null;
  return valid.reduce((sum, p) => sum + p.value * p.weight, 0) / denom;
}

function rollupToDistricts(tractRows) {
  const groups = new Map();
  for (const row of tractRows) {
    const districtId = state.tractToDistrict.get(row.id);
    if (!districtId) continue;
    if (!groups.has(districtId)) groups.set(districtId, []);
    groups.get(districtId).push(row);
  }

  const out = [];
  for (const [id, rows] of groups) {
    const meta = state.districtMeta.get(id) || { name: id, abbrev: id };

    const population = rows.reduce((sum, r) => sum + (r.population || 0), 0);
    const age25Plus = rows.reduce((sum, r) => sum + (r.age25Plus || 0), 0);
    const totalRenters = rows.reduce((sum, r) => sum + (r.totalRenters || 0), 0);

    const employmentRaw = weightedAverage(rows.map((r) => ({ value: r.employmentRaw, weight: r.population })));
    const educationRaw = weightedAverage(rows.map((r) => ({ value: r.educationRaw, weight: r.age25Plus })));
    const housingRaw = weightedAverage(rows.map((r) => ({ value: r.housingRaw, weight: r.totalRenters })));
    const healthRaw = weightedAverage(rows.map((r) => ({ value: r.healthRaw, weight: r.population })));
    const povertyRaw = weightedAverage(rows.map((r) => ({ value: r.povertyRaw, weight: r.population })));
    const medianIncome = weightedAverage(rows.map((r) => ({ value: r.medianIncome, weight: r.population })));

    out.push({
      id,
      geoid: id,
      name: meta.name,
      abbrev: meta.abbrev,
      population,
      age25Plus,
      totalRenters,
      employmentRaw,
      educationRaw,
      housingRaw,
      healthRaw,
      povertyRaw,
      medianIncome,
    });
  }

  return out;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function scoreFromBadPercent(v) {
  if (v === null || !Number.isFinite(v)) return null;
  return clamp(100 - v, 0, 100);
}

function withScores(rows) {
  const { employment, education, housing, health, poverty } = state.domainWeights;

  return rows
    .map((row) => {
      const employmentScore = scoreFromBadPercent(row.employmentRaw);
      const educationScore = scoreFromBadPercent(row.educationRaw);
      const housingScore = scoreFromBadPercent(row.housingRaw);
      const healthScore = scoreFromBadPercent(row.healthRaw);
      const povertyScore = scoreFromBadPercent(row.povertyRaw);

      const parts = [
        { s: employmentScore, w: employment },
        { s: educationScore, w: education },
        { s: housingScore, w: housing },
        { s: healthScore, w: health },
        { s: povertyScore, w: poverty },
      ].filter((p) => p.s !== null);

      const denom = parts.reduce((sum, p) => sum + p.w, 0);
      const overall = denom === 0 ? null : parts.reduce((sum, p) => sum + p.s * p.w, 0) / denom;

      return { ...row, employmentScore, educationScore, housingScore, healthScore, povertyScore, overall };
    })
    .filter((row) => row.overall !== null)
    .sort((a, b) => b.overall - a.overall)
    .map((row, i) => ({ ...row, rank: i + 1 }));
}

function buildTrendRows(latestRows, earliestRows) {
  const latestById = new Map(latestRows.map((r) => [r.id, r]));
  const earliestById = new Map(earliestRows.map((r) => [r.id, r]));

  const out = [];
  for (const [id, latest] of latestById) {
    const early = earliestById.get(id);
    if (!early) continue;

    const employmentScore =
      latest.employmentScore === null || early.employmentScore === null
        ? null
        : latest.employmentScore - early.employmentScore;
    const educationScore =
      latest.educationScore === null || early.educationScore === null
        ? null
        : latest.educationScore - early.educationScore;
    const housingScore =
      latest.housingScore === null || early.housingScore === null
        ? null
        : latest.housingScore - early.housingScore;
    const healthScore =
      latest.healthScore === null || early.healthScore === null
        ? null
        : latest.healthScore - early.healthScore;
    const povertyScore =
      latest.povertyScore === null || early.povertyScore === null
        ? null
        : latest.povertyScore - early.povertyScore;
    const overall =
      latest.overall === null || early.overall === null ? null : latest.overall - early.overall;

    if (overall === null) continue;

    out.push({
      ...latest,
      employmentScore,
      educationScore,
      housingScore,
      healthScore,
      povertyScore,
      overall,
      latestOverall: latest.overall,
      earliestOverall: early.overall,
    });
  }

  return out
    .sort((a, b) => b.overall - a.overall)
    .map((row, i) => ({ ...row, rank: i + 1 }));
}

function applyFilters(rows) {
  return rows.filter((row) => {
    if (state.filters.excludeZeroPopulation && row.population === 0) return false;
    if (row.population !== null && row.population < state.filters.minPopulation) return false;
    if (row.totalRenters !== null && row.totalRenters < state.filters.minRenters) return false;
    return true;
  });
}

function getRowsForContext() {
  const yearMap = state.dataByGeoYear[state.geoMode];
  if (state.analysisMode === "snapshot") {
    return withScores(yearMap.get(state.activeYear) || []);
  }

  const [latestYear, earliestYear] = state.trendWindow;
  const latest = withScores(yearMap.get(latestYear) || []);
  const earliest = withScores(yearMap.get(earliestYear) || []);
  return buildTrendRows(latest, earliest);
}

function getMetricValue(row, metric) {
  if (metric === "overall") return row.overall;
  if (metric === "employment") return row.employmentScore;
  if (metric === "education") return row.educationScore;
  if (metric === "housing") return row.housingScore;
  if (metric === "health") return row.healthScore;
  if (metric === "poverty") return row.povertyScore;
  return null;
}

function quantileBreaks(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (sorted.length === 0) return [20, 40, 60, 80];
  const at = (q) => sorted[Math.floor((sorted.length - 1) * q)];
  return [at(0.2), at(0.4), at(0.6), at(0.8)];
}

function colorForValue(value, breaks, ramp) {
  if (value === null || !Number.isFinite(value)) return "#d9d9d9";
  if (value <= breaks[0]) return ramp[0];
  if (value <= breaks[1]) return ramp[1];
  if (value <= breaks[2]) return ramp[2];
  if (value <= breaks[3]) return ramp[3];
  return ramp[4];
}

function renderLegend(breaks, ramp) {
  const labels = [
    `<= ${breaks[0].toFixed(1)}`,
    `<= ${breaks[1].toFixed(1)}`,
    `<= ${breaks[2].toFixed(1)}`,
    `<= ${breaks[3].toFixed(1)}`,
    `> ${breaks[3].toFixed(1)}`,
  ];

  const legend = document.getElementById("legend");
  legend.innerHTML = labels
    .map(
      (label, i) =>
        `<div class="legend-row"><span class="swatch" style="background:${ramp[i]}"></span><span>${label}</span></div>`
    )
    .join("");
}

function renderWatchlist(rows) {
  const watchlist = document.getElementById("watchlist");
  if (rows.length === 0) {
    watchlist.textContent = "No geographies available after current filters.";
    return;
  }

  if (state.analysisMode === "snapshot") {
    const cutoffIndex = Math.max(0, Math.floor(rows.length * 0.8) - 1);
    const cutoffScore = rows[cutoffIndex].overall;
    const flagged = rows.filter((row) => row.overall <= cutoffScore);
    watchlist.innerHTML = `<strong>Priority Watchlist:</strong> ${flagged.length} areas in the lowest quintile (score <= ${cutoffScore.toFixed(
      1
    )}).`;
    return;
  }

  const cutoffIndex = Math.max(0, Math.floor(rows.length * 0.2) - 1);
  const cutoffDelta = rows.slice().sort((a, b) => a.overall - b.overall)[cutoffIndex].overall;
  const declining = rows.filter((row) => row.overall <= cutoffDelta);
  watchlist.innerHTML = `<strong>Trend Watchlist:</strong> ${declining.length} areas with the largest welfare-score declines (delta <= ${cutoffDelta.toFixed(
    1
  )}).`;
}

function renderFilterSummary() {
  const excluded = state.baseRows.length - state.rows.length;
  const unit = state.geoMode === "tract" ? "tracts" : "areas";
  document.getElementById(
    "filterSummary"
  ).textContent = `Included ${state.rows.length} ${state.geoMode === "tract" ? "tracts" : "districts"}; excluded ${excluded} by threshold filters.`;
  document.getElementById("mapExclusionNote").textContent = `${excluded} ${unit} are currently excluded by threshold filters.`;
}

function compareRows(a, b, key, direction) {
  const av = a[key];
  const bv = b[key];
  if (av === bv) return a.rank - b.rank;
  if (av === null || av === undefined) return 1;
  if (bv === null || bv === undefined) return -1;

  let cmp = 0;
  if (typeof av === "string" || typeof bv === "string") {
    cmp = String(av).localeCompare(String(bv), undefined, { numeric: true });
  } else {
    cmp = av - bv;
  }
  return direction === "asc" ? cmp : -cmp;
}

function getDisplayRows(rows) {
  const searchValue = document.getElementById("search").value.trim().toLowerCase();
  return rows
    .filter((row) => {
      const label = `${row.name} ${row.geoid}`.toLowerCase();
      return !searchValue || label.includes(searchValue);
    })
    .slice()
    .sort((a, b) => compareRows(a, b, state.sort.key, state.sort.direction));
}

function renderSortState() {
  document.querySelectorAll(".sort-btn").forEach((btn) => {
    const isActive = btn.dataset.sortKey === state.sort.key;
    btn.classList.toggle("active", isActive);
    const base = btn.textContent.replace(" ↑", "").replace(" ↓", "");
    btn.textContent = isActive ? `${base} ${state.sort.direction === "asc" ? "↑" : "↓"}` : base;
  });
}

function fmtSnapshot(value) {
  return value === null || !Number.isFinite(value) ? "n/a" : value.toFixed(1);
}

function fmtTrend(value) {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const s = value >= 0 ? "+" : "";
  return `${s}${value.toFixed(1)}`;
}

function fmtMetric(value) {
  return state.analysisMode === "trend" ? fmtTrend(value) : fmtSnapshot(value);
}

function renderTable(rows) {
  const filtered = getDisplayRows(rows);
  const tbody = document.getElementById("rankingBody");

  tbody.innerHTML = filtered
    .map((row) => {
      const selectedClass = row.id === state.selectedId ? "selected" : "";
      return `<tr class="${selectedClass}" data-id="${row.id}">
        <td>${row.rank}</td>
        <td>${row.name}</td>
        <td>${row.geoid}</td>
        <td>${fmtMetric(row.overall)}</td>
        <td>${fmtMetric(row.employmentScore)}</td>
        <td>${fmtMetric(row.educationScore)}</td>
        <td>${fmtMetric(row.housingScore)}</td>
        <td>${fmtMetric(row.healthScore)}</td>
        <td>${fmtMetric(row.povertyScore)}</td>
      </tr>`;
    })
    .join("");

  tbody.querySelectorAll("tr").forEach((tr) => {
    tr.addEventListener("click", () => selectGeo(tr.dataset.id));
  });
}

function metricCard(title, rawValue, scoreValue, rawSuffix = "%", showScore = true) {
  const rawText = rawValue === null || !Number.isFinite(rawValue) ? "n/a" : `${rawValue.toFixed(1)}${rawSuffix}`;
  const scoreText = scoreValue === null || !Number.isFinite(scoreValue) ? "n/a" : fmtMetric(scoreValue);
  const meterValue =
    showScore && state.analysisMode === "snapshot" && scoreValue !== null && Number.isFinite(scoreValue)
      ? Math.max(0, Math.min(100, scoreValue))
      : null;
  return `<article class="metric">
    <h4>${title}</h4>
    ${
      showScore
        ? `<div class="metric-score-row">
            <span class="metric-score">${scoreText}</span>
            <span class="metric-score-label">${state.analysisMode === "trend" ? "Change in score" : "Score"}</span>
          </div>`
        : ""
    }
    ${meterValue === null ? "" : `<div class="metric-meter"><span style="width:${meterValue.toFixed(1)}%"></span></div>`}
    <p>Raw: ${rawText}</p>
  </article>`;
}

function renderDetail() {
  const title = document.getElementById("detailTitle");
  const metrics = document.getElementById("detailMetrics");
  const demographics = document.getElementById("detailDemographics");
  const trend = document.getElementById("detailTrend");

  if (!state.selectedId) {
    title.textContent = "Select an area on the map or table.";
    metrics.innerHTML = "";
    demographics.innerHTML = "";
    trend.innerHTML = "";
    return;
  }

  const row = state.rows.find((r) => r.id === state.selectedId);
  if (!row) {
    title.textContent = "Selected area is not in the current data view.";
    metrics.innerHTML = "";
    demographics.innerHTML = "";
    trend.innerHTML = "";
    return;
  }

  title.textContent = `${row.name} (${state.geoMode === "tract" ? `GEOID ${row.geoid}` : `District ${row.geoid}`})`;

  const overallCard =
    state.analysisMode === "trend"
      ? metricCard("Overall Welfare Score", row.latestOverall, row.overall, "", true)
      : metricCard("Overall Welfare Score", null, row.overall, "", true);

  metrics.innerHTML = [
    overallCard,
    metricCard("Employment (Unemployment Rate)", row.employmentRaw, row.employmentScore),
    metricCard("Education (Age 25+ Without Bachelor's+)", row.educationRaw, row.educationScore),
    metricCard("Housing (Severe Rent Burden)", row.housingRaw, row.housingScore),
    metricCard("Health (Uninsured Rate)", row.healthRaw, row.healthScore),
    metricCard("Poverty (Below Poverty Level)", row.povertyRaw, row.povertyScore),
  ].join("");

  demographics.innerHTML = [
    metricCard("Population", row.population, null, "", false),
    metricCard("Age 25+ Population", row.age25Plus, null, "", false),
    metricCard("Renter Households", row.totalRenters, null, "", false),
    metricCard("Median Household Income (USD)", row.medianIncome, null, "", false),
  ].join("");

  renderDetailTrend(row.id, trend);
}

function getTrendSeriesForId(id) {
  const yearMap = state.dataByGeoYear[state.geoMode];
  const yearsAsc = state.yearsLoaded.slice().sort((a, b) => a - b);

  const rowsByYear = yearsAsc
    .map((year) => {
      const scored = withScores(yearMap.get(year) || []);
      return { year, row: scored.find((r) => r.id === id) || null };
    })
    .filter((entry) => entry.row);

  return rowsByYear;
}

function renderDetailTrend(id, container) {
  const rowsByYear = getTrendSeriesForId(id);
  if (rowsByYear.length < 2) {
    container.innerHTML = `<p class="subtle">Trend unavailable for this area.</p>`;
    return;
  }

  const width = 340;
  const height = 130;
  const pad = { t: 10, r: 10, b: 22, l: 26 };
  const xSpan = width - pad.l - pad.r;
  const ySpan = height - pad.t - pad.b;

  const vals = [];
  for (const entry of rowsByYear) {
    for (const meta of trendSeriesMeta) {
      const v = entry.row[meta.key];
      if (v !== null && Number.isFinite(v)) vals.push(v);
    }
  }
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const yMin = Math.floor(Math.max(0, minV - 4));
  const yMax = Math.ceil(Math.min(100, maxV + 4));
  const yRange = Math.max(1, yMax - yMin);

  const x = (i) => pad.l + (rowsByYear.length === 1 ? 0 : (i / (rowsByYear.length - 1)) * xSpan);
  const y = (v) => pad.t + ((yMax - v) / yRange) * ySpan;

  const xTicks = rowsByYear
    .map(
      (entry, i) =>
        `<text x="${x(i)}" y="${height - 6}" text-anchor="middle" font-size="9" fill="#516069">${entry.year}</text>`
    )
    .join("");

  const yTicks = [yMin, (yMin + yMax) / 2, yMax]
    .map((v) => {
      const yy = y(v);
      return `<g><line x1="${pad.l}" y1="${yy}" x2="${width - pad.r}" y2="${yy}" stroke="#e8ebe4" stroke-width="1"/><text x="2" y="${yy + 3}" font-size="9" fill="#516069">${v.toFixed(
        0
      )}</text></g>`;
    })
    .join("");

  const lines = trendSeriesMeta
    .map((meta) => {
      const points = rowsByYear
        .map((entry, i) => ({ i, v: entry.row[meta.key] }))
        .filter((p) => p.v !== null && Number.isFinite(p.v));
      if (points.length < 2) return "";
      const d = points
        .map((p, idx) => `${idx === 0 ? "M" : "L"} ${x(p.i).toFixed(1)} ${y(p.v).toFixed(1)}`)
        .join(" ");
      return `<path d="${d}" fill="none" stroke="${meta.color}" stroke-width="2"/>`;
    })
    .join("");

  const dots = trendSeriesMeta
    .map((meta) =>
      rowsByYear
        .map((entry, i) => ({ i, v: entry.row[meta.key] }))
        .filter((p) => p.v !== null && Number.isFinite(p.v))
        .map(
          (p) =>
            `<circle cx="${x(p.i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="1.7" fill="${meta.color}" />`
        )
        .join("")
    )
    .join("");

  const legend = trendSeriesMeta
    .map((meta) => `<span style="--c:${meta.color}">${meta.label}</span>`)
    .join("");

  container.innerHTML = `<svg class="trend-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Trend chart">
    ${yTicks}
    ${lines}
    ${dots}
    ${xTicks}
  </svg>
  <div class="trend-legend">${legend}</div>`;
}

function updateMapStyle() {
  const layer = state.layers[state.geoMode];
  if (!layer) return;

  const ramp = domainMeta[state.activeMetric].colorRamp;
  const rowById = new Map(state.rows.map((row) => [row.id, row]));
  const values = state.rows
    .map((row) => getMetricValue(row, state.activeMetric))
    .filter((v) => v !== null && Number.isFinite(v));
  const breaks = quantileBreaks(values);

  renderLegend(breaks, ramp);

  layer.setStyle((feature) => {
    const id = state.geoMode === "tract" ? feature.properties.GEOID : feature.properties.abbrev;
    const row = rowById.get(id);
    const value = row ? getMetricValue(row, state.activeMetric) : null;
    return {
      fillColor: colorForValue(value, breaks, ramp),
      weight: id === state.selectedId ? 2 : 0.7,
      color: id === state.selectedId ? "#111" : "#3f3f3f",
      fillOpacity: state.fillOpacity,
    };
  });

  renderWatchlist(state.rows);
}

function selectGeo(id) {
  state.selectedId = id;
  renderDetail();
  renderTable(state.rows);
  updateMapStyle();
}

function setActiveLayer() {
  if (!state.map) return;
  Object.entries(state.layers).forEach(([key, layer]) => {
    if (!layer) return;
    if (key === state.geoMode) {
      if (!state.map.hasLayer(layer)) layer.addTo(state.map);
    } else if (state.map.hasLayer(layer)) {
      state.map.removeLayer(layer);
    }
  });
}

function setHeaderInfo() {
  document.getElementById("sourceStamp").textContent = `Loaded ${new Date(
    state.lastUpdatedISO
  ).toLocaleString()} from ACS years ${state.yearsLoaded.join(", ")} and OpenDataPhilly boundaries.`;

  document.getElementById("rankingTitle").textContent =
    state.geoMode === "tract" ? "Ranked Tracts" : "Ranked Planning Districts";
  document.getElementById("mapTitle").textContent =
    state.geoMode === "tract" ? "Tract Map" : "Planning District Map";
}

function recomputeState() {
  const rowsForContext = getRowsForContext();
  state.baseRows = rowsForContext;
  state.rows = applyFilters(rowsForContext);

  if (state.selectedId && !state.rows.some((row) => row.id === state.selectedId)) {
    state.selectedId = null;
  }

  setHeaderInfo();
  renderFilterSummary();
  renderSortState();
  renderTable(state.rows);
  renderDetail();
  setActiveLayer();
  updateMapStyle();
}

function initSliders() {
  const sliders = document.getElementById("sliders");
  const defs = [
    { key: "employment", label: "Employment" },
    { key: "education", label: "Education" },
    { key: "housing", label: "Housing" },
    { key: "health", label: "Health" },
    { key: "poverty", label: "Poverty" },
  ];

  sliders.innerHTML = defs
    .map(
      (d) => `<div class="slider-group">
        <div class="slider-head"><strong>${d.label}</strong><span id="w-${d.key}">${state.domainWeights[d.key]}%</span></div>
        <input type="range" min="0" max="100" value="${state.domainWeights[d.key]}" data-weight="${d.key}">
      </div>`
    )
    .join("");

  sliders.querySelectorAll("input[type='range']").forEach((input) => {
    input.addEventListener("input", () => {
      const key = input.dataset.weight;
      state.domainWeights[key] = Number(input.value);
      document.getElementById(`w-${key}`).textContent = `${input.value}%`;
      recomputeState();
    });
  });
}

function initControls() {
  const opacitySlider = document.getElementById("fillOpacity");
  const opacityValue = document.getElementById("opacityValue");
  opacitySlider.addEventListener("input", () => {
    const transparency = Number(opacitySlider.value);
    opacityValue.textContent = String(transparency);
    state.fillOpacity = (100 - transparency) / 100;
    updateMapStyle();
  });

  document.getElementById("excludeZeroPopulation").addEventListener("change", (event) => {
    state.filters.excludeZeroPopulation = event.target.checked;
    recomputeState();
  });

  document.getElementById("minPopulation").addEventListener("input", (event) => {
    state.filters.minPopulation = Math.max(0, Number(event.target.value) || 0);
    recomputeState();
  });

  document.getElementById("minRenters").addEventListener("input", (event) => {
    state.filters.minRenters = Math.max(0, Number(event.target.value) || 0);
    recomputeState();
  });

  document.getElementById("geographyMode").addEventListener("change", (event) => {
    state.geoMode = event.target.value;
    state.selectedId = null;
    recomputeState();
  });

  document.getElementById("analysisMode").addEventListener("change", (event) => {
    state.analysisMode = event.target.value;
    document.getElementById("yearSelect").disabled = state.analysisMode === "trend";
    state.selectedId = null;
    recomputeState();
  });

  document.getElementById("yearSelect").addEventListener("change", (event) => {
    state.activeYear = Number(event.target.value);
    state.selectedId = null;
    recomputeState();
  });

  document.getElementById("viewMetric").addEventListener("change", (event) => {
    state.activeMetric = event.target.value;
    updateMapStyle();
  });

  document.getElementById("search").addEventListener("input", () => renderTable(state.rows));
}

function initTableSorting() {
  document.querySelectorAll(".sort-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.sortKey;
      if (state.sort.key === key) {
        state.sort.direction = state.sort.direction === "asc" ? "desc" : "asc";
      } else {
        state.sort.key = key;
        state.sort.direction = key === "name" || key === "geoid" ? "asc" : "desc";
      }
      renderSortState();
      renderTable(state.rows);
    });
  });
  renderSortState();
}

function initDetailTabs() {
  document.querySelectorAll(".detail-tab").forEach((button) => {
    button.addEventListener("click", () => {
      const tab = button.dataset.detailTab;
      document.querySelectorAll(".detail-tab").forEach((b) => b.classList.toggle("active", b === button));
      document.querySelectorAll(".detail-pane").forEach((pane) => {
        pane.classList.toggle("active", pane.id === `detailPane-${tab}`);
      });
    });
  });
}

function makeGeoLayer(mode, geojson) {
  return L.geoJSON(geojson, {
    style: {
      fillColor: "#ccc",
      weight: 0.7,
      opacity: 1,
      color: "#555",
      fillOpacity: state.fillOpacity,
    },
    onEachFeature: (feature, layer) => {
      const id = mode === "tract" ? feature.properties.GEOID : feature.properties.abbrev;
      const label =
        mode === "tract"
          ? `Tract ${feature.properties.TRACTCE || feature.properties.NAME}`
          : feature.properties.dist_name;
      layer.on({ click: () => selectGeo(id) });
      layer.bindTooltip(label);
    },
  });
}

function initMap() {
  state.map = L.map("map", { zoomControl: true, preferCanvas: true }).setView([39.99, -75.16], 11);

  L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png", {
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
  }).addTo(state.map);

  state.layers.tract = makeGeoLayer("tract", state.geojsonByGeo.tract);
  state.layers.district = makeGeoLayer("district", state.geojsonByGeo.district);
  setActiveLayer();
}

function initYearSelect() {
  const yearSelect = document.getElementById("yearSelect");
  yearSelect.innerHTML = state.yearsLoaded
    .map((year) => `<option value="${year}">${year}</option>`)
    .join("");
  yearSelect.value = String(state.activeYear);
}

function prepareData(acsBundles) {
  state.yearsLoaded = acsBundles.map((b) => b.year);
  state.activeYear = state.yearsLoaded[0];
  state.trendWindow = [state.yearsLoaded[0], state.yearsLoaded[state.yearsLoaded.length - 1]];
  const tractIdSet = new Set(state.geojsonByGeo.tract.features.map((f) => f.properties.GEOID));

  for (const bundle of acsBundles) {
    const tractRowsRaw = parseTractRows(bundle.profile, bundle.education, bundle.housing, bundle.income);
    const tractInGeometry = tractRowsRaw.filter((r) => tractIdSet.has(r.id));
    state.dataByGeoYear.tract.set(bundle.year, tractInGeometry);
    state.dataByGeoYear.district.set(bundle.year, rollupToDistricts(tractInGeometry));
  }
}

async function boot() {
  initSliders();
  initControls();
  initTableSorting();
  initDetailTabs();

  const [tractGeojson, districtGeojson, acsBundles] = await Promise.all([
    fetchJson(CONFIG.tractGeoJsonUrl),
    fetchJson(CONFIG.districtGeoJsonUrl),
    fetchAvailableAcsYears(),
  ]);

  state.geojsonByGeo.tract = tractGeojson;
  state.geojsonByGeo.district = districtGeojson;

  for (const feature of districtGeojson.features) {
    state.districtMeta.set(feature.properties.abbrev, {
      name: feature.properties.dist_name,
      abbrev: feature.properties.abbrev,
    });
  }

  state.tractToDistrict = buildTractDistrictIndex(tractGeojson, districtGeojson);
  prepareData(acsBundles);
  state.lastUpdatedISO = new Date().toISOString();

  initYearSelect();
  initMap();
  recomputeState();
}

boot().catch((error) => {
  console.error(error);
  const map = document.getElementById("map");
  map.innerHTML = `<p style="padding:1rem;color:#7f1d1d;">Failed to load data: ${error.message}. If you opened this as a local file, run a local server (for example: <code>python3 -m http.server 8000</code>) and open <code>http://localhost:8000</code>.</p>`;
});
