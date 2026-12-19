"""Запуск «Что подо мной»: локальный сервер + браузер.

Браузер отдаёт геолокацию только безопасным страницам (https или localhost),
поэтому страница открывается через localhost, а не как файл.

Сервер ещё и кэширует тайлы снимков на диск (папка cache): каждый тайл качается
из интернета один раз. При запуске в фоне скачивается вся планета до 5-го уровня,
а когда пользователь выбирает точку — окрестности точки на всех масштабах,
пока камера к ней летит. Поэтому глобус крутится без подгрузки.
"""
import concurrent.futures as cf
import http.server
import json
import math
import os
import pathlib
import threading
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

ROOT = pathlib.Path(__file__).resolve().parent
CACHE = ROOT / "cache"
ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services"
LAYERS = {  # слой -> (адрес тайла, максимальный уровень)
    "sat": (ESRI + "/World_Imagery/MapServer/tile/{z}/{y}/{x}", 19),
    "roads": (ESRI + "/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}", 19),
    "places": (ESRI + "/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", 19),
    "dem": ("https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png", 15),
}
PLANET_ZOOM = 5      # вся Земля до этого уровня: 1365 тайлов на слой
UA = "EarthBelow/1.0 (local viewer)"

status = {"done": 0, "total": 0}
status_lock = threading.Lock()
planet_pool = cf.ThreadPoolExecutor(6)
place_pool = cf.ThreadPoolExecutor(8)   # отдельный пул, чтобы точка не ждала прогрева планеты
place_gen = 0                           # номер последнего запроса: старые прогревы бросаем


def get_tile(layer, z, x, y):
    """Тайл с диска, а если его нет — из интернета с сохранением. None — тайла нет."""
    path = CACHE / layer / str(z) / str(x) / str(y)
    try:
        return path.read_bytes() or None   # пустой файл = у источника такого тайла нет
    except FileNotFoundError:
        pass
    url = LAYERS[layer][0].format(z=z, x=x, y=y)
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=20) as r:
            data = r.read()
    except urllib.error.HTTPError as e:
        if e.code not in (403, 404):
            return None                    # временная ошибка: не запоминаем, попробуем позже
        data = b""
    except OSError:
        return None
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{y}.{threading.get_ident()}.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)
    return data or None


def tiles_around(lat, lon, z, r):
    n = 2 ** z
    x = int((lon + 180) / 360 * n)
    lat_r = math.radians(max(-85.05, min(85.05, lat)))
    y = int((1 - math.asinh(math.tan(lat_r)) / math.pi) / 2 * n)
    for dy in range(-r, r + 1):
        if 0 <= y + dy < n:
            for dx in range(-r, r + 1):
                yield (x + dx) % n, y + dy


def warm_planet():
    jobs = [(layer, z, x, y) for layer in ("sat", "places")
            for z in range(PLANET_ZOOM + 1) for x in range(2 ** z) for y in range(2 ** z)]
    status["total"] = len(jobs)

    def one(job):
        get_tile(*job)
        with status_lock:
            status["done"] += 1

    for _ in planet_pool.map(one, jobs):
        pass


def warm_place(lat, lon, zmax, dem):
    """Окрестности точки от среднего масштаба до конечного: по ним пролетает камера."""
    global place_gen
    place_gen += 1
    gen = place_gen

    def one(job):
        if gen == place_gen:
            get_tile(*job)

    for z in range(PLANET_ZOOM + 1, zmax + 1):
        r = 3 if z >= 12 else 2
        layers = ["sat", "places"] + (["roads"] if z >= 6 else []) + (["dem"] if dem and z <= 15 else [])
        for layer in layers:
            for x, y in tiles_around(lat, lon, z, r):
                place_pool.submit(one, (layer, z, x, y))


class Handler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"   # keep-alive: браузер не открывает новое соединение на каждый тайл

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, *args):
        pass   # иначе окно забивается строкой на каждый тайл

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        parts = url.path.strip("/").split("/")
        try:
            if len(parts) == 5 and parts[0] == "tiles":
                return self.send_tile(parts[1], *parts[2:])
            if url.path == "/status":
                with status_lock:
                    return self.send_json(dict(status))
            if url.path == "/prefetch":
                q = urllib.parse.parse_qs(url.query)
                lat, lon = float(q["lat"][0]), float(q["lon"][0])
                zmax = max(PLANET_ZOOM + 1, min(18, int(q.get("zmax", ["17"])[0])))
                threading.Thread(target=warm_place, args=(lat, lon, zmax, q.get("dem") == ["1"]), daemon=True).start()
                return self.send_json({"ok": True})
            super().do_GET()
        except (ConnectionError, TimeoutError):
            pass   # браузер отменил запрос (карту уже повернули) — это нормально

    def send_tile(self, layer, z, x, y):
        try:
            z, x, y = int(z), int(x), int(y)
            ok = layer in LAYERS and 0 <= z <= LAYERS[layer][1] and 0 <= x < 2 ** z and 0 <= y < 2 ** z
        except ValueError:
            ok = False
        data = get_tile(layer, z, x, y) if ok else None
        if data is None:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg" if data[:2] == b"\xff\xd8" else "image/png")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=2592000, immutable")
        self.end_headers()
        self.wfile.write(data)

    def send_json(self, obj):
        body = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 256   # по умолчанию 5: при повороте карты браузер шлёт десятки запросов разом, лишним отказ


if __name__ == "__main__":
    for port in range(8765, 8785):
        try:
            server = Server(("127.0.0.1", port), Handler)
            break
        except OSError:
            continue
    else:
        raise SystemExit("Нет свободного порта 8765-8784")

    threading.Thread(target=warm_planet, daemon=True).start()
    url = f"http://localhost:{port}/"
    print(f"Открыто: {url}\nЗакройте это окно, чтобы остановить программу.")
    if not os.environ.get("EARTHBELOW_NO_BROWSER"):
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
