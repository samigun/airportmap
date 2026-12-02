# Airport Live Map

An interactive map of any airport with live air and ground traffic.

![Airport Live Map at SFO](airportmap.jpg)

## Run

```bash
python3 server.py          # Python 3.8+, no packages needed
```

Then open <http://localhost:8000/#KSFO>. Change the airport with the search box (ICAO `WIII` or IATA `CGK`),
the preset buttons, or the URL hash. Use another port with `python3 server.py 9000`.

The first start downloads the OurAirports database (~17 MB) into `cache/`. The first visit to an
airport also fetches its detailed layout from OpenStreetMap, which can take 20–60 s. Both are cached
for 30 days.

## What you get

- Live aircraft and airside vehicles. The feed refreshes every 5 s, and positions are
  dead-reckoned between updates so movement looks smooth.
- Each flight is classified as **arriving / departing / overflight / on ground**. This uses its
  route when the route is known, and otherwise falls back to altitude, vertical rate and heading.
- Airport layout from OpenStreetMap: runways with threshold designators, taxiways with names,
  aprons, terminals, gates/stands, hold lines and the tower. Labels appear progressively as you zoom in.
- Dark, satellite and street base maps, range rings, trails, and a radius from 10 to 150 nm.
- Click a plane or a list row to see its details: route, altitude, speed, vertical rate, squawk,
  phase of flight, a photo, and links to ADS-B Exchange / Flightradar24 / FlightAware. Use *Follow*
  to keep the map on it. Emergency squawks pulse red.
- Keys: `/` focuses the search box, `Esc` deselects.

## Data sources

| What | Source |
|---|---|
| Live traffic | [adsb.lol](https://adsb.lol) (ODbL), falling back to [adsb.fi](https://adsb.fi) and then [OpenSky](https://opensky-network.org) |
| Routes | adsb.lol route database (community-maintained, sometimes stale) |
| Airport info & runways | [OurAirports](https://ourairports.com/data/) (public domain) |
| Detailed layout | [OpenStreetMap](https://www.openstreetmap.org/copyright) via Overpass API |
| Photos | [planespotters.net](https://www.planespotters.net) |

Flightradar24 has no free public API, and its terms forbid scraping, so this app uses open
ADS-B community feeds instead. They carry the same transponder data. Those feeds don't allow
browser cross-origin requests, which is why `server.py` proxies them.

Coverage depends on volunteer receivers. Ground traffic is excellent at large US and European hubs
and sparser elsewhere. Not for operational use.
