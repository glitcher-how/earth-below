// «Что подо мной»: показывает спутниковый 3D-вид того места, где стоит человек.
// Все источники бесплатные и без ключей: Esri (снимки), AWS Terrain (рельеф),
// Nominatim (адрес, поиск), Open-Meteo (высота), Wikimedia (фото), ipwho.is (запасной способ найти место).

const $ = (id) => document.getElementById(id);

// Тайлы идут через serve.py: он хранит их на диске, поэтому повторно ничего не качается.
const tiles = (layer) => [`${location.origin}/tiles/${layer}/{z}/{x}/{y}`];
const fade = { 'raster-fade-duration': 80 };

const map = new maplibregl.Map({
  container: 'map',
  center: [30, 30],
  zoom: 1.4,
  maxPitch: 85,
  maxTileCacheSize: 1500,       // держать в памяти больше тайлов, чтобы при повороте не грузить заново
  maxTileCacheZoomLevels: 8,
  attributionControl: { compact: true },
  style: {
    version: 8,
    projection: { type: 'globe' },
    sources: {
      sat: { type: 'raster', tiles: tiles('sat'), tileSize: 256, maxzoom: 19,
        attribution: 'Снимки © Esri, Maxar, Earthstar Geographics' },
      roads: { type: 'raster', tiles: tiles('roads'), tileSize: 256, maxzoom: 19 },
      places: { type: 'raster', tiles: tiles('places'), tileSize: 256, maxzoom: 19 },
      dem: { type: 'raster-dem', tiles: tiles('dem'), encoding: 'terrarium', tileSize: 256, maxzoom: 15,
        attribution: 'Рельеф © Mapzen, AWS' },
    },
    layers: [
      { id: 'sat', type: 'raster', source: 'sat', paint: fade },
      // С орбиты дорог не видно, а запросов они дают столько же, сколько снимки.
      { id: 'roads', type: 'raster', source: 'roads', minzoom: 6, paint: { ...fade, 'raster-opacity': 0.8 } },
      { id: 'places', type: 'raster', source: 'places', paint: fade },
    ],
    sky: {
      'sky-color': '#0b1020',
      'horizon-color': '#8db8ff',
      'fog-color': '#cfe0ff',
      'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 6, 0.6, 9, 0],
    },
  },
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right');

// Пока сервер в фоне качает всю планету, показываем, сколько осталось.
async function watchPlanet() {
  try {
    const s = await getJson('/status');
    const pct = s.total ? Math.floor((s.done / s.total) * 100) : 0;
    $('planet').hidden = false;
    $('planet').textContent = pct < 100 ? `🌍 Загружаю планету: ${pct}%` : '🌍 Планета загружена — крутите без ожидания';
    if (pct < 100) return setTimeout(watchPlanet, 1000);
    setTimeout(() => { $('planet').hidden = true; }, 4000);
  } catch {
    // Открыто не через serve.py — кэша нет, просто не показываем полоску.
  }
}
watchPlanet();

// ---------- состояние ----------
let current = null;          // { lat, lon }
let home = null;             // настоящее местоположение, чтобы вернуться из «Сквозь Землю»
let marker = null;
let orbitRaf = null;
let view = 'globe';

// ---------- выбор точки ----------
function showPoint(lat, lon, { accuracy = null, anti = false, fly = true } = {}) {
  current = { lat, lon };
  $('info').hidden = false;
  $('coords').textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  $('acc').textContent = accuracy == null ? '—' : accuracy < 1000 ? `±${Math.round(accuracy)} м` : `±${(accuracy / 1000).toFixed(0)} км`;
  $('through').textContent = anti ? '↩ Обратно домой' : '🕳 Сквозь Землю';
  $('through').dataset.anti = anti ? '1' : '';

  const el = document.createElement('div');
  el.className = anti ? 'me anti' : 'me';
  if (marker) marker.remove();
  marker = new maplibregl.Marker({ element: el }).setLngLat([lon, lat]).addTo(map);

  $('sv').href = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat},${lon}`;
  $('ge').href = `https://earth.google.com/web/@${lat},${lon},300a,900d,35y,0h,60t,0r`;

  $('place').textContent = 'Определяю место…';
  $('elev').textContent = '…';
  loadPhotos(lat, lon);
  loadNearby(lat, lon);

  // Масштаб полёта зависит от места: в горах ближе нельзя (камера уйдёт в склон),
  // над океаном вблизи смотреть не на что. Адрес ждём не дольше 3 с.
  const req = current;
  const slowAddress = new Promise((ok) => setTimeout(() => ok(null), 3000));
  Promise.all([Promise.race([reverseGeocode(lat, lon), slowAddress]), loadElevation(lat, lon)]).then(([found, elev]) => {
    if (req !== current) return;
    const water = found === false && (elev?.h ?? 0) <= 1;
    const mountain = elev?.range > 150;
    setRelief(mountain);
    current.googleZoom = water ? 6 : mountain ? 14 : 18;
    if (view === 'google') loadGoogle();
    const zoom = water ? 5 : mountain ? (elev.h > 3000 ? 12 : 13) : 16.3;
    // Пока камера летит 6,5 с, сервер успевает скачать снимки вокруг точки.
    fetch(`/prefetch?lat=${lat}&lon=${lon}&zmax=${Math.ceil(zoom) + 1}&dem=${mountain ? 1 : 0}`).catch(() => {});
    if (fly) map.flyTo({ center: [lon, lat], zoom, pitch: water ? 30 : mountain ? 50 : 62,
      bearing: -25, duration: 6500, essential: true });
  });
}

function setStatus(text, err = false) {
  $('status').textContent = text;
  $('status').classList.toggle('err', err);
}

// ---------- где я ----------
function locate() {
  stopOrbit();
  if (!navigator.geolocation) return locateByIp('Браузер не умеет геолокацию.');
  setStatus('Спрашиваю у браузера, где вы…');
  navigator.geolocation.getCurrentPosition(
    (p) => {
      home = { lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy };
      setStatus('Нашёл вас по GPS / Wi-Fi. Крутите карту мышью: правая кнопка или Ctrl — наклон и поворот.');
      showPoint(home.lat, home.lon, { accuracy: home.accuracy });
    },
    (e) => locateByIp(e.code === 1 ? 'Доступ к геолокации запрещён.' : 'Геолокация не ответила.'),
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
  );
}

async function locateByIp(reason) {
  setStatus(`${reason} Определяю примерно по IP…`);
  try {
    const r = await (await fetch('https://ipwho.is/')).json();
    if (!r.success) throw new Error(r.message);
    home = { lat: r.latitude, lon: r.longitude, accuracy: 25000 };
    setStatus(`${reason} Показываю примерно, по IP (${r.city}). Найдите точнее поиском или кликните по карте.`, true);
    showPoint(home.lat, home.lon, { accuracy: home.accuracy });
  } catch {
    setStatus(`${reason} По IP тоже не вышло — найдите место поиском или кликните по глобусу.`, true);
  }
}

// ---------- данные о месте ----------
async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(r.status);
  return r.json();
}

