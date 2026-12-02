#!/usr/bin/env python3
"""
Airport Live Map - tiny local server (Python 3 stdlib only).

Serves the static page from ./public and proxies the live data sources, which
do not send CORS headers and therefore cannot be called directly from a browser:

  GET /api/aircraft?lat=..&lon=..&dist=..   live ADS-B traffic (adsb.lol -> adsb.fi -> OpenSky)
  GET /api/airport?code=KSFO                airport info + runways (OurAirports open data, instant)
  GET /api/layout?code=KSFO                 detailed layout from OpenStreetMap (Overpass), cached on disk
  GET /api/route?callsign=UAL123            origin/destination for a callsign (adsb.lol route DB)
  GET /api/photo?hex=a1b2c3                 aircraft photo (planespotters.net)

Run:  python3 server.py [port]      then open http://localhost:8000/#KSFO
"""
import json
import math
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(ROOT, "public")
CACHE_DIR = os.path.join(ROOT, "cache")
UA = "airport-live-map/1.0 (local hobby viewer)"
OVERPASS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]

_mem = {}
_lock = threading.Lock()


def cached(key, ttl, fn):
    now = time.time()
    with _lock:
        hit = _mem.get(key)
        if hit and now - hit[0] < ttl:
            return hit[1]
    val = fn()
    with _lock:
        _mem[key] = (now, val)
        if len(_mem) > 5000:  # crude bound
            for k in sorted(_mem, key=lambda k: _mem[k][0])[:1000]:
                _mem.pop(k, None)
    return val


def http_json(url, data=None, timeout=20):
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


# ---------------------------------------------------------------- aircraft
def _norm_readsb(ac, source):
    out = []
    for a in ac:
        if a.get("lat") is None or a.get("lon") is None:
            continue
        alt = a.get("alt_baro")
        ground = alt == "ground"
        out.append({
            "hex": a.get("hex"),
            "flight": (a.get("flight") or "").replace("@", "").strip(),
            "reg": a.get("r"),
            "type": a.get("t"),
            "desc": a.get("desc"),
            "op": a.get("ownOp"),
            "cat": a.get("category"),
            "lat": a["lat"],
            "lon": a["lon"],
            "alt": 0 if ground else (alt if isinstance(alt, (int, float)) else a.get("alt_geom")),
            "ground": ground,
            "gs": a.get("gs"),
            "track": a.get("track", a.get("true_heading", a.get("mag_heading"))),
            "vrate": a.get("baro_rate", a.get("geom_rate")),
            "squawk": a.get("squawk"),
            "emergency": a.get("emergency"),
            "seen": a.get("seen_pos", a.get("seen")),
        })
    return {"source": source, "now": time.time(), "ac": out}


def fetch_aircraft(lat, lon, dist):
    errors = []
    try:
        d = http_json(f"https://api.adsb.lol/v2/point/{lat:.4f}/{lon:.4f}/{dist}", timeout=12)
        return _norm_readsb(d.get("ac") or [], "adsb.lol")
    except Exception as e:
        errors.append(f"adsb.lol: {e}")
    try:
        d = http_json(f"https://opendata.adsb.fi/api/v2/lat/{lat:.4f}/lon/{lon:.4f}/dist/{dist}", timeout=12)
        return _norm_readsb(d.get("aircraft") or d.get("ac") or [], "adsb.fi")
    except Exception as e:
        errors.append(f"adsb.fi: {e}")
    try:
        dlat = dist / 60.0
        dlon = dist / (60.0 * max(0.1, math.cos(math.radians(lat))))
        q = urllib.parse.urlencode({"lamin": lat - dlat, "lomin": lon - dlon, "lamax": lat + dlat, "lomax": lon + dlon})
        d = http_json(f"https://opensky-network.org/api/states/all?{q}", timeout=15)
        out = []
        for s in d.get("states") or []:
            if s[5] is None or s[6] is None:
                continue
            out.append({
                "hex": s[0], "flight": (s[1] or "").strip(), "reg": None, "type": None, "desc": None, "op": None,
                "cat": None, "lat": s[6], "lon": s[5], "ground": bool(s[8]),
                "alt": 0 if s[8] else (round(s[7] * 3.28084) if s[7] is not None else None),
                "gs": round(s[9] * 1.94384, 1) if s[9] is not None else None, "track": s[10],
                "vrate": round(s[11] * 196.85) if s[11] is not None else None, "squawk": s[14],
                "emergency": None, "seen": max(0, d.get("time", 0) - (s[4] or 0)),
            })
        return {"source": "OpenSky", "now": time.time(), "ac": out}
    except Exception as e:
        errors.append(f"opensky: {e}")
    raise RuntimeError("; ".join(errors))


