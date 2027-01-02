/* kilom — stripped back running log. Reads data.json produced by scripts/fetch_garmin.py */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const DAYS = ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];

  // ---------- helpers ----------
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const parseLocal = (s) => {               // "YYYY-MM-DD HH:MM:SS" → local Date
    const [d, t = "00:00:00"] = s.split(/[ T]/);
    const [y, m, dd] = d.split("-").map(Number);
    const [hh, mm, ss] = t.split(":").map(Number);
    return new Date(y, m - 1, dd, hh || 0, mm || 0, ss || 0);
  };
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const mondayOf = (d) => { const x = startOfDay(d); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const addMonths = (d, n) => new Date(d.getFullYear(), d.getMonth() + n, 1);
  const dm = (d) => `${d.getDate()} ${MONTHS[d.getMonth()]}`;

  const fmtKm = (km, dp = 1) => (km == null ? "—" : km.toFixed(dp));
  const fmtPace = (secs, km) => {
    if (!km || !secs) return "—";
    const p = Math.round(secs / km);
    return `${Math.floor(p / 60)}:${String(p % 60).padStart(2, "0")}`;
  };
  const fmtDur = (s) => {
    if (!s) return "—";
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
  };
  const fmtDate = (d, withYear) => `${DAYS[(d.getDay() + 6) % 7]} ${d.getDate()} ${MONTHS[d.getMonth()]}${withYear ? " " + d.getFullYear() : ""} · ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const fmtDay = (d) => `${DAYS[(d.getDay() + 6) % 7]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  const ago = (iso) => {
    const mins = Math.round((Date.now() - new Date(iso)) / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins} min ago`;
    const h = Math.round(mins / 60);
    if (h < 24) return `${h} h ago`;
    return `${Math.round(h / 24)} d ago`;
  };

  // Totals for a set of runs: pace = total time / total distance; HR weighted by time.
  const summarise = (runs) => {
    const km = runs.reduce((a, r) => a + r.km, 0);
    const secs = runs.reduce((a, r) => a + r.secs, 0);
    const hrRuns = runs.filter((r) => r.hr);
    const hrSecs = hrRuns.reduce((a, r) => a + r.secs, 0);
    const hr = hrSecs ? hrRuns.reduce((a, r) => a + r.hr * r.secs, 0) / hrSecs : null;
    return { n: runs.length, km, secs, hr };
  };
  const inRange = (runs, from, to) => runs.filter((r) => r.date >= from && r.date < to);

  const decodePolyline = (str) => {
    const pts = []; let i = 0, lat = 0, lon = 0;
    while (i < str.length) {
      for (const k of [0, 1]) {
        let shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        const d = result & 1 ? ~(result >> 1) : result >> 1;
        if (k === 0) lat += d; else lon += d;
      }
      pts.push([lat / 1e5, lon / 1e5]);
    }
    return pts;
  };

  // Route + laps live in runs/<id>.json, loaded only when a run is shown.
  const detailCache = new Map();
  const loadDetail = (run) => {
    if (!run.d) return Promise.resolve(null);
    if (!detailCache.has(run.id)) {
      detailCache.set(run.id, fetch(`runs/${run.fileId || run.id}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null));
    }
    return detailCache.get(run.id);
  };

  // ---------- state ----------
  let RUNS = [];
  let map, routeLayer;
  let selectedId = null;

  // ---------- latest run / map ----------

  function initMap() {
    map = L.map("map", {
      zoomControl: true,
      attributionControl: true,
      scrollWheelZoom: false,
      dragging: !L.Browser.mobile,
      tap: false,
    });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);
    map.attributionControl.setPrefix(false);
    addFullscreenControl();
  }

  // Expand the map to fill the window. (A CSS overlay rather than the Fullscreen API,
  // because iPhone Safari doesn't allow fullscreen for anything but video.)
  const ICON_EXPAND = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
  const ICON_CLOSE = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>';
  let isFull = false, fsBtn;

  function setFull(on) {
    isFull = on;
    $("map").classList.toggle("full", on);
    document.body.classList.toggle("map-open", on);
    fsBtn.innerHTML = on ? ICON_CLOSE : ICON_EXPAND;
    fsBtn.title = fsBtn.ariaLabel = on ? "Exit full screen" : "Full screen map";
    if (on || !L.Browser.mobile) map.dragging.enable(); else map.dragging.disable();
    if (on) map.scrollWheelZoom.enable(); else map.scrollWheelZoom.disable();
    setTimeout(() => {
      map.invalidateSize();
      if (routeLayer) map.fitBounds(routeLayer.getBounds(), { padding: [30, 30] });
    }, 50);
  }

  function addFullscreenControl() {
    const Ctl = L.Control.extend({
      options: { position: "bottomleft" },
      onAdd() {
        const wrap = L.DomUtil.create("div", "leaflet-bar fs-ctl");
        fsBtn = L.DomUtil.create("a", "", wrap);
        fsBtn.href = "#";
        fsBtn.setAttribute("role", "button");
        fsBtn.innerHTML = ICON_EXPAND;
        fsBtn.title = "Full screen map";
        L.DomEvent.disableClickPropagation(wrap);
        L.DomEvent.on(fsBtn, "click", (e) => { L.DomEvent.preventDefault(e); setFull(!isFull); });
        return wrap;
      },
    });
    map.addControl(new Ctl());
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && isFull) setFull(false); });
  }

  function mapMessage(text) {
    const mapEl = $("map");
    let msg = mapEl.querySelector(".map-msg");
    if (!text) { if (msg) msg.remove(); return; }
    if (!msg) {
      msg = document.createElement("div");
      msg.className = "map-msg map-empty";
      msg.style.cssText = "position:absolute;inset:0;z-index:500;background:var(--track);padding:20px;text-align:center";
      mapEl.appendChild(msg);
    }
    msg.textContent = text;
  }

  let currentRun = null;

  // "1/2" next to the run name when the run's day had more than one run (counted in time order).
  const sameDay = (run) => {
    const d0 = startOfDay(run.date), d1 = addDays(d0, 1);
    return RUNS.filter((r) => r.date >= d0 && r.date < d1).sort((a, b) => a.date - b.date);
  };
  function showDayPos(run) {
    const day = sameDay(run), el = $("day-pos");
    el.hidden = day.length < 2;
    if (day.length < 2) return;
    const i = day.indexOf(run);
    el.textContent = `${i + 1}/${day.length}`;
    el.title = `Run ${i + 1} of ${day.length} that day · tap for the next`;
    el.onclick = () => { const next = day[(i + 1) % day.length]; showRun(next, next === RUNS[0]); };
  }

  // Weather from Garmin (a nearby station at the start time). Garmin gives °F and knots; kilom shows °C and km/h.
  function showWeather(wx) {
    const ok = !!(wx && wx.temp != null);
    document.querySelectorAll("#run-stats .wx-cell").forEach((el) => (el.hidden = !ok));
    $("run-stats").classList.toggle("with-wx", ok);
    if (!ok) return;
    $("latest-temp").textContent = Math.round(((wx.temp - 32) * 5) / 9);
    const feels = wx.feels != null ? Math.round(((wx.feels - 32) * 5) / 9) : null;
    $("latest-temp-label").textContent = feels != null && feels !== Math.round(((wx.temp - 32) * 5) / 9) ? `Temp · feels ${feels}°` : "Temperature";
    $("latest-wind").textContent = wx.wind != null ? Math.round(wx.wind * 1.852) : "—";   // Garmin gives knots
    const dir = $("latest-wind-dir");
    if (wx.deg != null && wx.wind) {
      // arrow points the way the wind is blowing (it comes FROM the compass direction shown)
      dir.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" style="transform:rotate(${(wx.deg + 180) % 360}deg)" aria-hidden="true"><path d="M12 3v16M6 13l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" transform="rotate(180 12 12)"/></svg>${wx.dir || ""}`;
      dir.title = `From the ${wx.dir || wx.deg + "°"}`;
    } else dir.textContent = wx.wind === 0 ? "calm" : "";
  }

  // Runs without a route hide the map card; the run card then spans the row.
  function setMapShown(on) {
    const card = document.querySelector(".map-card");
    if (card.hidden === !on) return;
    card.hidden = !on;
    document.querySelector(".latest").classList.toggle("wide", !on);
    if (on && map) map.invalidateSize();
  }

  async function showRun(run, isLatest) {
    if (currentRun !== run) { closeRename(); renameMsg(""); graphPin = graphSel = null; G = null; clearMapMarks(); }
    currentRun = run;
    selectedId = run.id;
    $("latest-label").textContent = isLatest ? "Latest run" : "Selected run";
    $("latest-name").textContent = run.name;
    showDayPos(run);
    $("latest-date").textContent = fmtDate(run.date, run.date.getFullYear() !== new Date().getFullYear());
    $("latest-km").textContent = fmtKm(run.km, 2);
    $("latest-pace").textContent = fmtPace(run.secs, run.km);
    $("latest-hr").textContent = run.hr ?? "—";
    $("latest-time").textContent = fmtDur(run.secs);
    showWeather(null);                         // filled in once the run's details load
    $("back-latest").hidden = isLatest;
    markWeekDay();
    document.querySelectorAll(".recent li").forEach((li) => li.classList.toggle("sel", +li.dataset.id === run.id && !isLatest));

    if (routeLayer) { routeLayer.remove(); routeLayer = null; }
    const indoor = /treadmill|indoor|virtual/.test(run.type || "");
    if (indoor) setMapShown(false);                       // known straight away: no route to show
    mapMessage(run.d && !indoor ? "Loading…" : "");
    if (!lapsOpen()) $("laps-btn").disabled = !run.d;
    if (!graphOpen()) $("graph-btn").disabled = !run.d;
    if (lapsOpen()) renderLaps(null, run);

    const detail = await loadDetail(run);
    if (currentRun !== run) return;            // another run was picked meanwhile
    showWeather(detail && detail.wx);
    $("laps-btn").disabled = !detail || !detail.laps;
    $("graph-btn").disabled = !(detail && detail.s && detail.s.d && detail.s.d.length > 1);
    if (lapsOpen()) renderLaps(detail, run);
    currentDetail = detail;
    if (graphOpen()) refreshGraph(detail, run);

    if (!run.d) { setMapShown(!indoor); mapMessage("This run's map and laps haven't synced yet — older runs are added a few at a time."); return; }
    if (!detail || !detail.route || !window.L) { setMapShown(false); return; }   // treadmill / indoor: no map card
    setMapShown(true);
    mapMessage("");
    routeLayer = L.polyline(decodePolyline(detail.route), {
      color: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#fc4c02",
      weight: 4, opacity: 0.95, lineJoin: "round",
    }).addTo(map);
    map.invalidateSize();
    map.fitBounds(routeLayer.getBounds(), { padding: [22, 22] });
    routePts = null;                                  // recomputed on demand for graph ↔ map links
    drawMapMarks();
  }

  // ---------- graph: HR, pace and elevation over distance ----------
  // Built from the same saved series as Auto Laps (no extra sync). Three stacked strips share the
  // distance axis; tap/click pins a marker that stays (with a dot on the map) until tapped away.
  // graphPin: pinned distance (m). graphSel: selected stretch {a, b, lap?} — dragged on the graph or a lap row tapped.
  let G = null, currentDetail = null, graphPin = null, graphSel = null, routePts = null;
  let mapDot = null, mapLap = null, mapEnds = [];
  const graphOpen = () => !$("graph-card").hidden;
  let graphAvg = (() => { try { return localStorage.getItem("graph-avg") === "1"; } catch (_) { return false; } })();
  let graphOn = (() => { try { return (localStorage.getItem("graph-metrics") || "hr,pace,ele").split(","); } catch (_) { return ["hr", "pace", "ele"]; } })();
  const METRICS = {
    hr: { label: "HR", unit: "bpm", fmt: (v) => Math.round(v) },
    pace: { label: "Pace", unit: "/km", fmt: (v) => fmtPace(v, 1), invert: true },
    ele: { label: "Elevation", unit: "m", fmt: (v) => Math.round(v), area: true },
  };

  function prepGraph(detail, run) {
    if (!detail || !detail.s || !detail.s.d || detail.s.d.length < 2) return null;
    const { scale, tscale } = runScales(detail, run);
    const { D, T, H, E } = decodeSeries(detail.s, scale, tscale);
    const n = D.length;
    // pace: averaged over ~45 s centred on each point, then a short median filter to drop single-point
    // spikes (junction stops, GPS wobble) — close to how Garmin's own pace chart looks; stops are left blank
    const raw = new Array(n).fill(null);
    for (let i = 0, a = 0, b = 0; i < n; i++) {
      while (a < i && T[i] - T[a] > 22) a++;
      while (b < n - 1 && T[b + 1] - T[i] <= 22) b++;
      const dd = D[b] - D[a], dt = T[b] - T[a];
      if (dd >= 30 && dt > 0) { const p = (dt / dd) * 1000; if (p >= 120 && p <= 900) raw[i] = p; }
    }
    const P = raw.map((v, i) => {
      if (v == null) return null;
      const w = raw.slice(Math.max(0, i - 3), i + 4).filter((x) => x != null).sort((x, y) => x - y);
      return w[w.length >> 1];
    });
    const Hc = H ? H.map((v) => (v ? v : null)) : null;
    const has = { hr: !!(Hc && Hc.some((v) => v)), pace: P.some((v) => v != null), ele: !!(E && E.some((v) => v != null)) };
    // drawn lines: pace and elevation get a gentle Gaussian smooth over distance (pace's median filter leaves
    // flat steps, and elevation is saved in whole metres). Figures for stretches still use the raw values.
    const Ps = smoothBy(D, P, 45), Es = E ? smoothBy(D, E, 35) : null;
    // whole-run averages for the Avg lines: HR and pace match the run card; elevation is the distance-weighted mean
    let es = 0, ed = 0, hs = 0, ht = 0;
    for (let i = 1; i < n; i++) {
      const dd = D[i] - D[i - 1], dt = T[i] - T[i - 1];
      if (E && E[i] != null && E[i - 1] != null) { es += (E[i] + E[i - 1]) / 2 * dd; ed += dd; }
      if (Hc && Hc[i]) { hs += Hc[i] * dt; ht += dt; }
    }
    const avg = {
      hr: run && run.hr ? run.hr : ht ? hs / ht : null,
      pace: run && run.secs && run.km ? run.secs / run.km : null,
      ele: ed ? es / ed : null,
    };
    return { D, T, P, Ps, H: Hc, E, Es, has, avg, total: D[n - 1], laps: lapRanges(detail, run) };
  }

  // width of a piece of text in a given CSS font (for sizing the graph's label margin)
  const textWidth = (font) => { const c = (textWidth.c ||= document.createElement("canvas").getContext("2d")); c.font = font; return (t) => c.measureText(t).width; };

  // Gaussian smooth of arr over distance D (sigma in metres); never bridges a gap (null) in the data
  function smoothBy(D, arr, sigma) {
    const n = arr.length, out = new Array(n).fill(null), reach = 3 * sigma, k2 = 2 * sigma * sigma;
    for (let i = 0; i < n; i++) {
      if (arr[i] == null) continue;
      let sw = 1, sv = arr[i];
      for (let j = i - 1; j >= 0 && arr[j] != null && D[i] - D[j] <= reach; j--) { const w = Math.exp(-((D[i] - D[j]) ** 2) / k2); sw += w; sv += w * arr[j]; }
      for (let j = i + 1; j < n && arr[j] != null && D[j] - D[i] <= reach; j++) { const w = Math.exp(-((D[j] - D[i]) ** 2) / k2); sw += w; sv += w * arr[j]; }
      out[i] = sv / sw;
    }
    return out;
  }

  const pct = (arr, q) => { const a = arr.filter((v) => v != null).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.max(0, Math.round(q * (a.length - 1))))] : null; };
  const idxAt = (D, x) => { let lo = 0, hi = D.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (D[m] <= x) lo = m; else hi = m; } return x - D[lo] < D[hi] - x ? lo : hi; };
  const valAt = (arr, i) => { if (!arr) return null; for (let k = 0; k < 6; k++) { if (arr[i - k] != null) return arr[i - k]; if (arr[i + k] != null) return arr[i + k]; } return null; };

  function refreshGraph(detail, run) {
    if (!graphOpen() || !run) return;
    G = prepGraph(detail, run);
    renderGraph();
    drawMapMarks();
  }

  function renderGraph() {
    const wrap = $("graph-wrap");
    const ab = $("graph-avg");
    ab.disabled = !G; ab.classList.toggle("on", !!G && graphAvg); ab.setAttribute("aria-pressed", graphAvg);
    document.querySelectorAll("#graph-toggles button[data-m]").forEach((b) => {
      const m = b.dataset.m;
      b.disabled = !G || !G.has[m];
      b.classList.toggle("on", !!G && G.has[m] && graphOn.includes(m));
    });
    if (!G) { wrap.innerHTML = `<div class="laps-note">${currentRun && currentRun.d ? "Loading…" : "No detailed data for this run."}</div>`; $("graph-readout").innerHTML = ""; return; }
    const shown = ["hr", "pace", "ele"].filter((m) => G.has[m] && graphOn.includes(m));
    const W = Math.max(260, wrap.clientWidth);
    const wide = innerWidth >= 720;
    // value ranges first, so the left margin is only as wide as the longest y-axis label
    const ranges = {};
    shown.forEach((m) => {
      const arr = m === "hr" ? G.H : m === "pace" ? G.Ps : G.Es;
      let lo = pct(arr, m === "pace" ? 0.03 : 0), hi = pct(arr, m === "pace" ? 0.97 : 1);
      const padv = Math.max((hi - lo) * 0.1, m === "ele" ? 3 : m === "pace" ? 5 : 2);
      ranges[m] = { arr, lo: lo - padv, hi: hi + padv };
    });
    const tw = textWidth("11px " + getComputedStyle(wrap).fontFamily);
    const labW = Math.max(0, ...shown.flatMap((m) => [METRICS[m].fmt(ranges[m].lo), METRICS[m].fmt(ranges[m].hi)].map((t) => tw(String(t)))));
    const SH = wide ? 120 : 92, GAP = 14, AX = 22, PL = Math.ceil(labW) + 6, PR = 8;
    const H = shown.length * SH + Math.max(0, shown.length - 1) * GAP + AX;
    const X = (d) => PL + (d / G.total) * (W - PL - PR);
    let svg = "";
    // lap shading (alternate laps) and boundaries
    shown.forEach((m, k) => {
      const top = k * (SH + GAP);
      G.laps.forEach(([a, b], i) => { if (i % 2) svg += `<rect class="g-lapbg" x="${X(a)}" y="${top}" width="${X(b) - X(a)}" height="${SH}"/>`; });
      if (G.laps.length > 1) G.laps.slice(1).forEach(([a]) => { svg += `<line class="g-lapline" x1="${X(a)}" x2="${X(a)}" y1="${top}" y2="${top + SH}"/>`; });
    });
    const scales = {};
    let avgSvg = "", nameSvg = "";
    shown.forEach((m, k) => {
      const { arr, lo, hi } = ranges[m];
      const top = k * (SH + GAP);
      const Y = (v) => { const f = (Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo); return METRICS[m].invert ? top + f * SH : top + SH - f * SH; };
      scales[m] = { Y, arr };
      let d = "", pen = false, first = null, last = null;
      for (let i = 0; i < G.D.length; i++) {
        const v = arr[i];
        if (v == null) { pen = false; continue; }
        const x = X(G.D[i]).toFixed(1), y = Y(v).toFixed(1);
        d += (pen ? "L" : "M") + x + " " + y; pen = true;
        if (first == null) first = x; last = x;
      }
      if (METRICS[m].area && d) svg += `<path class="g-area" d="${d}L${last} ${top + SH}L${first} ${top + SH}Z"/>`;
      svg += `<path class="g-line" d="${d}"/>`;
      svg += `<line class="g-base" x1="${PL}" x2="${W - PR}" y1="${top + SH}" y2="${top + SH}"/>`;
      const f = METRICS[m].fmt;
      const topV = METRICS[m].invert ? lo : hi, botV = METRICS[m].invert ? hi : lo;
      nameSvg += `<text class="g-name" x="${PL + 6}" y="${top + 10}">${METRICS[m].label}</text>`;
      svg += `<text class="g-tick" x="0" y="${top + 10}">${f(topV)}</text>`;
      svg += `<text class="g-tick" x="0" y="${top + SH}">${f(botV)}</text>`;
      if (graphAvg && G.avg[m] != null) {
        const ya = Y(G.avg[m]).toFixed(1), below = ya - top < 26;   // label goes under the line near the strip top
        avgSvg += `<line class="g-avg" x1="${PL}" x2="${W - PR}" y1="${ya}" y2="${ya}"/>`;
        avgSvg += `<text class="g-avgtxt" x="${W - PR - 4}" y="${below ? +ya + 12 : ya - 4}" text-anchor="end">avg ${f(G.avg[m])}</text>`;
      }
    });
    svg += `<g id="g-sel"></g>`;                     // selected stretch: a see-through tint over the strips
    svg += avgSvg + nameSvg;                         // average lines sit above the tint so a selection never hides them
    // distance axis
    const km = G.total / 1000, steps = [0.5, 1, 2, 5, 10, 20];
    const step = steps.find((s) => km / s <= (wide ? 12 : 6)) || 50;
    const yAx = H - 6;
    for (let t = 0; t <= km + 1e-6; t += step) svg += `<text class="g-tick" x="${X(t * 1000) > W - 22 ? W : X(t * 1000)}" y="${yAx}" text-anchor="${t === 0 ? "start" : X(t * 1000) > W - 22 ? "end" : "middle"}">${t === 0 ? "0" : (step < 1 ? t.toFixed(1) : t)}${t === 0 ? "" : " km"}</text>`;
    svg += `<g id="g-marker"></g><rect id="g-hit" x="${PL}" y="0" width="${W - PL - PR}" height="${H - AX}" fill="transparent"/>`;
    wrap.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Heart rate, pace and elevation over distance">${svg}</svg>`;
    G.view = { X, scales, shown, SH, GAP, PL, PR, W, H, AX };
    wireGraphPointer();
    drawMarker();
  }

  // Figures for a stretch of the run: distance, time, average pace, time-weighted average HR, climb/descent.
  function stretchStats(a, b) {
    // exact distance and interpolated time at both ends (same method as Auto Laps), so a lap matches its table row
    const { D, T } = G;
    const at = (x) => {
      let lo = 0, hi = D.length - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (D[m] <= x) lo = m; else hi = m; }
      const f = D[hi] > D[lo] ? Math.min(1, Math.max(0, (x - D[lo]) / (D[hi] - D[lo]))) : 0;
      return T[lo] + (T[hi] - T[lo]) * f;
    };
    a = Math.max(0, a); b = Math.min(G.total, b);
    const dist = b - a, secs = at(b) - at(a);
    let hs = 0, ht = 0, up = 0, down = 0, ref = null;
    for (let j = 1; j < D.length; j++) {
      if (D[j] <= a) continue;
      if (D[j - 1] >= b) break;
      const dt = T[j] - T[j - 1];
      if (G.H && G.H[j]) { hs += G.H[j] * dt; ht += dt; }
      const e = G.E && D[j] <= b ? G.E[j] : null;
      if (e == null) continue;
      if (ref == null) { ref = e; continue; }
      if (e - ref >= 2) { up += e - ref; ref = e; } else if (ref - e >= 2) { down += ref - e; ref = e; }
    }
    return { dist, secs, hr: ht ? Math.round(hs / ht) : null, up: G.has.ele ? Math.round(up) : null, down: G.has.ele ? Math.round(down) : null };
  }

  function drawMarker() {
    const g = $("g-marker"), gs = $("g-sel"), ro = $("graph-readout");
    if (!G || !G.view) return;
    const { X, scales, shown, SH, GAP, H, AX } = G.view;
    // selected stretch: shaded on every strip
    // one block from the top strip to the bottom one, gaps included, so it reads as a single fill
    if (gs) gs.innerHTML = graphSel ? `<rect class="g-lapsel" x="${X(graphSel.a)}" y="0" width="${Math.max(1, X(graphSel.b) - X(graphSel.a))}" height="${shown.length * SH + (shown.length - 1) * GAP}"/>` : "";
    let m = "", text = "";
    const markAt = (d, tag) => {                           // marker line + a dot on each strip, as for a single pin
      const i = idxAt(G.D, d), px = X(G.D[i]);
      let out = `<line class="g-cursor" x1="${px}" x2="${px}" y1="0" y2="${H - AX}"/>`;
      shown.forEach((k) => { const v = valAt(scales[k].arr, i); if (v != null) out += `<circle class="g-dot" data-m="${tag}" cx="${px}" cy="${scales[k].Y(v)}" r="4"/>`; });
      return out;
    };
    if (graphSel) {
      m = markAt(graphSel.a, "a") + markAt(graphSel.b, "b");
      const st = stretchStats(graphSel.a, graphSel.b);
      const parts = [`<b>${graphSel.lap != null ? `${graphSel.name || "Lap"} ${graphSel.lap + 1} · ` : ""}${(graphSel.a / 1000).toFixed(2)}–${(graphSel.b / 1000).toFixed(2)} km</b>`,
        `${(st.dist / 1000).toFixed(2)} km`, fmtDur(st.secs), `${fmtPace(st.secs, st.dist / 1000)} /km`];
      if (st.hr) parts.push(`${st.hr} bpm`);
      if (st.up != null) parts.push(`↑${st.up} m ↓${st.down} m`);
      text = parts.join(" · ");
    } else if (graphPin != null) {
      const i = idxAt(G.D, graphPin);
      m = markAt(graphPin, "pin");
      const parts = [`<b>${(G.D[i] / 1000).toFixed(2)} km</b>`, fmtDur(G.T[i])];
      ["hr", "pace", "ele"].forEach((k) => {
        if (!G.has[k]) return;
        const v = valAt(k === "hr" ? G.H : k === "pace" ? G.Ps : G.Es, i);
        if (v != null) parts.push(`${METRICS[k].fmt(v)} ${METRICS[k].unit}`);
      });
      text = parts.join(" · ");
    }
    if (g) g.innerHTML = m;
    ro.innerHTML = text ? `<span>${text}</span><button class="link g-clear" aria-label="Clear">Clear</button>` : "";
    const c = ro.querySelector(".g-clear");
    if (c) c.onclick = () => { graphPin = null; graphSel = null; markLapRows(); drawMarker(); drawMapMarks(); };
  }

  function wireGraphPointer() {
    const hit = $("g-hit");
    if (!hit) return;
    const toD = (e) => {
      const r = hit.getBoundingClientRect();
      return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * G.total;
    };
    let down = null;                                  // { d, x } where the press started
    // a press on (or close to) a marker dot grabs that marker: the pin moves, a selection end resizes
    const grabAt = (e) => {
      const reach = e.pointerType === "mouse" ? 10 : 22;
      let best = null, bestD = reach;
      document.querySelectorAll("#g-marker .g-dot").forEach((c) => {
        const r = c.getBoundingClientRect();
        const dist = Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
        if (dist <= bestD) { bestD = dist; best = c.dataset.m; }
      });
      return best;
    };
    let mapQueued = false;
    const mapSoon = () => { if (mapQueued) return; mapQueued = true; requestAnimationFrame(() => { mapQueued = false; drawMapMarks(); }); };
    hit.addEventListener("pointerdown", (e) => {
      const g = grabAt(e);
      down = { d: toD(e), x: e.clientX, sel: false, grab: g, fixed: g === "a" ? graphSel.b : g === "b" ? graphSel.a : null };
      try { hit.setPointerCapture(e.pointerId); } catch (_) {}
    });
    hit.addEventListener("pointermove", (e) => {
      if (!down) { hit.style.cursor = e.pointerType === "mouse" && grabAt(e) ? "ew-resize" : ""; return; }
      if (down.grab) {                                 // moving a grabbed marker
        if (!down.sel && Math.abs(e.clientX - down.x) < 3) return;
        down.sel = true;
        const d = toD(e);
        if (down.grab === "pin") graphPin = d;
        else { graphSel = { a: Math.min(down.fixed, d), b: Math.max(down.fixed, d) }; markLapRows(); }
        drawMarker(); mapSoon();
        return;
      }
      if (!down.sel && Math.abs(e.clientX - down.x) < 8) return;   // small wobble is still a tap
      down.sel = true;
      const d = toD(e);
      graphSel = { a: Math.min(down.d, d), b: Math.max(down.d, d) };
      graphPin = null;
      markLapRows();
      drawMarker();
    });
    const end = (e) => {
      if (!down) return;
      if (down.grab && down.sel) {                     // finished moving a marker
        if (graphSel && graphSel.b - graphSel.a < 20) graphSel = null;
      } else if (down.grab === "pin") { /* tapped the pin itself: leave it where it is */ }
      else if (!down.sel) { graphPin = down.d; graphSel = null; markLapRows(); }
      else if (graphSel && graphSel.b - graphSel.a < 20) graphSel = null;   // too short to mean anything
      down = null;
      drawMarker(); drawMapMarks();
    };
    hit.addEventListener("pointerup", end);
    hit.addEventListener("pointercancel", () => { down = null; });
  }

  // ---- graph ↔ map: positions along the route by distance ----
  // The saved route leaves out the first/last few hundred metres (privacy), so it's mapped onto the middle of the run.
  function routeIndex() {
    if (routePts || !routeLayer || !G) return routePts;
    const pts = routeLayer.getLatLngs();
    if (pts.length < 2) return null;
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + pts[i - 1].distanceTo(pts[i]));
    const len = cum[cum.length - 1];
    const trim = Math.max(0, (G.total - len) / 2);
    routePts = { pts, cum, len, trim };
    return routePts;
  }
  function routeAt(d) {
    const R = routeIndex(); if (!R) return null;
    const x = d - R.trim; if (x < 0 || x > R.len) return null;
    let lo = 0, hi = R.cum.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (R.cum[m] <= x) lo = m; else hi = m; }
    const f = R.cum[hi] > R.cum[lo] ? (x - R.cum[lo]) / (R.cum[hi] - R.cum[lo]) : 0;
    const a = R.pts[lo], b = R.pts[hi];
    return L.latLng(a.lat + (b.lat - a.lat) * f, a.lng + (b.lng - a.lng) * f);
  }
  function routeSlice(a, b) {
    const R = routeIndex(); if (!R) return null;
    const out = [];
    const s = routeAt(Math.max(a, R.trim)), e = routeAt(Math.min(b, R.trim + R.len));
    if (s) out.push(s);
    R.pts.forEach((p, i) => { const d = R.cum[i] + R.trim; if (d > a && d < b) out.push(p); });
    if (e) out.push(e);
    return out.length > 1 ? out : null;
  }
  function clearMapMarks() {
    if (mapDot) { mapDot.remove(); mapDot = null; }
    if (mapLap) { mapLap.remove(); mapLap = null; }
    mapEnds.forEach((m) => m.remove()); mapEnds = [];
    if (routeLayer) routeLayer.setStyle({ opacity: 0.95 });
  }
  function drawMapMarks() {
    clearMapMarks();
    if (!G || !routeLayer || !window.L || !graphOpen()) return;
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
    if (graphSel) {
      const seg = routeSlice(graphSel.a, graphSel.b);
      if (seg) {
        routeLayer.setStyle({ opacity: 0.35 });
        mapLap = L.polyline(seg, { color: accent, weight: 6, opacity: 1 }).addTo(map);
        mapEnds = [seg[0], seg[seg.length - 1]].map((ll) => L.circleMarker(ll, { radius: 6, color: accent, weight: 3, fillColor: "#fff", fillOpacity: 1 }).addTo(map));
      }
    }
    const x = graphSel ? null : graphPin;
    if (x != null) {
      const ll = routeAt(G.D[idxAt(G.D, x)]);
      if (ll) mapDot = L.circleMarker(ll, { radius: 7, color: accent, weight: 3, fillColor: "#fff", fillOpacity: 1 }).addTo(map);
    }
  }

  function setGraph(open) {
    $("graph-card").hidden = !open;
    $("graph-btn").setAttribute("aria-expanded", open);
    if (!open) { graphPin = null; clearMapMarks(); return; }
    if (currentRun) {
      G = null; renderGraph();
      loadDetail(currentRun).then((d) => { currentDetail = d; refreshGraph(d, currentRun); });
      $("graph-card").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  // ---------- rename (sends the new name to Garmin via a GitHub Actions run) ----------
  const LS = {
    get: (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (_) {} },
    del: (k) => { try { localStorage.removeItem(k); } catch (_) {} },
  };
  const repoInfo = () => {
    const m = location.hostname.match(/^([^.]+)\.github\.io$/);
    const repo = location.pathname.split("/").filter(Boolean)[0];
    if (m && repo) return { owner: m[1], repo };
    const o = LS.get("gh-repo");                        // for testing off GitHub Pages: "owner/repo"
    return o ? { owner: o.split("/")[0], repo: o.split("/")[1] } : null;
  };
  const pendingRenames = () => { try { return JSON.parse(LS.get("pending-renames") || "{}"); } catch (_) { return {}; } };
  const savePending = (p) => LS.set("pending-renames", JSON.stringify(p));

  // Until the sync finishes, show names saved on this device; drop them once the data catches up.
  function applyPendingRenames() {
    const p = pendingRenames(), now = Date.now();
    for (const [id, v] of Object.entries(p)) {
      const run = RUNS.find((r) => r.id === +id);
      if (!run || run.name === v.name || now - v.at > 20 * 60000) delete p[id];
      else run.name = v.name;
    }
    savePending(p);
  }

  function renameMsg(text, err) {
    const m = $("rename-msg");
    m.hidden = !text; m.textContent = text || ""; m.classList.toggle("err", !!err);
  }
  function closeRename() {
    $("rename-form").hidden = true; $("token-form").hidden = true;
    $("rename-btn").hidden = false; document.querySelector(".name-row").hidden = false;
  }

  function openRename() {
    renameMsg("");
    if (currentRun && currentRun.demo) { renameMsg("Demo runs can't be renamed."); return; }
    if (!repoInfo()) { renameMsg("Renaming works on your GitHub Pages address.", true); return; }
    $("rename-btn").hidden = true;
    if (!LS.get("gh-token")) {
      $("token-form").hidden = false; $("token-input").value = ""; $("token-input").focus();
      return;
    }
    $("rename-form").hidden = false;
    document.querySelector(".name-row").hidden = true;      // the input takes the title's place
    const inp = $("rename-input");
    inp.value = currentRun.name; inp.focus(); inp.select();
  }

  async function gh(path, opts = {}) {
    const { owner, repo } = repoInfo();
    return fetch(`https://api.github.com/repos/${owner}/${repo}${path}`, {
      ...opts,
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${LS.get("gh-token")}`, "X-GitHub-Api-Version": "2022-11-28", ...(opts.headers || {}) },
    });
  }

  async function saveToken(e) {
    e.preventDefault();
    const t = $("token-input").value.trim();
    if (!t) return;
    LS.set("gh-token", t);
    renameMsg("Checking token…");
    let ok = false;
    try { ok = (await gh("/actions/workflows/update.yml")).ok; } catch (_) {}
    if (!ok) { LS.del("gh-token"); renameMsg("GitHub didn't accept that token. Check it has Actions: Read and write access to this repository.", true); return; }
    renameMsg("");
    $("token-form").hidden = true;
    openRename();
  }

  async function saveRename(e) {
    e.preventDefault();
    const run = currentRun;
    const name = $("rename-input").value.replace(/\s+/g, " ").trim();
    if (!name || name === run.name) { closeRename(); return; }
    renameMsg("Saving…");
    let res;
    try {
      res = await gh("/actions/workflows/update.yml/dispatches", {
        method: "POST",
        body: JSON.stringify({ ref: "main", inputs: { rename_id: String(run.id), rename_name: name } }),
      });
    } catch (_) { renameMsg("Couldn't reach GitHub. Check your connection and try again.", true); return; }
    if (res.status === 401 || res.status === 403) { renameMsg("GitHub refused the token (it may have expired). Tap Forget token and add a new one.", true); return; }
    if (!res.ok) { renameMsg(`GitHub returned an error (${res.status}). Try again in a minute.`, true); return; }

    run.name = name;
    const p = pendingRenames(); p[run.id] = { name, at: Date.now() }; savePending(p);
    $("latest-name").textContent = name;
    if (lapsOpen()) $("laps-title").textContent = $("laps-title").textContent.replace(/[^·]*$/, " " + name);
    document.querySelectorAll(`#recent li[data-id="${run.id}"] .r-name`).forEach((el) => (el.textContent = name));
    closeRename();
    renameMsg("Renamed. Updating Garmin Connect, which takes about a minute.");
    setTimeout(() => { if (currentRun === run) renameMsg(""); }, 6000);
  }

  // ---------- laps ----------
  const lapsOpen = () => !$("laps-card").hidden;

  function setLaps(open) {
    $("laps-card").hidden = !open;
    $("laps-btn").setAttribute("aria-expanded", open);
    if (open && currentRun) {
      renderLaps(null, currentRun);
      loadDetail(currentRun).then((d) => { if (lapsOpen()) renderLaps(d, currentRun); });
      $("laps-card").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  // Auto Laps: split the run every N metres using the distance/time/HR/elevation series.
  let lapsMode = "watch";
  // Interval runs: Garmin's grouping of the laps into work / rest / warm-up / cool-down, shown as a filter
  const IVL_KINDS = [["work", "Work"], ["rest", "Rest"], ["warm", "Warm-up"], ["cool", "Cool-down"]];
  let ivlFilter = (() => { try { return localStorage.getItem("ivl-filter") || "laps"; } catch (_) { return "laps"; } })();
  let lapRowRanges = null;                                // start/end metres of each row when the table isn't plain laps
  let timeMode = "cum";                                   // Time column: "cum" (elapsed) or "lap" (each lap's own time)
  try { timeMode = localStorage.getItem("lap-time-mode") === "lap" ? "lap" : "cum"; } catch (_) {}
  const timeToggle = (n) => n < 2 ? "" : `
    <div class="seg time-seg" role="tablist" aria-label="Time column">
      <button data-t="cum" class="${timeMode === "cum" ? "on" : ""}">Cumulative</button>
      <button data-t="lap" class="${timeMode === "lap" ? "on" : ""}">Lap time</button>
    </div>`;
  const wireTimeToggle = (body, redraw) => body.querySelectorAll(".time-seg button").forEach((b) => b.onclick = () => {
    timeMode = b.dataset.t;
    try { localStorage.setItem("lap-time-mode", timeMode); } catch (_) {}
    redraw();
  });
  let autoSplit = 1000;
  try { autoSplit = +localStorage.getItem("auto-split") || 1000; } catch (_) {}
  const SPLITS = [[400, "400 m"], [500, "0.5 km"], [1000, "1 km"], [1609.34, "1 mi"], [2000, "2 km"], [5000, "5 km"]];

  function decodeSeries(sr, scale = 1, tscale = 1) {
    const n = sr.d.length, D = new Array(n), T = new Array(n);
    let d = 0, t = 0;
    for (let i = 0; i < n; i++) { d += sr.d[i]; t += sr.t[i]; D[i] = d * scale; T[i] = t * tscale; }
    return { D, T, H: sr.hr || null, E: sr.e || null };
  }

  function autoLaps(sr, split, scale = 1, tscale = 1) {
    const { D, T, H, E } = decodeSeries(sr, scale, tscale);
    const total = D[D.length - 1];
    const at = (x, arr) => {                       // value of arr at distance x (linear interpolation)
      let lo = 0, hi = D.length - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (D[mid] <= x) lo = mid; else hi = mid; }
      const span = D[hi] - D[lo];
      const f = span > 0 ? Math.min(1, Math.max(0, (x - D[lo]) / span)) : 0;
      const a = arr[lo], b = arr[hi];
      if (a == null || b == null) return a ?? b;
      return a + (b - a) * f;
    };
    // Ascent/descent: count a climb or drop once it exceeds 2 m from the last turning point.
    // Checked against Garmin's lap figures on 633 runs: median difference about 2 m.
    const UP = new Array(D.length).fill(0), DOWN = new Array(D.length).fill(0);
    if (E) {
      let ref = null;
      for (let j = 0; j < D.length; j++) {
        const e = E[j];
        if (e == null) continue;
        if (ref == null) { ref = e; continue; }
        if (e - ref >= 2) { UP[j] = e - ref; ref = e; }
        else if (ref - e >= 2) { DOWN[j] = ref - e; ref = e; }
      }
    }
    const laps = [];
    for (let k = 0, a = 0; a < total - 10; k++, a = k * split) {
      let b = Math.min(a + split, total);
      if (total - b < 10) b = total;                     // fold a final scrap (<10 m, often standing still) into this lap
      const secs = at(b, T) - at(a, T);
      let hrSum = 0, hrT = 0, maxHr = null, minE = null, maxE = null, gain = 0, loss = 0;
      if (E) for (const v of [at(a, E), at(b, E)]) if (v != null) { minE = Math.min(minE ?? v, v); maxE = Math.max(maxE ?? v, v); }
      for (let j = 1; j < D.length; j++) {
        if (D[j] <= a) continue;
        if (D[j - 1] >= b) break;
        const dt = T[j] - T[j - 1];
        if (H && H[j]) { hrSum += H[j] * dt; hrT += dt; maxHr = Math.max(maxHr ?? 0, H[j]); }
        if (E && E[j] != null && D[j] <= b) { minE = Math.min(minE ?? E[j], E[j]); maxE = Math.max(maxE ?? E[j], E[j]); }
        if (D[j] <= b) { gain += UP[j]; loss += DOWN[j]; }
      }
      laps.push({
        n: k + 1, km: (b - a) / 1000, secs,
        hr: hrT ? Math.round(hrSum / hrT) : null, maxHr,
        minEle: minE == null ? null : Math.round(minE), maxEle: maxE == null ? null : Math.round(maxE),
        gain: E ? Math.round(gain) : null, loss: E ? Math.round(loss) : null,
      });
    }
    return laps;
  }

  // partialLast: Auto Laps' leftover final split when it's under 200 m, too short to compare fairly.
  // Every watch lap counts, however short — interval reps are often the fastest laps.
  function lapsTable(laps, partialLast = false, run = null, noFast = false) {
    const paces = laps.map((l) => (l.km > 0.02 && l.secs > 0 ? l.secs / l.km : null));
    const proper = (i) => !(partialLast && i === laps.length - 1);
    const full = paces.filter((p, i) => p && proper(i));
    const valid = full.length ? full : paces.filter((p) => p);
    const fastest = Math.min(...valid);
    const anyEle = laps.some((l) => l.gain != null || l.loss != null);
    const cum = [];                                       // Time column: elapsed time at the end of each lap
    laps.reduce((t, l, i) => (cum[i] = t + l.secs), 0);
    const dash = "—";
    const hd = (long, short) => `<span class="hl">${long}</span><span class="hs">${short}</span>`;
    const m = (v) => (v == null ? dash : `${v}<span class="u">m</span>`);
    return `
      <div class="laps-wrap"><table class="laps">
        <thead><tr>
          <th>Lap</th><th>${hd("Distance", "Km")}</th><th>${timeMode === "lap" ? "Lap" : "Time"}</th><th>${hd("Avg pace", "Pace")}</th><th>${hd("Avg HR", "HR")}</th><th>${hd("Max HR", "Max")}</th>
          ${anyEle ? `<th>${hd("Ascent", "Asc")}</th><th>${hd("Descent", "Desc")}</th>` : ""}
        </tr></thead>
        <tbody>${laps.map((l, i) => {
          const p = paces[i];
          const fast = !noFast && p === fastest && laps.length > 1 && (proper(i) || !full.length);
          return `<tr class="${fast ? "fast" : ""}${graphSel && graphSel.lap === i ? " lap-sel" : ""}" data-lap="${i}">
            <td>${l.n}</td>
            <td>${fmtKm(l.km, 2)}<span class="u">km</span></td>
            <td>${fmtDur(timeMode === "lap" ? l.secs : cum[i])}</td>
            <td class="pace">${fmtPace(l.secs, l.km)}<span class="u">/km</span></td>
            <td>${l.hr ?? dash}</td>
            <td>${l.maxHr ?? dash}</td>
            ${anyEle ? `<td>${m(l.gain)}</td><td>${m(l.loss)}</td>` : ""}
          </tr>`;
        }).join("")}</tbody>
        ${laps.length > 1 ? avgRow(laps, anyEle, m, dash, run) : ""}
      </table></div>`;
  }

  // Summary row: the run's own Garmin totals (the same figures as the run card) for distance, time,
  // pace, avg HR and max HR; lap figures are only used if the run lacks them. Ascent/descent are lap totals.
  function avgRow(laps, anyEle, m, dash, run) {
    const lapKm = laps.reduce((a, l) => a + l.km, 0);
    const lapS = laps.reduce((a, l) => a + l.secs, 0);
    const totKm = run && run.km ? run.km : lapKm;
    const totS = run && run.secs ? run.secs : lapS;
    const hrL = laps.filter((l) => l.hr != null && l.secs > 0);
    const hrT = hrL.reduce((a, l) => a + l.secs, 0);
    const hr = run && run.hr ? run.hr : hrT ? Math.round(hrL.reduce((a, l) => a + l.hr * l.secs, 0) / hrT) : null;
    const maxes = laps.map((l) => l.maxHr).filter((v) => v != null);
    const maxHr = run && run.maxHr ? run.maxHr : maxes.length ? Math.max(...maxes) : null;
    const sum = (k) => { const v = laps.map((l) => l[k]).filter((x) => x != null); return v.length ? Math.round(v.reduce((a, b) => a + b, 0)) : null; };
    return `<tfoot><tr>
      <td>Summary</td>
      <td>${fmtKm(totKm, 2)}<span class="u">km</span></td>
      <td>${fmtDur(totS)}</td>
      <td class="pace">${fmtPace(totS, totKm)}<span class="u">/km</span></td>
      <td>${hr ?? dash}</td>
      <td>${maxHr ?? dash}</td>
      ${anyEle ? `<td>${m(sum("gain"))}</td><td>${m(sum("loss"))}</td>` : ""}
    </tr></tfoot>`;
  }

  // Corrections shared by Laps and Graph: scale recorded distance to the run's corrected total
  // (treadmill calibration / edits), and stretch whole-second timings to Garmin's exact total.
  function runScales(detail, run) {
    const recordedKm = detail.s && detail.s.d ? detail.s.d.reduce((a, v) => a + v, 0) / 1000
      : (detail.laps || []).reduce((a, l) => a + (l.km || 0), 0);
    const scale = recordedKm > 0.1 && run.km > 0 && Math.abs(run.km / recordedKm - 1) > 0.01 ? run.km / recordedKm : 1;
    const seriesS = detail.s && detail.s.t ? detail.s.t.reduce((a, v) => a + v, 0) : 0;
    const tscale = run.secs && seriesS && Math.abs(run.secs / seriesS - 1) < 0.02 ? run.secs / seriesS : 1;
    return { recordedKm, scale, tscale };
  }

  // Where each lap starts and ends (metres along the run), matching what the Laps card shows:
  // watch laps, or the chosen Auto Laps split.
  function lapRanges(detail, run) {
    const { scale } = runScales(detail, run);
    const series = detail.s && detail.s.d && detail.s.d.length > 1 ? detail.s : null;
    const watch = detail.laps || [];
    const total = series ? series.d.reduce((a, v) => a + v, 0) * scale : run.km * 1000;
    if (series && (lapsMode === "auto" || !watch.length)) {
      const out = [];
      for (let k = 0, a = 0; a < total - 10; k++, a = k * autoSplit) {
        let b = Math.min(a + autoSplit, total);
        if (total - b < 10) b = total;
        out.push([a, b]);
      }
      return out;
    }
    let at = 0;
    const out = watch.map((l) => { const a = at; at += l.km * 1000 * scale; return [a, at]; });
    if (out.length) out[out.length - 1][1] = Math.max(out[out.length - 1][1], total);
    return out;
  }

  // Where each interval starts and ends (metres), from its start time and length against the recorded data
  function ivlRanges(detail, run, rows) {
    const s = detail.s;
    if (!s || !s.d || s.d.length < 2) return rows.map(() => null);
    const { D, T } = decodeSeries(s, runScales(detail, run).scale, 1);
    const at = (t) => {
      if (t <= T[0]) return D[0];
      let lo = 0, hi = T.length - 1;
      if (t >= T[hi]) return D[hi];
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (T[m] <= t) lo = m; else hi = m; }
      const f = T[hi] > T[lo] ? (t - T[lo]) / (T[hi] - T[lo]) : 0;
      return D[lo] + f * (D[hi] - D[lo]);
    };
    return rows.map((v) => [at(v.t0), at(v.t0 + (v.el || v.secs))]);
  }

  function renderLaps(detail, run) {
    const body = $("laps-body");
    $("laps-title").textContent = `Laps · ${run.name}`;
    if (!detail) { body.innerHTML = `<div class="laps-note">${run.d ? "Loading…" : "Laps for this run haven't synced yet."}</div>`; return; }

    // If the run's distance was corrected after recording (treadmill calibration, or edited in
    // Garmin Connect), the recorded data and laps still hold the old distance: scale them to match.
    const { recordedKm, scale } = runScales(detail, run);
    const corrected = scale !== 1
      ? `<span class="laps-note corrected">Distances adjusted to the corrected total of ${fmtKm(run.km, 2)} km (recorded as ${fmtKm(recordedKm, 2)} km).</span>`
      : "";
    const watch = (detail.laps || []).map((l) => (scale === 1 ? l : { ...l, km: l.km * scale }));
    const series = detail.s && detail.s.d && detail.s.d.length > 1 ? detail.s : null;
    const mode = series && (lapsMode === "auto" || !watch.length) ? "auto" : "watch";

    lapRowRanges = null;
    if (mode === "watch") {
      if (!watch.length) { body.innerHTML = `<div class="laps-note">No lap data for this run.</div>`; return; }
      // interval runs get a filter: all laps, or only Garmin's work / rest / warm-up / cool-down laps
      const ivl = detail.ivl || [];
      const kinds = IVL_KINDS.filter(([k]) => ivl.some((v) => v.k === k));
      const filt = kinds.some(([k]) => k === ivlFilter) ? ivlFilter : "laps";
      const seg = kinds.length ? `<div class="seg graph-toggles ivl-seg" role="tablist" aria-label="Show laps">
          ${[["laps", "All"], ...kinds].map(([k, l]) => `<button data-k="${k}" class="${k === filt ? "on" : ""}">${l}</button>`).join("")}
        </div>` : "";
      const wireSeg = () => body.querySelectorAll(".ivl-seg button").forEach((b) => b.onclick = () => {
        ivlFilter = b.dataset.k;
        try { localStorage.setItem("ivl-filter", ivlFilter); } catch (_) {}
        graphSel = null; graphPin = null;
        renderLaps(detail, run);
      });
      if (filt !== "laps") {
        const rows = ivl.filter((v) => v.k === filt).map((v, i) => ({ ...v, n: i + 1, km: v.km * scale }));
        const name = IVL_KINDS.find(([k]) => k === filt)[1].toLowerCase();
        lapRowRanges = ivlRanges(detail, run, rows);
        body.innerHTML = seg + lapsTable(rows, false, null, filt !== "work") + `
          <div class="laps-foot">
            ${timeToggle(rows.length)}
            ${corrected}
            <span class="laps-note">${rows.length} ${name} lap${rows.length === 1 ? "" : "s"}, as Garmin grouped them${filt === "work" && rows.length > 1 ? " · fastest highlighted" : ""}${rows.length > 1 ? " · summary covers these laps only" : ""}</span>
          </div>`;
        wireSeg();
        wireTimeToggle(body, () => renderLaps(detail, run));
        afterLaps(detail, run);
        return;
      }
      body.innerHTML = seg + lapsTable(watch, false, run) + `
        <div class="laps-foot">
          ${series ? `<button class="pill" id="auto-laps-btn">Auto Laps</button>` : ""}
          ${timeToggle(watch.length)}
          ${corrected}
          <span class="laps-note">${watch.length} lap${watch.length === 1 ? "" : "s"} from your watch · fastest highlighted
          ${series ? "" : (watch.length === 1 ? "<br>Auto Laps will be available once this run's detailed data has synced." : "")}</span>
        </div>`;
      wireSeg();
      const btn = $("auto-laps-btn");
      if (btn) btn.onclick = () => { lapsMode = "auto"; graphSel = null; renderLaps(detail, run); };
      wireTimeToggle(body, () => renderLaps(detail, run));
      afterLaps(detail, run);
      return;
    }

    const { tscale } = runScales(detail, run);
    const laps = autoLaps(series, autoSplit, scale, tscale);
    // The leftover at the end counts like any lap, unless it's a scrap under 200 m (too short for a reliable pace).
    const partialLast = laps.length > 1 && laps[laps.length - 1].km < 0.2;
    const label = (SPLITS.find(([v]) => Math.abs(v - autoSplit) < 1) || [0, `${autoSplit / 1000} km`])[1];
    $("laps-title").textContent = `Auto laps · ${label} · ${run.name}`;
    body.innerHTML = `
      <div class="seg split-seg" role="tablist" aria-label="Split distance">
        ${SPLITS.map(([v, l]) => `<button data-v="${v}" class="${Math.abs(v - autoSplit) < 1 ? "on" : ""}">${l}</button>`).join("")}
      </div>
      ${lapsTable(laps, partialLast, run)}
      <div class="laps-foot">
        ${watch.length ? `<button class="link" id="watch-laps-btn">← Watch laps (${watch.length})</button>` : ""}
        ${timeToggle(laps.length)}
        ${corrected}
        <span class="laps-note">Split every ${label} from the run's recorded data · fastest highlighted</span>
      </div>`;
    body.querySelectorAll(".split-seg button").forEach((b) => b.onclick = () => {
      autoSplit = +b.dataset.v;
      graphSel = null;
      try { localStorage.setItem("auto-split", autoSplit); } catch (_) {}
      renderLaps(detail, run);
    });
    const back = $("watch-laps-btn");
    if (back) back.onclick = () => { lapsMode = "watch"; graphSel = null; renderLaps(detail, run); };
    wireTimeToggle(body, () => renderLaps(detail, run));
    afterLaps(detail, run);
  }

  const markLapRows = () => $("laps-body").querySelectorAll("tbody tr[data-lap]").forEach((r) => r.classList.toggle("lap-sel", !!graphSel && graphSel.lap === +r.dataset.lap));

  // After the Laps table is drawn: tap a row to highlight that lap on the graph and map; keep the graph's lap lines in step.
  function afterLaps(detail, run) {
    $("laps-body").querySelectorAll("tbody tr[data-lap]").forEach((tr) => tr.addEventListener("click", () => {
      const i = +tr.dataset.lap;
      const R = (lapRowRanges || lapRanges(detail, run))[i];
      const kind = lapRowRanges && IVL_KINDS.find(([k]) => k === ivlFilter);
      graphSel = graphSel && graphSel.lap === i || !R ? null : { a: R[0], b: R[1], lap: i, name: kind ? kind[1] : "Lap" };
      graphPin = null;
      markLapRows();
      refreshGraph(detail, run);
    }));
    refreshGraph(detail, run);
  }

  // ---------- this week ----------
  // The week card shows the current week, or the week picked in the Volume chart (Weekly view).
  let weekMon = null;
  function renderWeek(today, pickedMon = null) {
    const mon = pickedMon || mondayOf(today);
    weekMon = mon;
    const isCurrent = +mon === +mondayOf(today);
    const sun = addDays(mon, 6);
    const week = inRange(RUNS, mon, addDays(mon, 7));
    // vs the week before: for the current week, Monday to the end of the same weekday (whole days);
    // for a past week, the whole of both weeks.
    const lastEnd = isCurrent ? addDays(startOfDay(today), -6) : mon;
    const last = summarise(inRange(RUNS, addDays(mon, -7), lastEnd));
    const s = summarise(week);

    $("week-title").textContent = isCurrent ? "This week" : `Week ${isoWeek(mon)}`;
    $("week-card").classList.toggle("past-week", !isCurrent);
    $("week-back").hidden = isCurrent;
    $("week-range").textContent = `${dm(mon)} – ${dm(sun)}${mon.getFullYear() !== today.getFullYear() ? " " + sun.getFullYear() : ""}`;
    $("week-km").textContent = fmtKm(s.km);
    let sub = `${s.n} run${s.n === 1 ? "" : "s"} · ${fmtDur(s.secs) === "—" ? "0:00" : fmtDur(s.secs)}`;
    const diff = s.km - last.km;
    if (last.km > 0 || s.km > 0) sub += ` · ${diff >= 0 ? "+" : "−"}${Math.abs(diff).toFixed(1)} km vs ${isCurrent ? "last week" : "week before"}`;
    $("week-sub").textContent = sub;

    const perDay = DAYS.map((_, i) => {
      const d = addDays(mon, i);
      return inRange(week, d, addDays(d, 1)).reduce((a, r) => a + r.km, 0);
    });
    const perDayN = DAYS.map((_, i) => { const d = addDays(mon, i); return inRange(week, d, addDays(d, 1)).length; });
    const max = Math.max(...perDay, 1);
    const todayIdx = isCurrent ? (today.getDay() + 6) % 7 : -1;
    $("week-days").innerHTML = perDay.map((km, i) => `
      <div class="day${i === todayIdx ? " today" : ""}${km ? " has-run" : ""}" data-i="${i}"${km ? ` role="button" tabindex="0" aria-label="${DAYS[i]} ${dm(addDays(mon, i))}: ${km.toFixed(1)} km"` : ""}>
        <div class="col"><span class="v">${km ? km.toFixed(1) : ""}</span><div class="b${km ? "" : " zero"}${perDayN[i] > 1 ? " multi" : ""}" style="height:calc((100% - 17px) * ${(km / max).toFixed(4)})">${perDayN[i] > 1 ? `<span class="n" title="${perDayN[i]} runs">${perDayN[i]}</span>` : ""}</div></div>
        <span class="dl">${DAYS[i]}</span><span class="ds">${DAYS[i].slice(0, 1)}</span>
      </div>`).join("");

    // Tap a day: show its run at the top; if there were several, also list them in the runs card.
    const pick = (i) => {
      const d = addDays(mon, i);
      const runs = inRange(week, d, addDays(d, 1)).sort((a, b) => a.date - b.date);   // first run of the day first (1/3)
      if (!runs.length) return;
      clearSearchBox();
      if (isCurrent) clearBarSel();                // a picked past week stays on screen while you look at its days
      if (runs.length > 1) {
        const tot = runs.reduce((a, r) => a + r.km, 0);
        renderList(runs, `${DAYS[i]} ${dm(d)}`, `${runs.length} runs · ${tot.toFixed(1)} km`, true);
      } else if (isCurrent) renderRecent(new Date()); // one run: keep the usual recent list (or the picked week's list)
      showRun(runs[0], runs[0] === RUNS[0]);
      window.scrollTo({ top: 0, behavior: "smooth" });
    };
    $("week-days").querySelectorAll(".day.has-run").forEach((el) => {
      el.addEventListener("click", () => pick(+el.dataset.i));
      el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(+el.dataset.i); } });
    });
    markWeekDay();
  }

  // Highlight the day in the This week strip that holds the run being viewed (not for the default latest run).
  function markWeekDay() {
    const strip = $("week-days");
    if (!strip || !currentRun) return;
    const mon = weekMon || mondayOf(new Date());
    const idx = currentRun !== RUNS[0] && currentRun.date >= mon && currentRun.date < addDays(mon, 7)
      ? (currentRun.date.getDay() + 6) % 7 : -1;
    strip.querySelectorAll(".day").forEach((el) => el.classList.toggle("picked", +el.dataset.i === idx));
  }

  // ---------- volume chart ----------
  const isoWeek = (d) => {
    const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const day = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - day);
    const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return Math.ceil(((t - y0) / 86400000 + 1) / 7);
  };

  function buckets(mode, today) {
    const out = [];
    if (mode === "week") {
      const thisMon = mondayOf(today);
      const n = innerWidth < 480 ? 10 : 16;
      for (let i = n - 1; i >= 0; i--) {
        const from = addDays(thisMon, -7 * i), to = addDays(from, 7);
        const prev = addDays(from, -7);
        const wk = isoWeek(from);
        out.push({
          from, to, wk,
          x: i === n - 1 || from.getMonth() !== prev.getMonth() ? MONTHS[from.getMonth()] : "",
          title: `Week ${wk} · ${dm(from)} – ${dm(addDays(from, 6))}`,
        });
      }
    } else if (mode === "month") {
      const first = new Date(today.getFullYear(), today.getMonth(), 1);
      for (let i = 11; i >= 0; i--) {
        const from = addMonths(first, -i), to = addMonths(from, 1);
        out.push({
          from, to,
          x: MONTHS[from.getMonth()].slice(0, innerWidth < 480 ? 1 : 3) + (from.getMonth() === 0 ? ` '${String(from.getFullYear()).slice(2)}` : ""),
          title: `${MONTHS[from.getMonth()]} ${from.getFullYear()}`,
        });
      }
    } else {
      const firstYear = RUNS.length ? RUNS[RUNS.length - 1].date.getFullYear() : today.getFullYear();
      for (let y = firstYear; y <= today.getFullYear(); y++) {
        out.push({ from: new Date(y, 0, 1), to: new Date(y + 1, 0, 1), x: String(y), title: String(y) });
      }
    }
    out.forEach((b) => {
      b.runs = inRange(RUNS, b.from, b.to);
      Object.assign(b, summarise(b.runs), { current: today >= b.from && today < b.to });
    });
    return out;
  }

  let volSel = null;   // index of the bar whose runs are listed below, or null

  function renderVolume(mode, today) {
    const bs = buckets(mode, today);
    if (volSel != null) { renderRecent(today); if (weekMon && +weekMon !== +mondayOf(today)) renderWeek(today); }   // switching Weekly/Monthly/Yearly clears the selection
    volSel = null;
    const max = Math.max(...bs.map((b) => b.km), 1);
    const H = 170;
    const fmtVal = (km) => (km >= 1000 && innerWidth < 480 ? (km / 1000).toFixed(1) + "k" : km.toFixed(0));

    const wrap = $("bars-wrap");
    wrap.innerHTML = `
      <div class="bars-inner" style="min-width:${bs.length * (mode === "year" ? 34 : 24)}px">
        <div class="bars" id="bars" role="img" aria-label="Running volume chart">
          ${bs.map((b, i) => `
            <div class="bar" data-i="${i}" tabindex="0" aria-label="${b.title}: ${b.km.toFixed(1)} km">
              <span class="val">${b.km ? fmtVal(b.km) : ""}</span>
              <div class="fill${b.km ? "" : " empty"}" style="height:${Math.max((b.km / max) * H, b.km ? 3 : 0)}px"></div>
            </div>`).join("")}
        </div>
        ${mode === "week" ? `<div class="xlabels wk">${bs.map((b) => `<span>${b.wk}</span>`).join("")}</div>` : ""}
        <div class="xlabels">${bs.map((b) => `<span>${b.x}</span>`).join("")}</div>
      </div>`;
    wrap.scrollLeft = wrap.scrollWidth;   // newest on the right, in view

    const bars = $("bars");
    // The selected period (the current one by default): period and runs, then a small grid of stats
    // that replaces the old Averages card — totals and averages for any bar you pick.
    // total time: h:mm:ss up to 99 hours, then hours and minutes (seconds are noise over a year)
    const totalTime = (secs) => {
      const s = Math.round(secs), h = Math.floor(s / 3600);
      if (h < 100) return fmtDur(s);
      return `${h}<span class="unit">h</span> ${Math.floor((s % 3600) / 60)}<span class="unit">m</span>`;
    };
    const detail = (b) => {
      const cell = (v, unit, label) => `<div><span class="mid">${v}</span>${unit ? `<span class="unit">${unit}</span>` : ""}<label>${label}</label></div>`;
      const weeks = (() => {
        if (mode === "week") return null;
        const end = b.current ? addDays(startOfDay(today), 1) : b.to;
        return (end - b.from) / (7 * 86400000);
      })();
      return `<div class="vol-title"><b>${b.title}</b> · ${b.n} run${b.n === 1 ? "" : "s"}</div>
        <div class="vol-stats">
          ${cell(b.km.toFixed(1), "km", "Distance")}
          ${cell(b.n ? totalTime(b.secs) : "—", "", "Time")}
          ${mode === "week" ? "" : cell(weeks > 0 ? (b.km / weeks).toFixed(1) : "—", "km", "Avg / week")}
          ${cell(b.n ? (b.km / b.n).toFixed(1) : "—", "km", "Avg / run")}
          ${cell(b.n ? fmtPace(b.secs, b.km) : "—", "/km", "Avg pace")}
          ${cell(b.hr ? Math.round(b.hr) : "—", "bpm", "Avg HR")}
        </div>`;
    };
    const paint = (i, preview) => {
      const b = bs[i ?? bs.length - 1];
      $("vol-detail").innerHTML = detail(b);
      const hl = preview ?? volSel;
      bars.classList.toggle("sel", hl != null);
      bars.querySelectorAll(".bar").forEach((el, j) => {
        el.classList.toggle("sel", j === hl);
        el.classList.toggle("picked", j === volSel);
      });
    };
    paint(null);

    bars.querySelectorAll(".bar").forEach((el) => {
      const i = +el.dataset.i;
      el.addEventListener("click", () => {
        clearSearchBox();
        volSel = volSel === i ? null : i;
        if (mode === "week") renderWeek(today, volSel == null ? null : bs[i].from);
        paint(volSel);
        if (volSel == null) renderRecent(today);
        else {
          const b = bs[i];
          renderList(b.runs, b.title, b.n ? `${b.n} run${b.n === 1 ? "" : "s"} · ${b.km.toFixed(1)} km` : "", true);
        }
      });
      el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); el.click(); } });
    });
    clearBarSel = () => { if (volSel != null) { volSel = null; paint(null); if (mode === "week") renderWeek(today); } };
    $("list-reset").onclick = () => { clearSearchBox(); clearBarSel(); renderRecent(today); };
  }

  // ---------- search ----------
  let clearBarSel = () => {};
  const clearSearchBox = () => { const q = $("run-search"); if (q.value) q.value = ""; $("search-clear").hidden = true; };

  // ---------- search: names plus dates, weekdays, months, years and distances ----------
  // Plain words, no special syntax: "sat", "feb 2023", "31/1/2023", "31 jan 2023", ">20", "10-15km".
  // Every term must match. A month, weekday or year word also matches a run whose NAME contains it.
  const MONTH_WORDS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const MONTH_FULL = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
  const DAY_FULL = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  const DAY_ALIASES = { mon: 0, tue: 1, tues: 1, wed: 2, weds: 2, thu: 3, thur: 3, thurs: 3, fri: 4, sat: 5, sun: 6 };
  const monthOf = (w) => { const i = MONTH_FULL.indexOf(w); if (i >= 0) return i; const j = MONTH_WORDS.indexOf(w); return j >= 0 ? j : (w === "sept" ? 8 : -1); };
  const dayOf = (w) => { const i = DAY_FULL.indexOf(w); return i >= 0 ? i : (w in DAY_ALIASES ? DAY_ALIASES[w] : -1); };
  const fullYear = (y) => (y.length === 2 ? 2000 + +y : +y);

  function parseSearch(q) {
    const tests = [], labels = [], words = [];
    let rest = " " + q + " ";
    // exact dates: 31/1/2023, 31-01-23, 31.1.2023
    rest = rest.replace(/\s(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2}|\d{4})(?=\s)/g, (m, d, mo, y) => {
      const D = +d, M = +mo - 1, Y = fullYear(y);
      tests.push((r) => r.date.getDate() === D && r.date.getMonth() === M && r.date.getFullYear() === Y);
      labels.push(`${D} ${MONTHS[M]} ${Y}`);
      return " ";
    });
    // written dates: 31 jan 2023, 31 january (any year)
    rest = rest.replace(/\s(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?(?=\s)/g, (m, d, mw, y) => {
      const M = monthOf(mw); if (M < 0) return m;
      const D = +d, Y = y ? +y : null;
      tests.push((r) => r.date.getDate() === D && r.date.getMonth() === M && (Y == null || r.date.getFullYear() === Y));
      labels.push(`${D} ${MONTHS[M]}${Y ? " " + Y : ""}`);
      return " ";
    });
    let month = null, year = null, day = null;
    for (const w of rest.trim().split(/\s+/).filter(Boolean)) {
      let m;
      if ((m = w.match(/^(>=?|<=?)(\d+(?:\.\d+)?)(?:km)?$/))) {            // >20, <=10km
        const op = m[1], v = +m[2];
        tests.push((r) => (op === ">" ? r.km > v : op === ">=" ? r.km >= v : op === "<" ? r.km < v : r.km <= v));
        labels.push(`${op.startsWith(">") ? "over" : "under"} ${v} km`);
      } else if ((m = w.match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)(?:km)?$/))) { // 10-15, 10-15km
        const lo = Math.min(+m[1], +m[2]), hi = Math.max(+m[1], +m[2]);
        tests.push((r) => r.km >= lo && r.km <= hi);
        labels.push(`${lo}–${hi} km`);
      } else if (/^(19|20)\d\d$/.test(w)) {
        year = { y: +w, w };
      } else if (monthOf(w) >= 0) {
        month = { m: monthOf(w), w };
      } else if (dayOf(w) >= 0) {
        day = { d: dayOf(w), w };
      } else {
        words.push(w);
        tests.push((r) => (r.name || "").toLowerCase().includes(w));
      }
    }
    const inName = (r, w) => (r.name || "").toLowerCase().includes(w);
    if (day) { tests.push((r) => (r.date.getDay() + 6) % 7 === day.d || inName(r, day.w)); words.push(day.w); }
    if (month) { tests.push((r) => r.date.getMonth() === month.m || inName(r, month.w)); words.push(month.w); }
    if (year) tests.push((r) => r.date.getFullYear() === year.y || inName(r, year.w));
    // readable heading: “session” · Saturdays · February 2023 · over 20 km
    const head = [];
    const textWords = words.filter((w) => w !== (day && day.w) && w !== (month && month.w));
    if (textWords.length) head.push(`“${textWords.join(" ")}”`);
    if (day) head.push(DAYS_LONG[day.d] + "s");
    if (month || year) head.push([month ? MONTH_FULL[month.m][0].toUpperCase() + MONTH_FULL[month.m].slice(1) : "", year ? year.y : ""].filter(Boolean).join(" "));
    head.push(...labels);
    return { tests, words, title: head.filter(Boolean).join(" · ") };
  }
  const DAYS_LONG = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

  function runSearch(raw, today) {
    const q = raw.trim().toLowerCase();
    $("search-clear").hidden = !raw;
    if (!q) { renderRecent(today); return; }
    clearBarSel();
    const { tests, words, title } = parseSearch(q);
    const hits = RUNS.filter((r) => tests.every((t) => t(r)));
    const km = hits.reduce((a, r) => a + r.km, 0);
    renderList(hits, title || `“${raw.trim()}”`,
      hits.length ? `${hits.length.toLocaleString()} run${hits.length === 1 ? "" : "s"} · ${Math.round(km).toLocaleString()} km` : "",
      true, { empty: "No runs match that search.", words });
  }

  // ---------- run list (recent runs, or the runs in a selected bar) ----------
  function renderRecent(today) {
    const from = addDays(startOfDay(today), -9);
    renderList(RUNS.filter((r) => r.date >= from), "Recent runs", "Last 10 days", false);
  }

  const PAGE = 100;

  function renderList(runs, title, sub, filtered, opts = {}) {
    $("list-title").textContent = title;
    $("list-sub").textContent = sub;
    $("list-reset").hidden = !filtered;
    const ul = $("recent");
    ul.classList.toggle("long", runs.length > 12);
    ul.scrollTop = 0;
    if (!runs.length) {
      ul.innerHTML = `<li class="empty-note">${opts.empty || (filtered ? "No runs in this period." : "No runs in the last 10 days.")}</li>`;
      return;
    }
    const showYear = runs.some((r) => r.date.getFullYear() !== new Date().getFullYear());
    const mark = (name) => {
      let h = escapeHtml(name);
      if (!opts.words) return h;
      for (const w of opts.words) {
        const re = new RegExp(`(${escapeHtml(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi");
        h = h.replace(re, "<mark>$1</mark>");
      }
      return h;
    };
    const item = (r) => `
      <li data-id="${r.id}"${r.id === selectedId && r !== RUNS[0] ? ' class="sel"' : ""}>
        <div class="r-name">${mark(r.name)}</div>
        <div class="r-km">${fmtKm(r.km, 2)} <span class="unit">km</span></div>
        <div class="r-date">${showYear ? fmtDay(r.date) : fmtDate(r.date)}</div>
        <div class="r-meta">${fmtPace(r.secs, r.km)} /km · ${r.hr ? r.hr + " bpm" : "— bpm"} · ${fmtDur(r.secs)}</div>
      </li>`;
    let shown = 0;
    const more = () => {
      ul.querySelector(".more-row")?.remove();
      ul.insertAdjacentHTML("beforeend", runs.slice(shown, shown + PAGE).map(item).join(""));
      shown = Math.min(runs.length, shown + PAGE);
      if (shown < runs.length) {
        ul.insertAdjacentHTML("beforeend", `<li class="more-row"><button class="link">Show more (${(runs.length - shown).toLocaleString()} left)</button></li>`);
        ul.querySelector(".more-row button").onclick = more;
      }
    };
    ul.innerHTML = "";
    more();
  }

  // ---------- segmented controls ----------
  function wireSeg(target, fn) {
    const seg = document.querySelector(`.seg[data-target="${target}"]`);
    seg.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      seg.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === btn));
      try { localStorage.setItem("seg-" + target, btn.dataset.v); } catch (_) {}
      fn(btn.dataset.v);
    });
    let saved = null;
    try { saved = localStorage.getItem("seg-" + target); } catch (_) {}
    const btn = saved && seg.querySelector(`button[data-v="${saved}"]`);
    if (btn) seg.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === btn));
    return () => seg.querySelector("button.on").dataset.v;
  }

  // ---------- footer ----------
  // ---------- keeping data fresh ----------
  const SYNC_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M20 12a8 8 0 0 1-14.3 4.9M4 12a8 8 0 0 1 14.3-4.9M18.5 3v4.2h-4.2M5.5 21v-4.2h4.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  // GitHub's 30-minute schedule is unreliable, so kilom also asks for a sync itself when opened with
  // stale data (on devices that have the rename token), and checks for new data while it's open.
  let DATA = null, syncing = false, newReady = false, touched = false;
  const STALE_MS = 5 * 60000;          // opening kilom syncs if the data is older than this

  // What the person would actually notice changing (ignores the timestamp of syncs that found nothing new).
  const signature = (d) => {
    const runs = d.runs || [];
    let h = 0;
    for (const r of runs) for (const ch of `${r.id}${r.name}${r.d || 0}`) h = (h * 31 + ch.charCodeAt(0)) | 0;
    return `${runs.length}:${h}`;
  };

  function renderFooter() {
    const updated = DATA && DATA.updated;
    if (newReady) {
      $("updated").innerHTML = `<button class="link inline-link" id="new-data">New data · tap to refresh</button>`;
      $("new-data").onclick = () => location.reload();
    } else {
      const canSync = repoInfo() && LS.get("gh-token");
      if (syncing) $("updated").innerHTML = `<span class="sync-chip busy">${SYNC_ICON}Syncing…</span>`;
      else if (canSync && updated) {
        $("updated").innerHTML = `<button class="sync-chip" id="sync-top" title="Sync with Garmin now">${SYNC_ICON}Updated ${ago(updated)}</button>`;
        $("sync-top").onclick = () => startSync(true);
      } else $("updated").textContent = updated ? `Updated ${ago(updated)}` : "";
    }
    const info = repoInfo();
    let sync = "";
    if (info && LS.get("gh-token")) sync = ` · <button class="link inline-link" id="sync-now"${syncing ? " disabled" : ""}>Sync now</button>`;
    else if (info) sync = ` · <a href="https://github.com/${info.owner}/${info.repo}/actions/workflows/update.yml" target="_blank" rel="noopener">Refresh now</a>`;
    const total = RUNS.length, done = RUNS.filter((r) => r.d).length;
    const backfill = total && done < total
      ? `<div class="backfill">Maps &amp; laps: ${done.toLocaleString()} of ${total.toLocaleString()} runs synced · older runs fill in automatically</div>`
      : "";
    $("foot").innerHTML = `Data from Garmin Connect${sync}${backfill}`;
    const b = $("sync-now");
    if (b) b.onclick = () => startSync(true);
  }

  async function checkForNew() {
    try {
      const d = await (await fetch(`data.json?t=${Date.now()}`, { cache: "no-store" })).json();
      if (d.updated === DATA.updated) return false;
      if (signature(d) === signature(DATA)) {          // synced, nothing visible changed
        DATA.updated = d.updated; syncing = false; renderFooter();
        return true;
      }
      const busy = !$("rename-form").hidden || !$("token-form").hidden;
      if (!touched && !busy) { location.reload(); return true; }
      syncing = false; newReady = true; renderFooter();
      return true;
    } catch (_) { return false; }
  }

  async function startSync(manual) {
    if (syncing || DEMO || !repoInfo() || !LS.get("gh-token")) return;
    if (!manual && Date.now() - (+LS.get("last-sync-request") || 0) < 5 * 60000) return;  // don't pile up runs
    syncing = true; renderFooter();
    LS.set("last-sync-request", String(Date.now()));
    let ok = false;
    try { ok = (await gh("/actions/workflows/update.yml/dispatches", { method: "POST", body: JSON.stringify({ ref: "main" }) })).ok; } catch (_) {}
    if (!ok) { syncing = false; renderFooter(); return; }
    const t0 = Date.now();
    const poll = async () => {
      if (await checkForNew()) return;
      if (Date.now() - t0 < 4 * 60000) setTimeout(poll, 15000);
      else { syncing = false; renderFooter(); }
    };
    setTimeout(poll, 35000);                             // a sync takes ~40-60 s end to end
  }

  // ---------- demo mode (?demo): two pretend runs today, in this browser only ----------
  // Copies of two recent outdoor runs (so they have maps and laps), dated today. Nothing is saved
  // or sent anywhere; renaming is switched off for them; remove ?demo from the address to go back.
  const DEMO = new URLSearchParams(location.search).has("demo");
  function addDemoRuns() {
    if (!DEMO) return;
    const src = RUNS.filter((r) => r.d && !/treadmill|indoor|virtual/.test(r.type || "")).slice(0, 2);
    if (src.length < 2) return;
    const t = new Date(), ymd = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
    const mk = (r, n, hhmm) => ({ ...r, id: -n, fileId: r.id, demo: true, name: `Demo run ${n}`, start: `${ymd} ${hhmm}:00`, date: parseLocal(`${ymd} ${hhmm}:00`) });
    RUNS.push(mk(src[0], 1, "07:15"), mk(src[1], 2, "17:40"));
    RUNS.sort((a, b) => b.date - a.date);
    const bar = document.createElement("div");
    bar.className = "demo-bar";
    bar.innerHTML = `Demo mode: two pretend runs added for today, in this browser only. <a href="${location.pathname}">Exit demo</a>`;
    document.querySelector("main").prepend(bar);
  }

  // ---------- settings: appearance (auto/light/dark) and colour theme ----------
  const darkMQ = matchMedia("(prefers-color-scheme: dark)");
  const pref = (k, d) => LS.get(k) || d;
  function applyPrefs() {
    const mode = pref("pref-mode", "auto"), accent = pref("pref-accent", "orange");
    const root = document.documentElement;
    root.classList.toggle("dark", mode === "dark" || (mode === "auto" && darkMQ.matches));
    if (accent === "orange") root.removeAttribute("data-accent"); else root.setAttribute("data-accent", accent);
    const css = getComputedStyle(root);
    const tc = $("theme-color"); if (tc) tc.setAttribute("content", css.getPropertyValue("--bg").trim());
    if (routeLayer) routeLayer.setStyle({ color: css.getPropertyValue("--accent").trim() });
    if (typeof drawMapMarks === "function" && G) drawMapMarks();
    document.querySelectorAll("#pref-mode button").forEach((b) => b.classList.toggle("on", b.dataset.v === mode));
    document.querySelectorAll("#pref-accent .swatch").forEach((b) => b.setAttribute("aria-pressed", b.dataset.v === accent));
  }
  function wireMenu() {
    const btn = $("menu-btn"), menu = $("menu");
    const open = (on) => { menu.hidden = !on; btn.setAttribute("aria-expanded", on); };
    btn.addEventListener("click", (e) => { e.stopPropagation(); open(menu.hidden); });
    document.addEventListener("click", (e) => { if (!menu.hidden && !menu.contains(e.target)) open(false); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !menu.hidden) { open(false); btn.focus(); } });
    $("pref-mode").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) { LS.set("pref-mode", b.dataset.v); applyPrefs(); } });
    $("pref-accent").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) { LS.set("pref-accent", b.dataset.v); applyPrefs(); } });
    darkMQ.addEventListener("change", applyPrefs);
    applyPrefs();
  }
  wireMenu();

  // ---------- boot ----------
  async function boot() {
    let data;
    try {
      const res = await fetch(`data.json?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(res.status);
      data = await res.json();
    } catch (e) {
      if (!navigator.onLine) {
        $("latest-name").textContent = "You're offline";
        $("latest-date").textContent = "Open the dashboard again when you have signal.";
      } else {
        $("latest-name").textContent = "No data yet";
        $("latest-date").textContent = "The first sync hasn't run. Check the Actions tab in your repo.";
      }
      return;
    }
    RUNS = (data.runs || []).filter((r) => r.start).map((r) => ({ ...r, date: parseLocal(r.start) }))
      .sort((a, b) => b.date - a.date);
    addDemoRuns();
    const today = new Date();
    applyPendingRenames();

    DATA = data;
    renderFooter();
    if (window.L) initMap();

    if (RUNS.length) showRun(RUNS[0], true);
    // Back to the current week: drop the weekly bar pick and its list, show This week again.
    const backToLatestWeek = () => {
      if (!weekMon || +weekMon === +mondayOf(new Date())) return;
      clearBarSel();
      renderWeek(new Date());
      renderRecent(new Date());
    };
    $("back-latest").addEventListener("click", () => { showRun(RUNS[0], true); backToLatestWeek(); });
    $("week-back").addEventListener("click", backToLatestWeek);
    $("laps-btn").addEventListener("click", () => setLaps(!lapsOpen()));
    $("graph-btn").addEventListener("click", () => setGraph(!graphOpen()));
    $("graph-close").addEventListener("click", () => setGraph(false));
    $("graph-toggles").addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b || b.disabled) return;
      if (b.id === "graph-avg") {
        graphAvg = !graphAvg;
        try { localStorage.setItem("graph-avg", graphAvg ? "1" : "0"); } catch (_) {}
        renderGraph(); return;
      }
      const m = b.dataset.m;
      const next = graphOn.includes(m) ? graphOn.filter((x) => x !== m) : [...graphOn, m];
      if (!next.some((x) => G && G.has[x])) return;      // keep at least one chart showing
      graphOn = next;
      try { localStorage.setItem("graph-metrics", graphOn.join(",")); } catch (_) {}
      renderGraph();
    });
    if (window.ResizeObserver) {
      let lastW = 0;
      new ResizeObserver((es) => { const w = Math.round(es[0].contentRect.width); if (w !== lastW && graphOpen()) { lastW = w; renderGraph(); } }).observe($("graph-wrap"));
    }
    $("recent").addEventListener("click", (e) => {
      const li = e.target.closest("li[data-id]");
      if (!li) return;
      const run = RUNS.find((r) => r.id === +li.dataset.id);
      showRun(run, run === RUNS[0]);
      window.scrollTo({ top: 0, behavior: "smooth" });   // the run card is at the top (the map card may be hidden)
    });
    let searchTimer;
    $("run-search").addEventListener("input", (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => runSearch(e.target.value, today), 120);
    });
    $("run-search").addEventListener("keydown", (e) => {
      if (e.key === "Escape") { clearSearchBox(); renderRecent(today); }
      if (e.key === "Enter") e.target.blur();          // closes the phone keyboard
    });
    $("search-clear").addEventListener("click", () => { clearSearchBox(); renderRecent(today); $("run-search").focus(); });
    $("laps-close").addEventListener("click", () => setLaps(false));
    $("rename-btn").addEventListener("click", openRename);
    $("rename-form").addEventListener("submit", saveRename);
    $("token-form").addEventListener("submit", saveToken);
    $("rename-cancel").addEventListener("click", () => { closeRename(); renameMsg(""); });
    $("token-cancel").addEventListener("click", () => { closeRename(); renameMsg(""); });
    $("token-forget").addEventListener("click", () => { LS.del("gh-token"); closeRename(); renameMsg("Token removed from this device."); });
    $("rename-input").addEventListener("keydown", (e) => { if (e.key === "Escape") { closeRename(); renameMsg(""); } });

    renderWeek(today);
    const volMode = wireSeg("vol", (v) => renderVolume(v, today));
    renderVolume(volMode(), today);
    renderRecent(today);

    let w = innerWidth;
    addEventListener("resize", () => {
      if (Math.abs(innerWidth - w) > 40) { w = innerWidth; renderVolume(volMode(), today); }
    });
    // keep the "Updated x ago" fresh, and reload data when the tab comes back into view
    setInterval(renderFooter, 60000);
    ["pointerdown", "keydown"].forEach((ev) => addEventListener(ev, () => (touched = true), { passive: true }));
    const stale = () => Date.now() - new Date(DATA.updated) > STALE_MS;
    if (stale()) startSync(false);
    setInterval(() => { if (document.visibilityState === "visible" && !syncing && !newReady) checkForNew(); }, 2 * 60000);
    // Coming back to kilom after a while (installed apps have no pull-to-refresh) counts as a fresh open:
    // reload, so the normal start-up checks run, including asking for a sync if the data is stale.
    let hiddenAt = 0;
    document.addEventListener("visibilitychange", async () => {
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
      const busy = !$("rename-form").hidden || !$("token-form").hidden;
      if (hiddenAt && Date.now() - hiddenAt > 5 * 60000 && !busy) { location.reload(); return; }
      if (syncing) return;
      if (newReady) { if (!busy) location.reload(); return; }
      touched = false;
      if (!(await checkForNew()) && stale()) startSync(false);
    });
  }

  boot();

  // Installable as an app ("Install" / "Add to Home screen")
  if ("serviceWorker" in navigator) {
    addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
  }
})();
