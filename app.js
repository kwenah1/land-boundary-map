/* Land Boundary Map — offline PWA for locating survey boundaries with GPS */
"use strict";

// ---------- Map setup ----------
const SAT_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const OSM_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

const map = L.map("map", { zoomControl: false, attributionControl: true })
  .setView([-25.7461, 28.1881], 15);
L.control.zoom({ position: "bottomleft" }).addTo(map);

const satLayer = L.tileLayer(SAT_URL, {
  maxZoom: 19,
  attribution: "Imagery © Esri",
});
const osmLayer = L.tileLayer(OSM_URL, {
  maxZoom: 19,
  attribution: "© OpenStreetMap contributors",
});
satLayer.addTo(map);
let activeLayer = "sat";

document.getElementById("btnLayers").addEventListener("click", () => {
  if (activeLayer === "sat") {
    map.removeLayer(satLayer); osmLayer.addTo(map); activeLayer = "osm";
  } else {
    map.removeLayer(osmLayer); satLayer.addTo(map); activeLayer = "sat";
  }
});

// ---------- State ----------
let corners = [];           // [{lat,lng}]
let boundaryLayer = null;   // L.polygon
let cornerMarkers = [];
let watchId = null;
let posMarker = null, accCircle = null;
let lastPos = null;

// ---------- Coordinate parsing ----------
// Accepts decimal ("-25.746, 28.188") and DMS ("25°44'46.0\"S 28°11'17.2\"E")
function parseDMSPart(str) {
  const m = str.trim().match(
    /^(-?\d+(?:\.\d+)?)\s*(?:°|d|:|\s)?\s*(?:(\d+(?:\.\d+)?)\s*(?:'|′|m|:|\s))?\s*(?:(\d+(?:\.\d+)?)\s*(?:"|″|s)?)?\s*([NSEWnsew])?$/
  );
  if (!m) return null;
  let val = Math.abs(parseFloat(m[1])) + (m[2] ? parseFloat(m[2]) / 60 : 0) + (m[3] ? parseFloat(m[3]) / 3600 : 0);
  const neg = parseFloat(m[1]) < 0 || /[SWsw]/.test(m[4] || "");
  return { value: neg ? -val : val, hemi: (m[4] || "").toUpperCase() };
}

function parseLine(line) {
  // Split on comma if present, else on whitespace between the two coordinate groups
  let parts;
  if (line.includes(",")) {
    parts = line.split(",").map((s) => s.trim()).filter(Boolean);
  } else {
    // DMS pairs without comma: split before the second number that follows a hemisphere letter or whitespace gap
    const m = line.trim().match(/^(.*?[NSns"″'′°\d])\s+(-?\d.*)$/);
    parts = m ? [m[1], m[2]] : null;
  }
  if (!parts || parts.length !== 2) return null;
  const a = parseDMSPart(parts[0]);
  const b = parseDMSPart(parts[1]);
  if (!a || !b) return null;

  let lat, lng;
  if (a.hemi === "N" || a.hemi === "S" || b.hemi === "E" || b.hemi === "W") { lat = a.value; lng = b.value; }
  else if (a.hemi === "E" || a.hemi === "W" || b.hemi === "N" || b.hemi === "S") { lat = b.value; lng = a.value; }
  else { lat = a.value; lng = b.value; } // assume lat, lng order
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

function parseCoords(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const pts = [];
  const errors = [];
  lines.forEach((line, i) => {
    const p = parseLine(line);
    if (p) pts.push(p);
    else errors.push(`Line ${i + 1}: could not parse "${line}"`);
  });
  return { pts, errors };
}

// ---------- Geometry (local planar approximation — fine at property scale) ----------
const R = 6371008.8;
function toXY(p, ref) {
  const dLat = ((p.lat - ref.lat) * Math.PI) / 180;
  const dLng = ((p.lng - ref.lng) * Math.PI) / 180;
  return { x: dLng * Math.cos((ref.lat * Math.PI) / 180) * R, y: dLat * R };
}
function haversine(p1, p2) {
  const φ1 = (p1.lat * Math.PI) / 180, φ2 = (p2.lat * Math.PI) / 180;
  const dφ = φ2 - φ1, dλ = ((p2.lng - p1.lng) * Math.PI) / 180;
  const a = Math.sin(dφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(dλ / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function bearing(p1, p2) {
  const φ1 = (p1.lat * Math.PI) / 180, φ2 = (p2.lat * Math.PI) / 180;
  const dλ = ((p2.lng - p1.lng) * Math.PI) / 180;
  const y = Math.sin(dλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(dλ);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
function polygonArea(pts) {
  if (pts.length < 3) return 0;
  const ref = pts[0];
  const xy = pts.map((p) => toXY(p, ref));
  let s = 0;
  for (let i = 0; i < xy.length; i++) {
    const j = (i + 1) % xy.length;
    s += xy[i].x * xy[j].y - xy[j].x * xy[i].y;
  }
  return Math.abs(s / 2); // m²
}
function perimeter(pts) {
  let d = 0;
  for (let i = 0; i < pts.length; i++) d += haversine(pts[i], pts[(i + 1) % pts.length]);
  return d;
}
function pointInPolygon(p, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].lng, yi = pts[i].lat, xj = pts[j].lng, yj = pts[j].lat;
    if (yi > p.lat !== yj > p.lat && p.lng < ((xj - xi) * (p.lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function distToBoundary(p, pts) {
  const ref = pts[0];
  const P = toXY(p, ref);
  let min = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const A = toXY(pts[i], ref);
    const B = toXY(pts[(i + 1) % pts.length], ref);
    const dx = B.x - A.x, dy = B.y - A.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((P.x - A.x) * dx + (P.y - A.y) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(P.x - (A.x + t * dx), P.y - (A.y + t * dy));
    if (d < min) min = d;
  }
  return min;
}

// ---------- Boundary rendering ----------
function renderBoundary() {
  if (boundaryLayer) { map.removeLayer(boundaryLayer); boundaryLayer = null; }
  cornerMarkers.forEach((m) => map.removeLayer(m));
  cornerMarkers = [];
  const statsEl = document.getElementById("stats");
  const listEl = document.getElementById("cornerList");
  listEl.innerHTML = "";

  if (corners.length < 3) { statsEl.classList.add("hidden"); updateBeaconTable(); return; }

  boundaryLayer = L.polygon(corners, {
    color: "#facc15", weight: 3, fillColor: "#facc15", fillOpacity: 0.08, dashArray: null,
  }).addTo(map);

  corners.forEach((c, i) => {
    const mk = L.circleMarker(c, { radius: 7, color: "#fff", weight: 2, fillColor: "#dc2626", fillOpacity: 1 })
      .bindTooltip(`B${i + 1}`, { permanent: true, direction: "top", offset: [0, -8], className: "corner-label" })
      .addTo(map);
    cornerMarkers.push(mk);
  });

  const areaM2 = polygonArea(corners);
  const perimM = perimeter(corners);
  document.getElementById("statArea").textContent =
    `${(areaM2 / 4046.856).toFixed(2)} ac / ${(areaM2 / 10000).toFixed(2)} ha`;
  document.getElementById("statPerim").textContent =
    perimM >= 1000 ? `${(perimM / 1000).toFixed(2)} km` : `${perimM.toFixed(0)} m`;
  document.getElementById("statCorners").textContent = corners.length;
  statsEl.classList.remove("hidden");

  corners.forEach((c, i) => {
    const next = corners[(i + 1) % corners.length];
    const row = document.createElement("div");
    row.className = "corner-row";
    row.innerHTML = `<span><b>B${i + 1}</b> ${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}</span>` +
      `<span>→ B${((i + 1) % corners.length) + 1}: ${haversine(c, next).toFixed(1)} m</span>`;
    listEl.appendChild(row);
  });

  map.fitBounds(boundaryLayer.getBounds().pad(0.3));
  updateBeaconTable();
}

// ---------- Persistence ----------
function save() {
  localStorage.setItem("lbm-corners", JSON.stringify(corners));
  localStorage.setItem("lbm-input", document.getElementById("coordInput").value);
}
// LOT 37 corners, extracted from the realtor's plat (NAD83(2011) TX Central ftUS -> WGS84).
// Order: road/north, LOT 38 pinch point, east pinch node, road/south.
const DEFAULT_CORNERS = [
  { lat: 31.2286489, lng: -95.5102379 },
  { lat: 31.2297706, lng: -95.5071301 },
  { lat: 31.2293959, lng: -95.5056542 },
  { lat: 31.2277467, lng: -95.5093610 },
];

function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem("lbm-corners") || "[]");
    if (Array.isArray(saved) && saved.length) {
      corners = saved;
      document.getElementById("coordInput").value = localStorage.getItem("lbm-input") || "";
    } else {
      corners = DEFAULT_CORNERS.slice();
      document.getElementById("coordInput").value =
        corners.map((c) => `${c.lat.toFixed(7)}, ${c.lng.toFixed(7)}`).join("\n");
    }
    renderBoundary();
  } catch (e) { /* fresh start */ }
}

// ---------- GPS tracking ----------
function fmtDist(m) {
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${m.toFixed(m < 20 ? 1 : 0)} m`;
}
function compass(deg) {
  const dirs = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  return dirs[Math.round(deg / 22.5) % 16];
}

function onPosition(pos) {
  const { latitude: lat, longitude: lng, accuracy } = pos.coords;
  lastPos = { lat, lng, accuracy };
  const ll = [lat, lng];

  if (!posMarker) {
    posMarker = L.circleMarker(ll, { radius: 8, color: "#fff", weight: 2, fillColor: "#2563eb", fillOpacity: 1 }).addTo(map);
    accCircle = L.circle(ll, { radius: accuracy, color: "#2563eb", weight: 1, fillOpacity: 0.08 }).addTo(map);
    map.setView(ll, Math.max(map.getZoom(), 17));
  } else {
    posMarker.setLatLng(ll);
    accCircle.setLatLng(ll).setRadius(accuracy);
  }

  const gpsEl = document.getElementById("gpsStatus");
  gpsEl.textContent = `±${accuracy.toFixed(0)}m`;
  gpsEl.className = "status-value " + (accuracy <= 8 ? "good" : accuracy <= 20 ? "warn" : "bad");

  if (corners.length >= 3) {
    const d = distToBoundary(lastPos, corners);
    const inside = pointInPolygon(lastPos, corners);
    document.getElementById("distBoundary").textContent = fmtDist(d);
    const io = document.getElementById("inOut");
    io.textContent = inside ? "INSIDE" : "OUTSIDE";
    io.className = "status-value " + (inside ? "good" : "bad");
  }

  document.getElementById("gpsDetail").innerHTML =
    `Lat <b>${lat.toFixed(6)}</b> · Lng <b>${lng.toFixed(6)}</b><br>` +
    `Accuracy ±${accuracy.toFixed(0)} m` +
    (accuracy > 20 ? " — wait in the open for a better fix before trusting distances." : "");
  updateBeaconTable();
}

function onPosError(err) {
  const gpsEl = document.getElementById("gpsStatus");
  gpsEl.textContent = "error";
  gpsEl.className = "status-value bad";
  document.getElementById("gpsDetail").textContent =
    err.code === 1
      ? "Location permission denied. Allow location access in your browser settings."
      : `GPS error: ${err.message}`;
}

document.getElementById("btnTrack").addEventListener("click", function () {
  if (watchId !== null) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
    this.classList.remove("active");
    document.getElementById("gpsStatus").textContent = "off";
    document.getElementById("gpsStatus").className = "status-value";
    if (posMarker) { map.removeLayer(posMarker); map.removeLayer(accCircle); posMarker = accCircle = null; }
    lastPos = null;
    document.getElementById("gpsDetail").textContent = "GPS is off.";
    updateBeaconTable();
    return;
  }
  if (!navigator.geolocation) { alert("Geolocation is not supported on this device/browser."); return; }
  this.classList.add("active");
  document.getElementById("gpsStatus").textContent = "…";
  watchId = navigator.geolocation.watchPosition(onPosition, onPosError, {
    enableHighAccuracy: true, maximumAge: 2000, timeout: 15000,
  });
});

function updateBeaconTable() {
  const el = document.getElementById("beaconTable");
  if (corners.length < 3) { el.innerHTML = '<p class="hint">Plot a boundary first (Boundary tab).</p>'; return; }
  if (!lastPos) { el.innerHTML = '<p class="hint">Beacon distances will appear here once GPS is on.</p>'; return; }
  const rows = corners.map((c, i) => ({
    i, d: haversine(lastPos, c), b: bearing(lastPos, c),
  }));
  const nearest = rows.reduce((a, b) => (b.d < a.d ? b : a));
  el.innerHTML =
    "<table><tr><th>Beacon</th><th>Distance</th><th>Direction</th></tr>" +
    rows.map((r) =>
      `<tr class="${r.i === nearest.i ? "nearest" : ""}"><td>B${r.i + 1}</td>` +
      `<td>${fmtDist(r.d)}</td><td>${r.b.toFixed(0)}° ${compass(r.b)}</td></tr>`
    ).join("") + "</table>";
}

// ---------- Panel & tabs ----------
const panel = document.getElementById("panel");
document.getElementById("btnPanel").addEventListener("click", () => panel.classList.toggle("hidden"));
document.getElementById("panelHandle").addEventListener("click", () => panel.classList.add("hidden"));
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach((c) => c.classList.add("hidden"));
    tab.classList.add("active");
    document.getElementById("tab-" + tab.dataset.tab).classList.remove("hidden");
  });
});

document.getElementById("btnLoad").addEventListener("click", () => {
  const errEl = document.getElementById("parseError");
  const { pts, errors } = parseCoords(document.getElementById("coordInput").value);
  if (errors.length) {
    errEl.textContent = errors.join(" · ");
    errEl.classList.remove("hidden");
  } else errEl.classList.add("hidden");
  if (pts.length >= 3) {
    corners = pts;
    renderBoundary();
    save();
    panel.classList.add("hidden");
  } else if (!errors.length) {
    errEl.textContent = "Need at least 3 corner points to form a boundary.";
    errEl.classList.remove("hidden");
  }
});

document.getElementById("btnClear").addEventListener("click", () => {
  corners = [];
  document.getElementById("coordInput").value = "";
  renderBoundary();
  save();
  document.getElementById("parseError").classList.add("hidden");
});

// ---------- Offline tile download ----------
function lngToTileX(lng, z) { return Math.floor(((lng + 180) / 360) * 2 ** z); }
function latToTileY(lat, z) {
  const rad = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z);
}

function tileList() {
  if (corners.length < 3) return null;
  const b = L.latLngBounds(corners).pad(0.5); // boundary + generous margin
  const urls = [];
  for (let z = 13; z <= 19; z++) {
    const x0 = lngToTileX(b.getWest(), z), x1 = lngToTileX(b.getEast(), z);
    const y0 = latToTileY(b.getNorth(), z), y1 = latToTileY(b.getSouth(), z);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        urls.push(SAT_URL.replace("{z}", z).replace("{x}", x).replace("{y}", y));
        urls.push(OSM_URL.replace("{z}", z).replace("{x}", x).replace("{y}", y));
      }
    }
  }
  return urls;
}

document.getElementById("btnDownload").addEventListener("click", async function () {
  const urls = tileList();
  if (!urls) { alert("Plot your boundary first — the app downloads imagery around it."); return; }
  this.disabled = true;
  const prog = document.getElementById("dlProgress");
  const bar = document.getElementById("dlBar");
  const txt = document.getElementById("dlText");
  prog.classList.remove("hidden");

  const cache = await caches.open("lbm-tiles-v1");
  let done = 0, failed = 0;
  const BATCH = 8;
  for (let i = 0; i < urls.length; i += BATCH) {
    await Promise.all(
      urls.slice(i, i + BATCH).map(async (u) => {
        try {
          if (!(await cache.match(u))) {
            const res = await fetch(u);
            if (res.ok) await cache.put(u, res);
            else failed++;
          }
        } catch (e) { failed++; }
        done++;
      })
    );
    bar.style.width = `${((done / urls.length) * 100).toFixed(1)}%`;
    txt.textContent = `${done} / ${urls.length} tiles${failed ? ` (${failed} unavailable)` : ""}`;
  }
  txt.textContent = `Done — ${done - failed} tiles saved for offline use.${failed ? ` ${failed} tiles were unavailable.` : ""}`;
  this.disabled = false;
  updateCacheInfo();
});

document.getElementById("btnClearTiles").addEventListener("click", async () => {
  await caches.delete("lbm-tiles-v1");
  document.getElementById("dlProgress").classList.add("hidden");
  updateCacheInfo();
});

async function updateCacheInfo() {
  const el = document.getElementById("cacheInfo");
  try {
    const cache = await caches.open("lbm-tiles-v1");
    const keys = await cache.keys();
    let est = "";
    if (navigator.storage && navigator.storage.estimate) {
      const { usage } = await navigator.storage.estimate();
      if (usage) est = ` (~${(usage / 1048576).toFixed(1)} MB used)`;
    }
    el.textContent = keys.length
      ? `${keys.length} map tiles cached${est}. The map works offline in this area.`
      : "No tiles cached yet.";
  } catch (e) {
    el.textContent = "Tile caching needs HTTPS (or localhost).";
  }
}

// ---------- Survey map overlay ----------
let surveyOverlay = null;
let overlayMeta = null;
let overlayVisible = true;

async function loadOverlay() {
  try {
    const res = await fetch("overlay/overlay.json");
    if (!res.ok) throw new Error("no overlay");
    overlayMeta = await res.json();
  } catch (e) {
    // No overlay shipped — hide the Survey controls that need it
    document.getElementById("overlayInfo").textContent = "No survey map overlay is bundled with this app.";
    document.getElementById("btnOverlayToggle").disabled = true;
    document.getElementById("btnOverlayCenter").disabled = true;
    document.getElementById("overlayOpacity").disabled = true;
    return;
  }
  const m = overlayMeta;
  surveyOverlay = L.imageOverlay.rotated(
    m.image,
    L.latLng(m.topLeft.lat, m.topLeft.lng),
    L.latLng(m.topRight.lat, m.topRight.lng),
    L.latLng(m.bottomLeft.lat, m.bottomLeft.lng),
    { opacity: 0.9, interactive: false }
  ).addTo(map);
  document.getElementById("overlayInfo").textContent =
    `${m.name} — georeferenced from ${m.sourceCrs}.`;
  // If no boundary is saved yet, start over the survey map area
  if (corners.length < 3) map.setView([m.center.lat, m.center.lng], 15);
}

document.getElementById("btnOverlayToggle").addEventListener("click", function () {
  if (!surveyOverlay) return;
  overlayVisible = !overlayVisible;
  if (overlayVisible) { surveyOverlay.addTo(map); this.textContent = "Hide survey map"; }
  else { map.removeLayer(surveyOverlay); this.textContent = "Show survey map"; }
});

document.getElementById("btnOverlayCenter").addEventListener("click", () => {
  if (overlayMeta) map.setView([overlayMeta.center.lat, overlayMeta.center.lng], 15);
});

document.getElementById("overlayOpacity").addEventListener("input", function () {
  document.getElementById("overlayOpacityVal").textContent = this.value + "%";
  if (surveyOverlay) surveyOverlay.setOpacity(this.value / 100);
});

// ---------- Tap-to-add corners (trace parcel from the survey map) ----------
let tapMode = false;

function onMapTap(e) {
  const { lat, lng } = e.latlng;
  const ta = document.getElementById("coordInput");
  ta.value = (ta.value.trim() ? ta.value.trim() + "\n" : "") + `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
  const { pts } = parseCoords(ta.value);
  if (pts.length >= 3) { corners = pts; renderBoundary(); }
  else {
    // show progress markers before the polygon exists
    L.circleMarker(e.latlng, { radius: 6, color: "#fff", weight: 2, fillColor: "#dc2626", fillOpacity: 1 })
      .addTo(map);
  }
  save();
}

document.getElementById("btnTapMode").addEventListener("click", function () {
  tapMode = !tapMode;
  if (tapMode) {
    map.on("click", onMapTap);
    this.textContent = "Stop tap-to-add";
    this.classList.add("btn-danger");
    panel.classList.add("hidden");
  } else {
    map.off("click", onMapTap);
    this.textContent = "Start tap-to-add corners";
    this.classList.remove("btn-danger");
    renderBoundary(); // clean up any loose progress markers via full re-render
  }
});

// ---------- Service worker ----------
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

restore();
loadOverlay();
updateCacheInfo();
updateBeaconTable();
