/* Running dashboard — reads data.json produced by scripts/fetch_garmin.py */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const DAYS = ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];

  // ---------- helpers ----------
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
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.round(s % 60);
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
  };
  const fmtDate = (d) => `${DAYS[(d.getDay() + 6) % 7]} ${d.getDate()} ${MONTHS[d.getMonth()]} · ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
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

  function showRun(run, isLatest) {
    selectedId = run.id;
    $("latest-label").textContent = isLatest ? "Latest run" : "Selected run";
    $("latest-name").textContent = run.name;
    $("latest-date").textContent = fmtDate(run.date);
    $("latest-km").textContent = fmtKm(run.km, 2);
    $("latest-pace").textContent = fmtPace(run.secs, run.km);
    $("latest-hr").textContent = run.hr ?? "—";
    $("latest-time").textContent = fmtDur(run.secs);
    $("back-latest").hidden = isLatest;

    const mapEl = $("map");
    if (routeLayer) { routeLayer.remove(); routeLayer = null; }
    const old = mapEl.querySelector(".map-msg");
    if (old) old.remove();

    if (run.route && run.route.length > 1 && window.L) {
      routeLayer = L.polyline(run.route, {
        color: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#fc4c02",
        weight: 4, opacity: 0.95, lineJoin: "round",
      }).addTo(map);
      map.invalidateSize();
      map.fitBounds(routeLayer.getBounds(), { padding: [22, 22] });
    } else {
      const msg = document.createElement("div");
      msg.className = "map-msg map-empty";
      msg.style.cssText = "position:absolute;inset:0;z-index:500;background:var(--track)";
      msg.textContent = run.route === undefined ? "No map for older runs" : "No GPS route (treadmill / indoor)";
      mapEl.appendChild(msg);
    }
    document.querySelectorAll(".recent li").forEach((li) => li.classList.toggle("sel", +li.dataset.id === run.id && !isLatest));
  }

  // ---------- this week ----------
  function renderWeek(today) {
    const mon = mondayOf(today);
    const sun = addDays(mon, 6);
    const week = inRange(RUNS, mon, addDays(mon, 7));
    const last = summarise(inRange(RUNS, addDays(mon, -7), addDays(today, -6)));  // last week to the same weekday
    const s = summarise(week);

    $("week-range").textContent = `${dm(mon)} – ${dm(sun)}`;
    $("week-km").textContent = fmtKm(s.km);
    let sub = `${s.n} run${s.n === 1 ? "" : "s"} · ${fmtDur(s.secs) === "—" ? "0:00" : fmtDur(s.secs)}`;
    const diff = s.km - last.km;
    if (last.km > 0 || s.km > 0) sub += ` · ${diff >= 0 ? "+" : "−"}${Math.abs(diff).toFixed(1)} km vs last week`;
    $("week-sub").textContent = sub;

    const perDay = DAYS.map((_, i) => {
      const d = addDays(mon, i);
      return inRange(week, d, addDays(d, 1)).reduce((a, r) => a + r.km, 0);
    });
    const max = Math.max(...perDay, 1);
    const todayIdx = (today.getDay() + 6) % 7;
    $("week-days").innerHTML = perDay.map((km, i) => `
      <div class="day${i === todayIdx ? " today" : ""}">
        <span class="v">${km ? km.toFixed(1) : ""}</span>
        <div class="col"><div class="b${km ? "" : " zero"}" style="height:${(km / max) * 100}%"></div></div>
        ${DAYS[i].slice(0, 1)}
      </div>`).join("");
  }

  // ---------- averages ----------
  function renderAverages(mode, today) {
    let from, to, label;
    if (mode === "week") {
      from = mondayOf(today); to = addDays(from, 7);
      label = `This week · ${dm(from)} – ${dm(addDays(from, 6))}`;
    } else {
      from = new Date(today.getFullYear(), today.getMonth(), 1); to = addMonths(from, 1);
      label = `This month · ${MONTHS[from.getMonth()]} ${from.getFullYear()}`;
    }
    const s = summarise(inRange(RUNS, from, to));
    $("avg-range").textContent = label;
    $("avg-km").textContent = s.n ? fmtKm(s.km / s.n, 1) : "—";
    $("avg-pace").textContent = fmtPace(s.secs, s.km);
    $("avg-hr").textContent = s.hr ? Math.round(s.hr) : "—";
    $("avg-total").textContent = s.n ? `${s.n} run${s.n === 1 ? "" : "s"} · ${fmtKm(s.km)} km total` : "No runs yet this " + mode;
  }

  // ---------- volume chart ----------
  function buckets(mode, today) {
    const out = [];
    if (mode === "week") {
      const thisMon = mondayOf(today);
      const n = innerWidth < 480 ? 10 : 16;
      for (let i = n - 1; i >= 0; i--) {
        const from = addDays(thisMon, -7 * i), to = addDays(from, 7);
        const prev = addDays(from, -7);
        out.push({
          from, to,
          x: i === n - 1 || from.getMonth() !== prev.getMonth() ? MONTHS[from.getMonth()] : "",
          title: `${dm(from)} – ${dm(addDays(from, 6))}`,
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
    // the bucket that contains today is "so far"
    out.forEach((b) => {
      const s = summarise(inRange(RUNS, b.from, b.to));
      Object.assign(b, s, { current: today >= b.from && today < b.to });
    });
    return out;
  }

  function renderVolume(mode, today) {
    const bs = buckets(mode, today);
    const max = Math.max(...bs.map((b) => b.km), 1);
    const H = 170; // px available for the tallest bar
    const bars = $("bars");
    const dp = mode === "week" ? 0 : 0;
    bars.innerHTML = bs.map((b, i) => `
      <div class="bar" data-i="${i}" tabindex="0" aria-label="${b.title}: ${b.km.toFixed(1)} km">
        <span class="val">${b.km ? b.km.toFixed(dp) : ""}</span>
        <div class="fill${b.km ? "" : " empty"}" style="height:${Math.max((b.km / max) * H, b.km ? 3 : 0)}px"></div>
      </div>`).join("");

    let xl = bars.nextElementSibling;
    if (!xl || !xl.classList.contains("xlabels")) {
      xl = document.createElement("div");
      xl.className = "xlabels";
      bars.after(xl);
    }
    xl.innerHTML = bs.map((b) => `<span>${b.x}</span>`).join("");

    const detail = (b) => {
      const avgPace = fmtPace(b.secs, b.km);
      return `<b>${b.title}</b>${b.current ? " (so far)" : ""} · <b>${b.km.toFixed(1)} km</b> · ${b.n} run${b.n === 1 ? "" : "s"}${b.n ? ` · ${avgPace} /km` : ""}`;
    };
    const cur = bs[bs.length - 1];
    const setDefault = () => { $("vol-detail").innerHTML = detail(cur); bars.classList.remove("sel"); bars.querySelectorAll(".bar").forEach((el) => el.classList.remove("sel")); };
    setDefault();

    bars.querySelectorAll(".bar").forEach((el) => {
      const b = bs[+el.dataset.i];
      const on = () => {
        $("vol-detail").innerHTML = detail(b);
        bars.classList.add("sel");
        bars.querySelectorAll(".bar").forEach((x) => x.classList.toggle("sel", x === el));
      };
      el.addEventListener("mouseenter", on);
      el.addEventListener("focus", on);
      el.addEventListener("click", on);
    });
    bars.onmouseleave = setDefault;
  }

  // ---------- recent list ----------
  function renderRecent(today) {
    const from = addDays(startOfDay(today), -9);
    const recent = RUNS.filter((r) => r.date >= from);
    const ul = $("recent");
    if (!recent.length) { ul.innerHTML = `<li class="empty-note">No runs in the last 10 days.</li>`; return; }
    ul.innerHTML = recent.map((r) => `
      <li data-id="${r.id}">
        <div class="r-name">${escapeHtml(r.name)}</div>
        <div class="r-km">${fmtKm(r.km, 2)} <span class="unit">km</span></div>
        <div class="r-date">${fmtDate(r.date)}</div>
        <div class="r-meta">${fmtPace(r.secs, r.km)} /km · ${r.hr ? r.hr + " bpm" : "— bpm"} · ${fmtDur(r.secs)}</div>
      </li>`).join("");
    ul.querySelectorAll("li[data-id]").forEach((li) => li.addEventListener("click", () => {
      const run = RUNS.find((r) => r.id === +li.dataset.id);
      showRun(run, run === RUNS[0]);
      document.querySelector(".latest").scrollIntoView({ behavior: "smooth", block: "start" });
    }));
  }

  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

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
  function renderFooter(updated) {
    $("updated").textContent = updated ? `Updated ${ago(updated)}` : "";
    const m = location.hostname.match(/^([^.]+)\.github\.io$/);
    const repo = location.pathname.split("/").filter(Boolean)[0];
    const refresh = m && repo
      ? ` · <a href="https://github.com/${m[1]}/${repo}/actions/workflows/update.yml" target="_blank" rel="noopener">Refresh now</a>`
      : "";
    $("foot").innerHTML = `Data from Garmin Connect · syncs every 30 min${refresh}`;
  }

  // ---------- boot ----------
  async function boot() {
    let data;
    try {
      const res = await fetch(`data.json?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(res.status);
      data = await res.json();
    } catch (e) {
      $("latest-name").textContent = "No data yet";
      $("latest-date").textContent = "The first sync hasn't run. Check the Actions tab in your repo.";
      return;
    }
    RUNS = (data.runs || []).filter((r) => r.start).map((r) => ({ ...r, date: parseLocal(r.start) }))
      .sort((a, b) => b.date - a.date);
    const today = new Date();

    renderFooter(data.updated);
    if (window.L) initMap();

    if (RUNS.length) showRun(RUNS[0], true);
    $("back-latest").addEventListener("click", () => showRun(RUNS[0], true));

    renderWeek(today);
    const avgMode = wireSeg("avg", (v) => renderAverages(v, today));
    renderAverages(avgMode(), today);
    const volMode = wireSeg("vol", (v) => renderVolume(v, today));
    renderVolume(volMode(), today);
    renderRecent(today);

    let w = innerWidth;
    addEventListener("resize", () => {
      if (Math.abs(innerWidth - w) > 40) { w = innerWidth; renderVolume(volMode(), today); }
    });
    // keep the "Updated x ago" fresh, and reload data when the tab comes back into view
    setInterval(() => renderFooter(data.updated), 60000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && Date.now() - new Date(data.updated) > 15 * 60000) location.reload();
    });
  }

  boot();
})();