async function reverseGeocode(lat, lon) {
  const req = current;
  try {
    const r = await getJson(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=17&accept-language=ru`);
    if (req === current) $('place').textContent = r.error ? 'Вода или безлюдное место' : r.display_name;
    return !r.error;
  } catch {
    if (req === current) $('place').textContent = 'Адрес не найден';
    return null;
  }
}

// Высота в точке и в 4 точках в ~2 км вокруг: перепад говорит, горы ли это. В горах включаем
// 3D-рельеф, а на равнине выключаем: там данные рельефа превращают дома в «холмы».
function setRelief(on) {
  $('relief').checked = on;
  map.setTerrain(on ? { source: 'dem', exaggeration: 1.3 } : null);
}

async function loadElevation(lat, lon) {
  const req = current;
  const d = 0.02;
  const lats = [lat, lat + d, lat - d, lat, lat].map((x) => Math.max(-90, Math.min(90, x)));
  const lons = [lon, lon, lon, lon + d, lon - d];
  try {
    const r = await getJson(`https://api.open-meteo.com/v1/elevation?latitude=${lats.join(',')}&longitude=${lons.join(',')}`);
    const h = r.elevation[0];
    if (req === current) $('elev').textContent = h < 0 ? `${Math.round(-h)} м ниже уровня моря` : `${Math.round(h)} м над морем`;
    return { h, range: Math.max(...r.elevation) - Math.min(...r.elevation) };
  } catch {
    if (req === current) $('elev').textContent = '—';
    return null;
  }
}

async function loadPhotos(lat, lon) {
  const req = current;
  const box = $('photos');
  box.innerHTML = '<div class="empty">Ищу фотографии…</div>';
  let pages = [];
  for (const radius of [500, 2000, 10000]) {
    try {
      const r = await getJson('https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*' +
        `&generator=geosearch&ggscoord=${lat}|${lon}&ggsradius=${radius}&ggslimit=30&ggsnamespace=6` +
        '&prop=imageinfo&iiprop=url|mime&iiurlwidth=330');
      pages = Object.values(r.query?.pages ?? {})
        .filter((p) => /image\/(jpeg|png|webp)/.test(p.imageinfo?.[0]?.mime))
        .sort((a, b) => a.index - b.index);
    } catch { pages = []; }
    if (req !== current) return;
    if (pages.length >= 6) break;
  }
  if (!pages.length) {
    box.innerHTML = '<div class="empty">Рядом нет фотографий на Wikimedia. Попробуйте Street View или Google Earth.</div>';
    return;
  }
  box.innerHTML = '';
  for (const p of pages.slice(0, 18)) {
    // Wikimedia режет превью только стандартных размеров (330, 1280…), произвольные дают 400.
    const big = `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(p.title.replace(/^File:/, ''))}?width=1280`;
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = p.imageinfo[0].thumburl || p.imageinfo[0].url;
    img.alt = img.title = cleanTitle(p.title);
    img.onclick = () => openLightbox(big, img.alt);
    box.append(img);
  }
}

async function loadNearby(lat, lon) {
  const req = current;
  const list = $('nearby');
  list.innerHTML = '<li class="empty">Ищу…</li>';
  let items = [];
  for (const lang of ['ru', 'en']) {
    try {
      const r = await getJson(`https://${lang}.wikipedia.org/w/api.php?action=query&format=json&origin=*` +
        `&list=geosearch&gscoord=${lat}|${lon}&gsradius=10000&gslimit=10`);
      items = (r.query?.geosearch ?? []).map((g) => ({ ...g, lang }));
    } catch { items = []; }
    if (req !== current) return;
    if (items.length) break;
  }
  list.innerHTML = items.length ? '' : '<li class="empty">В радиусе 10 км статей Википедии нет.</li>';
  for (const g of items) {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = `https://${g.lang}.wikipedia.org/?curid=${g.pageid}`;
    a.target = '_blank';
    a.textContent = g.title;
    const d = document.createElement('small');
    d.textContent = g.dist < 1000 ? `${Math.round(g.dist)} м` : `${(g.dist / 1000).toFixed(1)} км`;
    li.append(a, d);
    li.ondblclick = () => map.flyTo({ center: [g.lon, g.lat], zoom: 17, pitch: 60 });
    list.append(li);
  }
}

const cleanTitle = (t) => t.replace(/^File:/, '').replace(/\.(jpe?g|png|webp)$/i, '').replace(/_/g, ' ');

// ---------- фото на весь экран ----------
function openLightbox(src, caption) {
  const lb = $('lightbox');
  lb.querySelector('img').src = src;
  lb.querySelector('.cap').textContent = caption;
  lb.hidden = false;
}
$('lightbox').onclick = () => { $('lightbox').hidden = true; };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('lightbox').hidden = true; });

