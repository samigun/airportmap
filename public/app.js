/* Airport Live Map — front-end. Talks only to the local server.py (/api/*). */
(() => {
  "use strict";

  const POLL_MS = 5000;
  const STALE_S = 60;          // drop aircraft not seen for this long
  const TRAIL_MAX = 160;
  const NM = 1852;
  const PRESETS = ["KSFO", "KJFK", "KLAX", "KATL", "EGLL", "EHAM", "LFPG", "OMDB", "WSSS", "WIII", "RJTT", "YSSY"];

  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const rad = (d) => (d * Math.PI) / 180;
  const deg = (r) => (r * 180) / Math.PI;

  function distNm(a1, o1, a2, o2) {
    const R = 6371008.8, dA = rad(a2 - a1), dO = rad(o2 - o1);
    const h = Math.sin(dA / 2) ** 2 + Math.cos(rad(a1)) * Math.cos(rad(a2)) * Math.sin(dO / 2) ** 2;
    return (2 * R * Math.asin(Math.sqrt(h))) / NM;
  }
  function bearing(a1, o1, a2, o2) {
    const y = Math.sin(rad(o2 - o1)) * Math.cos(rad(a2));
    const x = Math.cos(rad(a1)) * Math.sin(rad(a2)) - Math.sin(rad(a1)) * Math.cos(rad(a2)) * Math.cos(rad(o2 - o1));
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }
  function destPoint(lat, lon, brg, meters) {
    const d = meters / 6371008.8, b = rad(brg), a1 = rad(lat), o1 = rad(lon);
    const a2 = Math.asin(Math.sin(a1) * Math.cos(d) + Math.cos(a1) * Math.sin(d) * Math.cos(b));
    const o2 = o1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(a1), Math.cos(d) - Math.sin(a1) * Math.sin(a2));
    return [deg(a2), deg(o2)];
  }
  const angDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

  // ------------------------------------------------------------------ state
  const S = {
    ap: null,
    radius: 40,
    ac: new Map(),          // hex -> aircraft record
    sel: null,
    follow: false,
    filter: "all",
    routes: new Map(),      // callsign -> route | null | "pending"
    routeQ: [],
    routeBusy: 0,
    source: "",
    lastOk: 0,
    fails: 0,
    pollT: null,
    loadToken: 0,
  };
  const opt = { labels: true, trails: true, vehicles: true, rings: true, layout: true };

  // ------------------------------------------------------------------ map
  const map = L.map("map", { zoomControl: false, worldCopyJump: true, zoomSnap: 0.5 }).setView([20, 0], 3);
  L.control.zoom({ position: "bottomright" }).addTo(map);
  const bases = {
    dark: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, className: "tiles-dark", attribution: "© OpenStreetMap contributors" }),
    sat: L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, attribution: "Imagery © Esri, Maxar, Earthstar Geographics" }),
    streets: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }),
  };
  let base = bases.dark.addTo(map);

  for (const [name, z] of [["layout", 350], ["rings", 380], ["trails", 420], ["aplabels", 560], ["aircraft", 640]]) {
    map.createPane(name).style.zIndex = z;
  }
  map.getPane("aplabels").style.pointerEvents = "none";
  map.getPane("rings").style.pointerEvents = "none";
  map.getPane("trails").style.pointerEvents = "none";

  const layoutL = L.layerGroup().addTo(map);
  const rwLabelL = L.layerGroup().addTo(map);
  const twLabelL = L.layerGroup();
  const gateL = L.layerGroup();
  const termLabelL = L.layerGroup();
  const ringL = L.layerGroup().addTo(map);
  const trailL = L.layerGroup().addTo(map);
  const acL = L.layerGroup().addTo(map);
  let widthLines = [];
  let destLine = null;

  const mpp = () => (156543.03392 * Math.cos(rad(map.getCenter().lat))) / 2 ** map.getZoom();
  function applyWidths() {
    const m = mpp();
    for (const w of widthLines) w.layer.setStyle({ weight: Math.max(w.min, Math.min(w.max ?? 400, w.meters / m)) });
  }
  function applyZoomLayers() {
    const z = map.getZoom();
    const want = (layer, ok) => { const on = map.hasLayer(layer); if (ok && !on) layer.addTo(map); if (!ok && on) map.removeLayer(layer); };
    want(rwLabelL, opt.layout && z >= 12);
    want(termLabelL, opt.layout && z >= 14.5);
    want(twLabelL, opt.layout && z >= 15.5);
    want(gateL, opt.layout && z >= 16.5);
    want(layoutL, opt.layout);
    map.getContainer().classList.toggle("zoom-close", z >= 15);
    map.getContainer().classList.toggle("zoom-closer", z >= 16);
  }
  map.on("zoomend", () => { applyWidths(); applyZoomLayers(); });

  const lbl = (latlng, cls, text) =>
    L.marker(latlng, { pane: "aplabels", interactive: false, keyboard: false,
      icon: L.divIcon({ className: "lbl " + cls, html: `<span>${esc(text)}</span>`, iconSize: [0, 0] }) });

  function centroid(pts) {
    let a = 0, o = 0; for (const p of pts) { a += p[0]; o += p[1]; } return [a / pts.length, o / pts.length];
  }
  const closed = (l) => l.length > 3 && l[0][0] === l[l.length - 1][0] && l[0][1] === l[l.length - 1][1];
  const widthOf = (f, def) => { const w = parseFloat(String(f.width || "").replace(",", ".")); return w > 3 && w < 200 ? w : def; };

  function drawLayout(feats) {
    for (const l of [layoutL, rwLabelL, twLabelL, gateL, termLabelL]) l.clearLayers();
    widthLines = [];
    const P = { pane: "layout", interactive: false };
    const by = (t) => feats.filter((f) => f.aeroway === t);
    const twRefs = new Set();

    for (const f of by("apron")) if (f.line && closed(f.line)) L.polygon(f.line, { ...P, className: "apron", weight: 1 }).addTo(layoutL);
    for (const t of ["stopway", "blast_pad"]) for (const f of by(t)) if (f.line) {
      const layer = L.polyline(f.line, { ...P, className: "stopway", lineCap: "butt" }).addTo(layoutL);
      widthLines.push({ layer, meters: widthOf(f, 45), min: 2 });
    }
    for (const t of ["taxiway", "taxilane"]) for (const f of by(t)) if (f.line) {
      const band = L.polyline(f.line, { ...P, className: "tw-band", lineCap: "round", lineJoin: "round" }).addTo(layoutL);
      widthLines.push({ layer: band, meters: widthOf(f, t === "taxiway" ? 23 : 12), min: 1 });
    }
    for (const f of by("runway")) if (f.line) {
      if (closed(f.line)) { L.polygon(f.line, { ...P, className: "rw-band", fill: true, fillColor: "#39424f", fillOpacity: 1, weight: 1 }).addTo(layoutL); continue; }
      const band = L.polyline(f.line, { ...P, className: "rw-band", lineCap: "butt" }).addTo(layoutL);
      widthLines.push({ layer: band, meters: widthOf(f, 45), min: 3 });
    }
    for (const t of ["taxiway", "taxilane"]) for (const f of by(t)) if (f.line) {
      L.polyline(f.line, { ...P, className: "tw-center", weight: t === "taxiway" ? 1.4 : 0.9 }).addTo(layoutL);
      if (f.ref && t === "taxiway" && f.line.length > 1) {
        const k = f.ref + "@" + f.line[Math.floor(f.line.length / 2)].join();
        if (!twRefs.has(k)) { twRefs.add(k); lbl(f.line[Math.floor(f.line.length / 2)], "tw", f.ref).addTo(twLabelL); }
      }
    }
    const rwEnds = new Map();   // OSM often splits one runway into several ways: merge by designator
    for (const f of by("runway")) if (f.line && !closed(f.line)) {
      L.polyline(f.line, { ...P, className: "rw-center", weight: 1.2, dashArray: "12 10" }).addTo(layoutL);
      const ref = String(f.ref || "").replace(/\s/g, "");
      if (!ref) continue;
      if (!rwEnds.has(ref)) rwEnds.set(ref, []);
      rwEnds.get(ref).push(f.line[0], f.line[f.line.length - 1]);
    }
    for (const [ref, pts] of rwEnds) {
      let a = pts[0], b = pts[1], best = -1;
      for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) {
        const d = (pts[i][0] - pts[j][0]) ** 2 + (pts[i][1] - pts[j][1]) ** 2;
        if (d > best) { best = d; a = pts[i]; b = pts[j]; }
      }
      // place each designator at the threshold it belongs to: "10" is the end you take off from heading ~100°
      const ends = ref.split("/").filter(Boolean);
      const brg = bearing(a[0], a[1], b[0], b[1]);
      const hdg0 = parseInt(ends[0], 10) * 10;
      const firstAtA = isNaN(hdg0) || angDiff(brg, hdg0) < 90;
      const inset = (p, q) => [p[0] + (q[0] - p[0]) * 0.035, p[1] + (q[1] - p[1]) * 0.035];
      lbl(inset(firstAtA ? a : b, firstAtA ? b : a), "rw", ends[0]).addTo(rwLabelL);
      if (ends[1]) lbl(inset(firstAtA ? b : a, firstAtA ? a : b), "rw", ends[1]).addTo(rwLabelL);
    }
    for (const t of ["hangar", "terminal"]) for (const f of by(t)) if (f.line && closed(f.line)) {
      L.polygon(f.line, { ...P, className: t, weight: 1 }).addTo(layoutL);
      if (t === "terminal" && f.name) lbl(centroid(f.line), "term", f.name).addTo(termLabelL);
    }
    for (const f of by("holding_position")) if (f.line) L.polyline(f.line, { ...P, className: "hold", weight: 2 }).addTo(layoutL);
    for (const f of by("helipad")) {
      const c = f.pt || (f.line && centroid(f.line)); if (c) L.circleMarker(c, { ...P, className: "helipad", radius: 5, weight: 1, fillOpacity: 1 }).addTo(layoutL);
    }
    for (const t of ["control_tower", "tower"]) for (const f of by(t)) {
      const c = f.pt || (f.line && centroid(f.line)); if (c) lbl(c, "twr", "TWR").addTo(termLabelL);
    }
    const seenGate = new Set();
    for (const t of ["gate", "parking_position"]) for (const f of by(t)) {
      if (!f.ref) continue;
      const c = f.pt || (f.line && f.line[f.line.length - 1]);
      const k = f.ref + c;
      if (c && !seenGate.has(k)) { seenGate.add(k); lbl(c, "gate", f.ref).addTo(gateL); }
    }
    applyWidths();
    applyZoomLayers();
  }

  function drawRings() {
    ringL.clearLayers();
    if (!S.ap || !opt.rings) return;
    const c = S.ap.center;
    for (const r of [2, 5, 10, 20, 40, 75, 150]) {
      if (r > S.radius) break;
      L.circle(c, { radius: r * NM, pane: "rings", className: "ring", weight: 1, dashArray: "3 6", interactive: false }).addTo(ringL);
      lbl(destPoint(c[0], c[1], 0, r * NM), "ring", r + " nm").addTo(ringL);
    }
  }

  // ------------------------------------------------------------------ aircraft rendering
  const SHAPES = {
    jet: '<path d="M16 2c1.2 0 1.8 1.4 1.8 3v7l11.2 6.5V21l-11.2-3.5-.2 7.5 3.4 2.6v1.9l-5-1.3-5 1.3v-1.9l3.4-2.6-.2-7.5L3 21v-2.5L14.2 12V5c0-1.6.6-3 1.8-3z"/>',
    heavy: '<path d="M16 1c1.3 0 2 1.5 2 3.2v7.3l12 7v2.8l-12-3.8-.3 8.3 3.6 2.7v2l-5.3-1.4-5.3 1.4v-2l3.6-2.7-.3-8.3-12 3.8v-2.8l12-7V4.2C14 2.5 14.7 1 16 1z"/><path d="M23.6 15.8l1.2.7v3.3h-1.2zM8.4 15.8l-1.2.7v3.3h1.2z"/>',
    light: '<path d="M16 4c1 0 1.4 1 1.4 2.4V11H29v3H17.4l-.4 8H21v2.5H11V22h4l-.4-8H3v-3h11.6V6.4C14.6 5 15 4 16 4z"/>',
    heli: '<circle cx="16" cy="14" r="5"/><rect x="15.2" y="18" width="1.6" height="11"/><rect x="12.5" y="27" width="7" height="1.6"/><rect x="4" y="13.2" width="24" height="1.6" transform="rotate(35 16 14)"/><rect x="4" y="13.2" width="24" height="1.6" transform="rotate(-35 16 14)"/>',
    vehicle: '<rect x="9" y="7" width="14" height="20" rx="3"/><path d="M16 1l5 6H11z"/>',
    unknown: '<circle cx="16" cy="16" r="6"/><path d="M16 4l4 7h-8z"/>',
  };
  const SIZE = { jet: 26, heavy: 32, light: 20, heli: 22, vehicle: 12, unknown: 18 };

  function kindOf(a) {
    const c = a.cat || "";
    if (c.startsWith("C")) return "vehicle";
    if (c === "A7") return "heli";
    if (c === "A1" || c === "B1" || c === "B4") return "light";
    if (c === "A5" || c === "A4") return "heavy";
    if (c === "A2" || c === "A3" || c === "A6") return "jet";
    if (!a.type && !a.flight && a.ground && (a.gs ?? 0) < 40) return "unknown";
    return "jet";
  }
  const COLOR = { arr: "var(--arr)", dep: "var(--dep)", over: "var(--over)", ground: "var(--ground)", elsewhere: "var(--muted)", vehicle: "var(--vehicle)" };
  const RAW = { arr: "#5ad1ff", dep: "#ffb547", over: "#a59cff", ground: "#b7c2cf", elsewhere: "#7f8b9b", vehicle: "#f2d24c" };
  const STATUS_NAME = { arr: "Arriving", dep: "Departing", over: "Overflight", ground: "On ground", elsewhere: "Ground (other airfield)", vehicle: "Vehicle" };

  function fmtAlt(a) {
    if (a.ground) return "GND";
    if (a.alt == null) return "—";
    return a.alt >= 18000 ? "FL" + String(Math.round(a.alt / 100)).padStart(3, "0") : Math.round(a.alt).toLocaleString("en-US");
  }
  const label = (a) => a.flight || a.reg || a.hex.toUpperCase();

  function classify(a) {
    if (a.kind === "vehicle") return "vehicle";
    const ap = S.ap;
    if (a.ground) return atAirport(a) ? "ground" : "elsewhere";
    const r = S.routes.get(a.flight);
    if (r && typeof r === "object") {
      const idx = r.airports.findIndex((x) => x.icao === ap.icao || (ap.iata && x.iata === ap.iata));
      if (idx === r.airports.length - 1) return "arr";
      if (idx === 0) return "dep";
      if (idx > 0) return (a.vrate ?? 0) < 0 ? "arr" : "dep";
    }
    const agl = (a.alt ?? 99999) - (ap.elev_ft || 0);
    const towards = a.track != null && angDiff(a.track, bearing(a.lat, a.lon, ap.center[0], ap.center[1])) < 60;
    const vr = a.vrate ?? 0;
    if (agl < 12000 && a.dist < 30) {
      if (vr < -250 && towards) return "arr";
      if (vr > 250 && !towards) return "dep";
      if (agl < 2500 && a.dist < 6) return towards ? "arr" : "dep";
    }
    return "over";
  }

  function atAirport(a) {
    const [[s, w], [n, e]] = S.ap.bounds, m = 0.01;
    return a.lat > s - m && a.lat < n + m && a.lon > w - m && a.lon < e + m;
  }

  function phase(a) {
    if (a.kind === "vehicle") return (a.gs ?? 0) > 2 ? "Moving" : "Stationary";
    if (a.ground) { const g = a.gs ?? 0; return g > 45 ? "Takeoff / landing roll" : g > 3 ? "Taxiing" : "Parked"; }
    const agl = (a.alt ?? 0) - (S.ap.elev_ft || 0), vr = a.vrate ?? 0;
    if (a.cls === "arr" && agl < 3500 && a.dist < 12) return "Final approach";
    if (vr > 400) return "Climbing";
    if (vr < -400) return "Descending";
    return "Level";
  }

  function makeIcon(a) {
    const s = SIZE[a.kind];
    return L.divIcon({
      className: "ac-icon",
      iconSize: [s, s],
      iconAnchor: [s / 2, s / 2],
      html: `<div class="ac ${a.kind}"><div class="rot"><svg viewBox="0 0 32 32">${SHAPES[a.kind]}</svg></div><div class="tag"></div></div>`,
    });
  }

  function paint(a) {
    const el = a.marker.getElement();
    if (!el) return;
    const box = el.firstElementChild;
    box.style.setProperty("--c", COLOR[a.cls]);
    box.classList.toggle("sel", S.sel === a.hex);
    box.classList.toggle("emerg", isEmerg(a));
    box.classList.toggle("parked", !!a.ground && (a.gs ?? 0) < 3);
    box.firstElementChild.style.transform = `rotate(${a.track ?? 0}deg)`;
    const sub = a.kind === "vehicle" ? "" : a.ground ? `GND ${Math.round(a.gs ?? 0)}kt` : `${fmtAlt(a)} ${Math.round(a.gs ?? 0)}kt`;
    box.lastElementChild.innerHTML = `${esc(label(a))}${sub ? `<i>${esc(sub)}${a.type ? " " + esc(a.type) : ""}</i>` : ""}`;
    a.marker.setZIndexOffset(S.sel === a.hex ? 10000 : a.ground ? 0 : 1000);
  }
  const isEmerg = (a) => ["7500", "7600", "7700"].includes(a.squawk) || (a.emergency && a.emergency !== "none");

  function upsert(d, now) {
    let a = S.ac.get(d.hex);
    const kind = kindOf(d);
    if (!opt.vehicles && kind === "vehicle") { if (a) removeAc(a); return; }
    if (!a) {
      a = { hex: d.hex, hist: [] };
      S.ac.set(d.hex, a);
    }
    const prevTrack = a.track;
    Object.assign(a, d);
    if (a.track == null) a.track = prevTrack ?? 0;
    a.t = now - (d.seen || 0) * 1000;
    a.dist = distNm(S.ap.center[0], S.ap.center[1], a.lat, a.lon);
    const kindChanged = a.kind !== kind;
    a.kind = kind;
    a.cls = classify(a);

    const last = a.hist[a.hist.length - 1];
    if (!last || distNm(last[0], last[1], a.lat, a.lon) > 0.01) {
      a.hist.push([a.lat, a.lon]);
      if (a.hist.length > TRAIL_MAX) a.hist.shift();
    }
    if (!a.marker) {
      a.marker = L.marker([a.lat, a.lon], { icon: makeIcon(a), pane: "aircraft", keyboard: false });
      a.marker.on("click", () => select(a.hex, false));
      a.marker.on("add", () => paint(a));
      a.marker.addTo(acL);
    } else {
      if (kindChanged) a.marker.setIcon(makeIcon(a));
      a.marker.setLatLng([a.lat, a.lon]);
    }
    paint(a);
    updateTrail(a);
    if (a.flight && /^[A-Z]{2,3}\d/.test(a.flight) && !S.routes.has(a.flight)) queueRoute(a.flight);
  }

  function updateTrail(a) {
    if (!opt.trails || a.hist.length < 2 || a.kind === "vehicle") {
      if (a.trail) { trailL.removeLayer(a.trail); a.trail = null; }
      return;
    }
    const sel = S.sel === a.hex;
    const style = { color: RAW[a.cls], weight: sel ? 3 : 1.6, opacity: sel ? 0.95 : 0.55 };
    if (!a.trail) a.trail = L.polyline(a.hist, { ...style, pane: "trails", className: "trail", interactive: false }).addTo(trailL);
    else { a.trail.setLatLngs(a.hist); a.trail.setStyle(style); }
  }

  function removeAc(a) {
    if (a.marker) acL.removeLayer(a.marker);
    if (a.trail) trailL.removeLayer(a.trail);
    S.ac.delete(a.hex);
    if (S.sel === a.hex) select(null);
  }

  // dead-reckoning between polls so traffic moves smoothly
  setInterval(() => {
    const now = Date.now();
    for (const a of S.ac.values()) {
      if (!a.marker || a.track == null || !(a.gs > 2)) continue;
      const dt = Math.min(20, (now - a.t) / 1000);
      if (dt <= 0) continue;
      const p = destPoint(a.lat, a.lon, a.track, (a.gs * NM * dt) / 3600);
      a.marker.setLatLng(p);
      a.pos = p;
      if (a.trail) a.trail.setLatLngs(a.hist.concat([p]));
    }
    const s = S.sel && S.ac.get(S.sel);
    if (s) {
      if (S.follow) map.panTo(s.pos || [s.lat, s.lon], { animate: true, duration: 0.25, noMoveStart: true });
      drawDestLine(s);
    }
  }, 250);

  // ------------------------------------------------------------------ routes
  function queueRoute(cs) {
    S.routes.set(cs, "pending");
    S.routeQ.push(cs);
    pumpRoutes();
  }
  function pumpRoutes() {
    while (S.routeBusy < 4 && S.routeQ.length) {
      const cs = S.routeQ.shift();
      S.routeBusy++;
      fetch(`/api/route?callsign=${encodeURIComponent(cs)}`)
        .then((r) => r.json())
        .then((j) => {
          S.routes.set(cs, j.route || null);
          for (const a of S.ac.values()) if (a.flight === cs) { a.cls = classify(a); paint(a); updateTrail(a); }
          if (S.sel && S.ac.get(S.sel)?.flight === cs) renderDetail();
          scheduleList();
        })
        .catch(() => S.routes.set(cs, null))
        .finally(() => { S.routeBusy--; pumpRoutes(); });
    }
  }
  function routeCodes(a) {
    const r = S.routes.get(a.flight);
    if (!r || typeof r !== "object") return null;
    return r.airports;
  }

  // ------------------------------------------------------------------ polling
  async function poll() {
    clearTimeout(S.pollT);
    const token = S.loadToken;
    if (!S.ap) return;
    try {
      const [lat, lon] = S.ap.center;
      const r = await fetch(`/api/aircraft?lat=${lat}&lon=${lon}&dist=${S.radius}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      if (token !== S.loadToken) return;
      const now = Date.now();
      const seen = new Set();
      for (const d of j.ac) {
        if (!d.hex || (d.seen ?? 0) > STALE_S) continue;
        if (distNm(lat, lon, d.lat, d.lon) > S.radius * 1.05) continue;
        seen.add(d.hex);
        upsert(d, now);
      }
      for (const a of [...S.ac.values()]) {
        if (!seen.has(a.hex) && now - a.t > STALE_S * 1000) removeAc(a);
      }
      S.source = j.source;
      S.lastOk = Date.now();
      S.fails = 0;
      renderList();
      if (S.sel) renderDetail(true);
    } catch (e) {
      S.fails++;
      S.err = e.message;
    }
    updateStatus();
    if (token === S.loadToken) S.pollT = setTimeout(poll, document.hidden ? POLL_MS * 3 : POLL_MS * (S.fails > 2 ? 2 : 1));
  }

  function updateStatus() {
    const el = $("#status"), t = $("#statusText");
    if (!S.ap) return;
    const age = S.lastOk ? Math.round((Date.now() - S.lastOk) / 1000) : null;
    if (S.fails && (!S.lastOk || age > 15)) {
      el.className = "status err";
      t.textContent = `Feed unavailable, retrying… (${S.err || "error"})`;
    } else if (S.lastOk) {
      el.className = "status live";
      t.textContent = `LIVE · ${S.source} · ${S.ac.size} tracked · updated ${age}s ago` + (S.layoutMsg ? ` · ${S.layoutMsg}` : "");
    } else {
      el.className = "status idle";
      t.textContent = "Connecting to live feed…";
    }
  }
  setInterval(updateStatus, 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && S.ap) poll(); });

  // ------------------------------------------------------------------ side panel
  let listTimer = null;
  const scheduleList = () => { if (!listTimer) listTimer = setTimeout(() => { listTimer = null; renderList(); }, 300); };

  function routeHtml(a) {
    const aps = routeCodes(a);
    if (!aps) return `<span class="rt" style="color:var(--dim)">${a.kind === "vehicle" ? "airside" : "—"}</span>`;
    const ap = S.ap;
    const part = (x) => {
      const code = esc(x.iata || x.icao || "?");
      return x.icao === ap.icao ? `<span class="here">${code}</span>` : code;
    };
    return `<span class="rt" title="${esc(aps.map((x) => x.name).join(" → "))}">${aps.map(part).join(" → ")}</span>`;
  }

  function renderList() {
    if (!S.ap) return;
    const all = [...S.ac.values()];
    const counts = { all: 0, arr: 0, dep: 0, ground: 0, over: 0 };
    for (const a of all) {
      if (a.kind !== "vehicle") counts.all++;
      if (a.cls === "arr" || a.cls === "dep" || a.cls === "over") counts[a.cls]++;
      if (a.cls === "ground" || a.cls === "vehicle") counts.ground++;
    }
    for (const b of document.querySelectorAll("#tabs button")) b.querySelector("b").textContent = counts[b.dataset.f];
    const airborne = counts.arr + counts.dep + counts.over;
    $("#stats").innerHTML =
      `<div><b>${airborne}</b><span>Airborne</span></div>` +
      `<div class="arr"><b>${counts.arr}</b><span>Arriving</span></div>` +
      `<div class="dep"><b>${counts.dep}</b><span>Departing</span></div>` +
      `<div class="ground"><b>${all.filter((a) => a.cls === "ground").length}</b><span>On ground</span></div>`;

    const f = S.filter;
    let rows = all.filter((a) => (f === "all" ? a.kind !== "vehicle" : f === "ground" ? a.cls === "ground" || a.cls === "vehicle" : a.cls === f));
    if (f === "ground") rows.sort((x, y) => (x.kind === "vehicle") - (y.kind === "vehicle") || (y.gs ?? 0) - (x.gs ?? 0) || label(x).localeCompare(label(y)));
    else rows.sort((x, y) => x.dist - y.dist);

    const list = $("#list");
    if (!rows.length) { list.innerHTML = `<li class="empty">No ${f === "all" ? "" : STATUS_NAME[f]?.toLowerCase() || ""} traffic right now.</li>`; return; }
    const scroll = list.scrollTop;
    list.innerHTML = rows.map((a) => {
      const sub = [a.type, a.reg && a.reg !== a.flight ? a.reg : null].filter(Boolean).join(" · ") || (a.kind === "vehicle" ? "Ground vehicle" : a.hex.toUpperCase());
      const vr = a.ground ? "" : a.vrate > 300 ? "▲" : a.vrate < -300 ? "▼" : "";
      return `<li data-hex="${esc(a.hex)}" class="${S.sel === a.hex ? "sel" : ""}" style="--c:${COLOR[a.cls]}">
        <span><span class="cs">${esc(label(a))}</span><span class="sub">${esc(sub)}</span></span>
        ${routeHtml(a)}
        <span class="num">${fmtAlt(a)}<small>${vr ? vr + " " + Math.abs(Math.round(a.vrate / 100) * 100) : a.ground ? esc(phase(a)) : ""}</small></span>
        <span class="num">${a.gs != null ? Math.round(a.gs) : "—"}<small>kt</small></span>
        <span class="num">${a.dist.toFixed(a.dist < 10 ? 1 : 0)}<small>nm</small></span>
      </li>`;
    }).join("");
    list.scrollTop = scroll;
  }

  $("#list").addEventListener("click", (e) => {
    const li = e.target.closest("li[data-hex]");
    if (li) select(li.dataset.hex, true);
  });
  $("#tabs").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    S.filter = b.dataset.f;
    for (const x of document.querySelectorAll("#tabs button")) x.classList.toggle("on", x === b);
    $("#list").scrollTop = 0;
    renderList();
  });

  function select(hex, fly) {
    const prev = S.sel && S.ac.get(S.sel);
    S.sel = hex;
    if (prev) { paint(prev); updateTrail(prev); }
    if (!hex) { S.follow = false; $("#detail").hidden = true; drawDestLine(null); renderList(); return; }
    const a = S.ac.get(hex);
    if (!a) return;
    paint(a); updateTrail(a);
    if (fly) map.flyTo(a.pos || [a.lat, a.lon], Math.max(map.getZoom(), a.ground ? 16 : 11), { duration: 0.8 });
    renderDetail();
    renderList();
    const li = document.querySelector(`#list li[data-hex="${CSS.escape(hex)}"]`);
    if (li) li.scrollIntoView({ block: "nearest" });
  }

  function drawDestLine(a) {
    const aps = a && routeCodes(a);
    const dest = aps && !a.ground && aps[aps.length - 1];
    if (!dest || dest.lat == null) { if (destLine) { map.removeLayer(destLine); destLine = null; } return; }
    const pts = [a.pos || [a.lat, a.lon], [dest.lat, dest.lon]];
    if (!destLine) destLine = L.polyline(pts, { pane: "trails", className: "toDest", color: RAW[a.cls], weight: 1.6, opacity: 0.8, interactive: false }).addTo(map);
    else destLine.setLatLngs(pts).setStyle({ color: RAW[a.cls] });
  }

  let photoFor = null;
  function renderDetail(soft) {
    const a = S.sel && S.ac.get(S.sel);
    const el = $("#detail");
    if (!a) { el.hidden = true; return; }
    el.hidden = false;
    el.style.setProperty("--c", COLOR[a.cls]);
    const aps = routeCodes(a);
    const route = aps
      ? `<div class="route"><div class="ap"><b>${esc(aps[0].iata || aps[0].icao)}</b><span>${esc(aps[0].city || aps[0].name)}</span></div>
         <div class="arrow">${aps.length > 2 ? "··✈··" : "——✈——"}</div>
         <div class="ap"><b>${esc(aps[aps.length - 1].iata || aps[aps.length - 1].icao)}</b><span>${esc(aps[aps.length - 1].city || aps[aps.length - 1].name)}</span></div></div>`
      : `<div class="route none">${a.kind === "vehicle" ? "Airside ground vehicle" : S.routes.get(a.flight) === "pending" ? "Looking up route…" : "No route on file for this callsign"}</div>`;
    const vr = a.ground || a.vrate == null ? "—" : (a.vrate > 0 ? "+" : "") + Math.round(a.vrate).toLocaleString("en-US");
    const typeLine = [a.desc || a.type, a.reg, a.op].filter(Boolean).map(esc).join(" · ") || "Unknown type";
    const html = `
      <button class="close" title="Close (Esc)" aria-label="Close">×</button>
      <div class="hd"><span class="cs">${esc(label(a))}</span><span class="tag">${STATUS_NAME[a.cls]}</span></div>
      <div class="actype">${typeLine}</div>
      ${route}
      <div class="grid">
        <div><span>Altitude</span><b>${a.ground ? "Ground" : fmtAlt(a) + (a.alt != null && a.alt < 18000 ? " ft" : "")}</b></div>
        <div><span>Ground spd</span><b>${a.gs != null ? Math.round(a.gs) + " kt" : "—"}</b></div>
        <div><span>Vert rate</span><b>${vr}${vr !== "—" ? " fpm" : ""}</b></div>
        <div><span>Track</span><b>${a.track != null ? String(Math.round(a.track)).padStart(3, "0") + "°" : "—"}</b></div>
        <div><span>Squawk</span><b class="${isEmerg(a) ? "emerg" : ""}">${esc(a.squawk || "—")}</b></div>
        <div><span>From ${esc(S.ap.iata || S.ap.icao)}</span><b>${a.dist.toFixed(1)} nm</b></div>
        <div><span>Phase</span><b style="font-family:var(--sans);font-size:13px">${esc(phase(a))}</b></div>
        <div><span>ICAO hex</span><b>${esc(a.hex.toUpperCase())}</b></div>
        <div><span>Category</span><b>${esc(a.cat || "—")}</b></div>
      </div>
      <div class="photo" ${photoFor === a.hex && el.querySelector(".photo img") ? "" : "hidden"}>${photoFor === a.hex ? el.querySelector(".photo")?.innerHTML || "" : ""}</div>
      <div class="actions">
        <label><input type="checkbox" id="followCb" ${S.follow ? "checked" : ""}>Follow</label>
        <a href="https://globe.adsbexchange.com/?icao=${encodeURIComponent(a.hex)}" target="_blank" rel="noopener">ADS-B Exchange</a>
        ${a.flight ? `<a href="https://www.flightradar24.com/${encodeURIComponent(a.flight)}" target="_blank" rel="noopener">Flightradar24</a>
        <a href="https://www.flightaware.com/live/flight/${encodeURIComponent(a.flight)}" target="_blank" rel="noopener">FlightAware</a>` : ""}
      </div>`;
    if (soft && el.dataset.hex === a.hex && el.querySelector("#followCb") === document.activeElement) return;
    el.dataset.hex = a.hex;
    el.innerHTML = html;
    el.querySelector(".close").onclick = () => select(null);
    el.querySelector("#followCb").onchange = (e) => { S.follow = e.target.checked; };
    if (photoFor !== a.hex && a.kind !== "vehicle") loadPhoto(a.hex);
  }

  function loadPhoto(hex) {
    photoFor = hex;
    fetch(`/api/photo?hex=${encodeURIComponent(hex)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        const p = j?.photo;
        if (!p || S.sel !== hex) return;
        const box = $("#detail .photo");
        if (!box) return;
        const src = p.src;
        if (!/^https:\/\//.test(src || "") || !/^https:\/\//.test(p.link || "")) return;
        box.innerHTML = `<img src="${esc(src)}" alt="Photo of the aircraft" loading="lazy"><a class="credit" href="${esc(p.link)}" target="_blank" rel="noopener">© ${esc(p.photographer || "planespotters.net")}</a>`;
        box.hidden = false;
      })
      .catch(() => {});
  }

  // ------------------------------------------------------------------ airport loading
  function showLoading(text) { $("#loading").hidden = !text; if (text) $("#loadingText").innerHTML = text; }

  async function loadAirport(code) {
    code = (code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length < 3 || code.length > 4) return;
    const token = ++S.loadToken;
    clearTimeout(S.pollT);
    showLoading(`Loading <b>${esc(code)}</b>…`);
    try {
      const r = await fetch(`/api/airport?code=${code}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      if (token !== S.loadToken) return;
      // reset traffic
      for (const a of [...S.ac.values()]) removeAc(a);
      select(null);
      S.ap = j; S.lastOk = 0; S.fails = 0;
      $("#apIcao").textContent = j.icao || code;
      $("#apIata").textContent = j.iata || "";
      $("#apName").textContent = [j.name, j.city].filter(Boolean).filter((v, i, arr) => i === 0 || !arr[0].includes(v)).join(" · ");
      document.title = `${j.iata || j.icao || code} live · Airport Live Map`;
      for (const b of document.querySelectorAll("#presets button")) b.classList.toggle("on", b.textContent === (j.icao || code));
      drawLayout(j.runways);            // instant: runways from OurAirports
      drawRings();
      map.fitBounds(j.bounds, { padding: [40, 40], maxZoom: 15 });
      showLoading(null);
      poll();
      loadLayout(j.code, token);        // detailed OSM layout, may take a while the first time
    } catch (e) {
      if (token !== S.loadToken) return;
      showLoading(`<b>Couldn't load ${esc(code)}</b><br>${esc(e.message)}<br><small>Check the code, or try again in a moment.</small>`);
      if (S.ap) setTimeout(() => { if (token === S.loadToken) { showLoading(null); location.hash = S.ap.icao || S.ap.code; } }, 3500);
    }
  }

  async function loadLayout(code, token) {
    S.layoutMsg = "Loading taxiways, aprons and gates from OpenStreetMap…";
    updateStatus();
    try {
      const r = await fetch(`/api/layout?code=${code}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.statusText);
      if (token !== S.loadToken) return;
      const hasRunways = j.features.some((f) => f.aeroway === "runway");
      drawLayout(hasRunways ? j.features : S.ap.runways.concat(j.features));
      S.layoutMsg = j.features.length ? "" : "OpenStreetMap has no detailed layout for this airport";
    } catch (e) {
      if (token !== S.loadToken) return;
      S.layoutMsg = "Detailed layout unavailable (OpenStreetMap busy), showing runways only";
    }
    updateStatus();
    if (S.layoutMsg && token === S.loadToken) setTimeout(() => { if (token === S.loadToken && !/Loading/.test(S.layoutMsg)) { S.layoutMsg = ""; updateStatus(); } }, 8000);
  }

  // ------------------------------------------------------------------ controls
  $("#presets").innerHTML = PRESETS.map((p) => `<button type="button">${p}</button>`).join("");
  $("#presets").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) location.hash = b.textContent; });
  $("#search").addEventListener("submit", (e) => {
    e.preventDefault();
    const v = $("#searchInput").value.trim().toUpperCase();
    if (v) { location.hash = v; $("#searchInput").value = ""; $("#searchInput").blur(); }
  });
  window.addEventListener("hashchange", () => loadAirport(location.hash.slice(1)));

  $("#baseSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    map.removeLayer(base);
    base = bases[b.dataset.base].addTo(map);
    document.body.className = "base-" + b.dataset.base;
    for (const x of document.querySelectorAll("#baseSeg button")) x.classList.toggle("on", x === b);
  });
  const bind = (id, key, fn) => $(id).addEventListener("change", (e) => { opt[key] = e.target.checked; fn(); });
  bind("#tLabels", "labels", () => map.getContainer().classList.toggle("hide-labels", !opt.labels));
  bind("#tTrails", "trails", () => { for (const a of S.ac.values()) updateTrail(a); });
  bind("#tVehicles", "vehicles", () => { if (!opt.vehicles) for (const a of [...S.ac.values()]) if (a.kind === "vehicle") removeAc(a); renderList(); poll(); });
  bind("#tRings", "rings", drawRings);
  bind("#tLayout", "layout", applyZoomLayers);
  $("#radius").addEventListener("change", (e) => {
    S.radius = +e.target.value;
    drawRings();
    if (S.ap) map.fitBounds(L.latLng(S.ap.center).toBounds(S.radius * NM * 2), { padding: [10, 10] });
    poll();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && S.sel) select(null);
    if (e.key === "/" && document.activeElement !== $("#searchInput")) { e.preventDefault(); $("#searchInput").focus(); }
  });
  map.on("click", () => { if (S.sel) select(null); });
  map.on("dragstart", () => { if (S.follow) { S.follow = false; const cb = $("#followCb"); if (cb) cb.checked = false; } });

  loadAirport(location.hash.slice(1) || "KSFO");
  if (!location.hash) history.replaceState(null, "", "#KSFO");
})();
