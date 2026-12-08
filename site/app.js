/* Running dashboard — reads data.json produced by scripts/fetch_garmin.py */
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
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.round(s % 60);
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
  };
  const fmtDate = (d, withYear) => `${DAYS[(d.getDay() + 6) % 7]} ${d.getDate()} ${MONTHS[d.getMonth()]}${withYear ? " " + d.getFullYear() : ""} · ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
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
    $("latest-date").textContent = fmtDate(run.date, run.date.getFullYear() !== new Date().getFullYear());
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
    if (volSel != null) renderRecent(today);   // switching Weekly/Monthly/Yearly clears the selection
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
    const detail = (b) => `<b>${b.title}</b>${b.current ? " (so far)" : ""} · <b>${b.km.toFixed(1)} km</b> · ${b.n} run${b.n === 1 ? "" : "s"}${b.n ? ` · ${fmtPace(b.secs, b.km)} /km` : ""}`;
    const hint = `<span class="hint">${matchMedia("(hover: hover)").matches ? "Click" : "Tap"} a bar to list its runs</span>`;
    const paint = (i, preview) => {
      const b = bs[i ?? bs.length - 1];
      $("vol-detail").innerHTML = detail(b) + (volSel == null && !preview ? hint : "");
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
      el.addEventListener("mouseenter", () => paint(i, i));
      el.addEventListener("click", () => {
        volSel = volSel === i ? null : i;
        paint(volSel);
        if (volSel == null) renderRecent(today);
        else {
          const b = bs[i];
          renderList(b.runs, b.title, b.n ? `${b.n} run${b.n === 1 ? "" : "s"} · ${b.km.toFixed(1)} km` : "", true);
        }
      });
      el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); el.click(); } });
    });
    bars.onmouseleave = () => paint(volSel);
    $("list-reset").onclick = () => { volSel = null; paint(null); renderRecent(today); };
  }

  // ---------- run list (recent runs, or the runs in a selected bar) ----------
  function renderRecent(today) {
    const from = addDays(startOfDay(today), -9);
    renderList(RUNS.filter((r) => r.date >= from), "Recent runs", "Last 10 days", false);
  }

  function renderList(runs, title, sub, filtered) {
    $("list-title").textContent = title;
    $("list-sub").textContent = sub;
    $("list-reset").hidden = !filtered;
    const ul = $("recent");
    ul.classList.toggle("long", runs.length > 12);
    ul.scrollTop = 0;
    if (!runs.length) {
      ul.innerHTML = `<li class="empty-note">${filtered ? "No runs in this period." : "No runs in the last 10 days."}</li>`;
      return;
    }
    const showYear = runs.some((r) => r.date.getFullYear() !== new Date().getFullYear());
    ul.innerHTML = runs.map((r) => `
      <li data-id="${r.id}"${r.id === selectedId && r !== RUNS[0] ? ' class="sel"' : ""}>
        <div class="r-name">${escapeHtml(r.name)}</div>
        <div class="r-km">${fmtKm(r.km, 2)} <span class="unit">km</span></div>
        <div class="r-date">${fmtDate(r.date, showYear)}</div>
        <div class="r-meta">${fmtPace(r.secs, r.km)} /km · ${r.hr ? r.hr + " bpm" : "— bpm"} · ${fmtDur(r.secs)}</div>
      </li>`).join("");
    ul.querySelectorAll("li[data-id]").forEach((li) => li.addEventListener("click", () => {
      const run = RUNS.find((r) => r.id === +li.dataset.id);
      showRun(run, run === RUNS[0]);
      document.querySelector(".map-card").scrollIntoView({ behavior: "smooth", block: "start" });
    }));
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