// ---------- управление видом ----------
function orbitStep() {
  map.setBearing(map.getBearing() + 0.12);
  orbitRaf = requestAnimationFrame(orbitStep);
}
function stopOrbit() {
  if (orbitRaf) cancelAnimationFrame(orbitRaf);
  orbitRaf = null;
  $('orbit').classList.remove('on');
}
$('orbit').onclick = () => {
  if (orbitRaf) return stopOrbit();
  if (current) map.jumpTo({ center: [current.lon, current.lat] });
  if (map.getPitch() < 40) map.setPitch(60);
  $('orbit').classList.add('on');
  orbitStep();
};
map.on('mousedown', stopOrbit);
map.on('touchstart', stopOrbit);

$('top').onclick = () => { stopOrbit(); map.easeTo({ pitch: 0, bearing: 0, duration: 1200 }); };
$('tilt').onclick = () => { stopOrbit(); map.easeTo({ pitch: 70, bearing: map.getBearing() - 30, duration: 1500 }); };
$('locate').onclick = locate;

$('through').onclick = () => {
  stopOrbit();
  if ($('through').dataset.anti) {
    if (home) showPoint(home.lat, home.lon, { accuracy: home.accuracy });
    return;
  }
  if (!current) return;
  home ??= { ...current };
  const lat = -current.lat;
  const lon = current.lon > 0 ? current.lon - 180 : current.lon + 180;
  setStatus('Если прорыть тоннель прямо вниз через центр Земли (12 742 км), выйдете здесь.');
  showPoint(lat, lon, { anti: true });
};

