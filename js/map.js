/**
 * The map: one dot per place where a session was held. Drawn with Leaflet on
 * OpenStreetMap tiles; both are loaded only when the map is first opened.
 */
const NEAR = 40;   // sessions closer together than this many metres are one place

let leaflet = null, map = null, dots = null;

function loadLeaflet() {
  leaflet ||= new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'vendor/leaflet/leaflet.css';
    const js = document.createElement('script');
    js.src = 'vendor/leaflet/leaflet.js';
    js.onload = () => resolve(window.L);
    js.onerror = () => { leaflet = null; js.remove(); reject(new Error('The map could not be loaded.')); };
    document.head.append(css, js);
  });
  return leaflet;
}

function metres(a, b) {
  const rad = Math.PI / 180, x = (b.lon - a.lon) * rad * Math.cos((a.lat + b.lat) / 2 * rad), y = (b.lat - a.lat) * rad;
  return Math.hypot(x, y) * 6371000;
}

/**
 * Group sessions into places.
 * @param {Array<{ at: {lat:number, lon:number} }>} items anything with a position
 * @returns {Array<{ lat:number, lon:number, items:Array }>}
 */
export function places(items) {
  const out = [];
  for (const item of items) {
    const place = out.find(p => metres(p, item.at) <= NEAR);
    if (place) place.items.push(item);
    else out.push({ lat: item.at.lat, lon: item.at.lon, items: [item] });
  }
  return out;
}

/**
 * Draw the places in `el`.
 * @param {(place: object) => string} popup the HTML shown when a dot is tapped
 */
export async function drawMap(el, placeList, popup) {
  const L = await loadLeaflet();
  if (!map) {
    map = L.map(el);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
    }).addTo(map);
    dots = L.layerGroup().addTo(map);
  }
  map.invalidateSize();
  dots.clearLayers();
  if (!placeList.length) { map.setView([20, 0], 1); return; }
  for (const place of placeList) {
    L.circleMarker([place.lat, place.lon], {
      radius: 9 + Math.min(7, 2 * Math.sqrt(place.items.length - 1)),
      color: '#ffffff', weight: 2, fillColor: '#2f6b4a', fillOpacity: 0.92,
    }).bindPopup(popup(place), { maxWidth: 260 }).addTo(dots);
  }
  if (placeList.length === 1) map.setView([placeList[0].lat, placeList[0].lon], 16);
  else map.fitBounds(L.latLngBounds(placeList.map(p => [p.lat, p.lon])), { padding: [36, 36], maxZoom: 17 });
}