# ---------------------------------------------------------------- airport
OURAIRPORTS = "https://davidmegginson.github.io/ourairports-data/"
_db = None
_db_lock = threading.Lock()
_key_locks = {}


def key_lock(key):
    with _lock:
        return _key_locks.setdefault(key, threading.Lock())


def _download(name):
    os.makedirs(CACHE_DIR, exist_ok=True)
    path = os.path.join(CACHE_DIR, name)
    if not os.path.exists(path) or time.time() - os.path.getmtime(path) > 30 * 86400:
        print(f"Downloading {name} from OurAirports…", flush=True)
        req = urllib.request.Request(OURAIRPORTS + name, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=120) as r:
            data = r.read()
        with open(path + ".tmp", "wb") as f:
            f.write(data)
        os.replace(path + ".tmp", path)
    return path


def airports_db():
    """OurAirports (public domain) airports + runways, indexed by ICAO/IATA."""
    global _db
    with _db_lock:
        if _db is not None:
            return _db
        import csv
        rank = {"large_airport": 0, "medium_airport": 1, "small_airport": 2, "seaplane_base": 3, "heliport": 4}
        by_code, by_ref = {}, {}
        with open(_download("airports.csv"), encoding="utf-8") as f:
            for row in csv.DictReader(f):
                if row["type"] == "closed":
                    continue
                row["_rank"] = rank.get(row["type"], 5)
                row["_runways"] = []
                by_ref[row["id"]] = row
                for code in {row.get("icao_code"), row.get("ident"), row.get("gps_code"), row.get("iata_code")}:
                    if code and len(code) in (3, 4):
                        cur = by_code.get(code.upper())
                        if cur is None or row["_rank"] < cur["_rank"] or (code == row.get("iata_code") and code != cur.get("iata_code")):
                            by_code[code.upper()] = row
        with open(_download("runways.csv"), encoding="utf-8") as f:
            for rw in csv.DictReader(f):
                ap = by_ref.get(rw["airport_ref"])
                if ap is not None and rw["closed"] != "1":
                    ap["_runways"].append(rw)
        _db = by_code
        print(f"Airport database ready ({len(by_ref)} airports)", flush=True)
        return _db