$('labels').onchange = (e) => {
  const v = e.target.checked ? 'visible' : 'none';
  map.setLayoutProperty('roads', 'visibility', v);
  map.setLayoutProperty('places', 'visibility', v);
};
$('relief').onchange = (e) => setRelief(e.target.checked);

map.on('click', (e) => {
  stopOrbit();
  setStatus('Выбрана точка на карте.');
  showPoint(e.lngLat.lat, e.lngLat.lng, { fly: false });
});

// ---------- Google Карты ----------
function loadGoogle() {
  if (!current) return;
  $('gmap').src = `https://maps.google.com/maps?q=${current.lat},${current.lon}&t=k&z=${current.googleZoom ?? 18}&hl=ru&output=embed`;
}
document.querySelectorAll('.tabs button').forEach((b) => {
  b.onclick = () => {
    view = b.dataset.view;
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    $('gmap').hidden = view !== 'google';
    if (view === 'google') { stopOrbit(); loadGoogle(); }
  };
});

// ---------- поиск ----------
let searchTimer = null;
async function search(q) {
  const ul = $('suggest');
  if (q.trim().length < 3) { ul.hidden = true; return; }
  try {
    const res = await getJson(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&accept-language=ru&q=${encodeURIComponent(q)}`);
    ul.innerHTML = '';
    for (const r of res) {
      const li = document.createElement('li');
      li.textContent = r.display_name;
      li.onclick = () => {
        ul.hidden = true;
        $('q').value = r.display_name;
        stopOrbit();
        setStatus('Место из поиска.');
        showPoint(+r.lat, +r.lon);
      };
      ul.append(li);
    }
    ul.hidden = !res.length;
  } catch { ul.hidden = true; }
}
$('q').oninput = (e) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => search(e.target.value), 700); };
$('search').onsubmit = (e) => {
  e.preventDefault();
  clearTimeout(searchTimer);
  search($('q').value).then(() => $('suggest').querySelector('li')?.click());
};
document.addEventListener('click', (e) => { if (!$('search').contains(e.target)) $('suggest').hidden = true; });

// Сразу ищем человека: в начале виден глобус из космоса, потом полёт к нему.
// Ссылка вида ?at=59.9398,30.3146 открывает сразу заданную точку.
map.once('load', () => {
  const at = new URLSearchParams(location.search).get('at')?.split(',').map(Number);
  if (at?.length === 2 && at.every(Number.isFinite)) {
    setStatus('Точка из ссылки.');
    showPoint(at[0], at[1]);
  } else {
    locate();
  }
});