def _f(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def airport_info(code):
    row = airports_db().get(code.upper())
    if row is None:
        raise LookupError(f"No airport with code {code.upper()} found")
    clat, clon = float(row["latitude_deg"]), float(row["longitude_deg"])
    runways, pts = [], []
    for rw in row["_runways"]:
        a = (_f(rw["le_latitude_deg"]), _f(rw["le_longitude_deg"]))
        b = (_f(rw["he_latitude_deg"]), _f(rw["he_longitude_deg"]))
        if None in a or None in b:
            continue
        w = _f(rw["width_ft"])
        runways.append({"aeroway": "runway", "ref": "/".join(x for x in (rw["le_ident"], rw["he_ident"]) if x),
                        "width": round(w * 0.3048, 1) if w else None, "line": [list(a), list(b)]})
        pts += [a, b]
    if pts:
        pad = 0.015
        s = min(p[0] for p in pts) - pad; n = max(p[0] for p in pts) + pad
        w_ = min(p[1] for p in pts) - pad * 1.3; e = max(p[1] for p in pts) + pad * 1.3
    else:
        s, w_, n, e = clat - 0.02, clon - 0.025, clat + 0.02, clon + 0.025
    elev = _f(row.get("elevation_ft"))
    return {
        "code": code.upper(),
        "icao": row.get("icao_code") or (row["ident"] if len(row["ident"]) == 4 else None) or row.get("gps_code") or None,
        "iata": row.get("iata_code") or None,
        "name": row.get("name") or code.upper(),
        "city": row.get("municipality") or None,
        "country": row.get("iso_country") or None,
        "elev_ft": round(elev) if elev is not None else None,
        "center": [clat, clon],
        "bounds": [[s, w_], [n, e]],
        "runways": runways,
    }


def overpass(query):
    """Race the public Overpass mirrors; first good answer wins."""
    import concurrent.futures as cf
    body = urllib.parse.urlencode({"data": query}).encode()
    ex = cf.ThreadPoolExecutor(len(OVERPASS))
    try:
        futs = [ex.submit(http_json, ep, body, 150) for ep in OVERPASS]
        errs = []
        for fut in cf.as_completed(futs):
            try:
                res = fut.result()
                if res.get("elements") is not None and "remark" not in res:
                    return res
                errs.append(res.get("remark", "bad response"))
            except Exception as e:
                errs.append(str(e))
    finally:
        ex.shutdown(wait=False)  # don't wait for the slower mirror
    raise RuntimeError("Overpass failed: " + "; ".join(errs))


def airport_layout(code):
    code = code.upper()
    path = os.path.join(CACHE_DIR, f"layout_{code}.json")
    with key_lock(("layout", code)):
        if os.path.exists(path) and time.time() - os.path.getmtime(path) < 30 * 86400:
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        (s, w), (n, e) = airport_info(code)["bounds"]
        layout = overpass(
            f'[out:json][timeout:140][bbox:{s},{w},{n},{e}];'
            '('
            'way["aeroway"~"^(runway|taxiway|taxilane|apron|terminal|hangar|helipad|stopway|holding_position|parking_position|gate|control_tower|tower|blast_pad)$"];'
            'node["aeroway"~"^(gate|parking_position|holding_position|control_tower|tower|helipad)$"];'
            'way["building"="terminal"];'
            ');out geom tags qt;'
        )
        feats = []
        for el in layout.get("elements") or []:
            t = el.get("tags", {})
            f = {"aeroway": t.get("aeroway") or ("terminal" if t.get("building") == "terminal" else None),
                 "ref": t.get("ref"), "name": t.get("name:en") or t.get("name"), "width": t.get("width")}
            if el["type"] == "node":
                f["pt"] = [round(el["lat"], 6), round(el["lon"], 6)]
            elif "geometry" in el:
                f["line"] = [[round(p["lat"], 6), round(p["lon"], 6)] for p in el["geometry"] if p]
            else:
                continue
            feats.append({k: v for k, v in f.items() if v is not None})
        result = {"code": code, "features": feats}
        if feats:  # don't cache an empty answer, OSM may just have been flaky
            os.makedirs(CACHE_DIR, exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                json.dump(result, f, separators=(",", ":"))
        return result


# ---------------------------------------------------------------- routes
def fetch_route(callsign):
    cs = re.sub(r"[^A-Z0-9]", "", callsign.upper())
    if len(cs) < 3:
        return None
    try:
        d = http_json(f"https://vrs-standing-data.adsb.lol/routes/{cs[:2]}/{cs}.json", timeout=8)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise
    aps = [{"icao": a.get("icao"), "iata": a.get("iata"), "name": a.get("name"), "city": a.get("location"),
            "lat": a.get("lat"), "lon": a.get("lon")} for a in d.get("_airports") or []]
    if len(aps) < 2:
        return None
    return {"callsign": cs, "airline": d.get("airline_code"), "airports": aps}


def fetch_photo(hex_):
    d = http_json(f"https://api.planespotters.net/pub/photos/hex/{hex_}", timeout=8)
    p = (d.get("photos") or [None])[0]
    if not p:
        return None
    src = (p.get("thumbnail_large") or p.get("thumbnail") or {}).get("src")
    return {"src": src, "link": p.get("link"), "photographer": p.get("photographer")} if src else None


# ---------------------------------------------------------------- http
class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=PUBLIC, **kw)

    def log_message(self, fmt, *args):
        if "/api/" in (self.path or "") and " 200 " not in (fmt % args):
            sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def send_json(self, obj, status=200):
        body = json.dumps(obj, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        try:
            if u.path == "/api/aircraft":
                lat, lon = float(q["lat"]), float(q["lon"])
                dist = max(1, min(250, int(float(q.get("dist", 40)))))
                key = ("ac", round(lat, 3), round(lon, 3), dist)
                return self.send_json(cached(key, 2.5, lambda: fetch_aircraft(lat, lon, dist)))
            if u.path in ("/api/airport", "/api/layout"):
                code = re.sub(r"[^A-Za-z0-9]", "", q.get("code", ""))
                if len(code) not in (3, 4):
                    return self.send_json({"error": "Use a 3-letter IATA or 4-letter ICAO code"}, 400)
                if u.path == "/api/airport":
                    return self.send_json(airport_info(code))
                return self.send_json(airport_layout(code))
            if u.path == "/api/route":
                cs = q.get("callsign", "")
                return self.send_json({"route": cached(("rt", cs.upper()), 6 * 3600, lambda: fetch_route(cs))})
            if u.path == "/api/photo":
                hx = re.sub(r"[^a-fA-F0-9~]", "", q.get("hex", "")).lower()[:8]
                try:
                    photo = cached(("ph", hx), 24 * 3600, lambda: fetch_photo(hx)) if hx else None
                except Exception:
                    photo = None  # planespotters rate-limits; a missing photo is fine
                return self.send_json({"photo": photo})
        except LookupError as e:
            return self.send_json({"error": str(e)}, 404)
        except Exception as e:
            return self.send_json({"error": str(e)}, 502)
        return super().do_GET()


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
            return  # browser went away mid-response; nothing to report
        super().handle_error(request, client_address)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    srv = Server(("127.0.0.1", port), Handler)
    threading.Thread(target=airports_db, daemon=True).start()  # warm the airport DB
    print(f"Airport Live Map running at http://localhost:{port}/#KSFO  (Ctrl+C to stop)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
