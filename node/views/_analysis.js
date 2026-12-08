// API analysis view: the hover / keyboard readout on the traffic charts, the bigger chart that opens
// under an application's row, and live updates.
// The server draws the charts (SVG); this script only reads the numbers it put in data-points
// and swaps in a fresh copy of the view every 30 seconds, without replaying the entrance animation.
(function () {
  "use strict";
  var EVERY_MS = 30000;
  var region = document.getElementById("analysis-region");
  if (!region) return;

  // ---------------------------------------------------------------- readout
  var current = null; // { tl, i }

  function pointsOf(tl) {
    if (!tl._points) tl._points = JSON.parse(tl.dataset.points);
    return tl._points;
  }

  function number(n) { return Number(n).toLocaleString("en-US"); }

  function row(tip, keyClass, name, value) {
    var r = document.createElement("div"); r.className = "tip-row";
    var key = document.createElement("span"); key.className = "tip-key" + (keyClass ? " " + keyClass : "");
    var label = document.createElement("span"); label.className = "tip-name"; label.textContent = name;
    var val = document.createElement("span"); val.className = "tip-val"; val.textContent = value;
    r.appendChild(key); r.appendChild(label); r.appendChild(val);
    tip.appendChild(r);
  }

  function show(tl, i) {
    var points = pointsOf(tl);
    i = Math.max(0, Math.min(points.length - 1, i));
    var p = points[i];
    var x0 = Number(tl.dataset.x0), step = Number(tl.dataset.step), width = Number(tl.dataset.width);
    var x = x0 + (i + 0.5) * step;
    tl.querySelectorAll(".cross").forEach(function (line) { line.setAttribute("x1", x); line.setAttribute("x2", x); });
    tl.classList.add("hover");

    var tip = tl.querySelector(".tl-tip");
    tip.textContent = "";
    var time = document.createElement("div"); time.className = "tip-time"; time.textContent = p.t;
    tip.appendChild(time);
    // Only the figures this chart carries: the preview has calls and errors, the details page has all five.
    row(tip, "", "API calls", number(p.c));
    row(tip, "err", "Server errors (5xx)", number(p.e));
    if ("x" in p) row(tip, "warn", "Client errors (4xx)", number(p.x));
    if ("p" in p) row(tip, "", "p95 response time", p.p === null ? "no calls" : number(p.p) + " ms");
    if ("a" in p) row(tip, "s2", "Average response time", p.a === null ? "no calls" : number(p.a) + " ms");
    p.s.forEach(function (text) {
      var note = document.createElement("div"); note.className = "tip-note"; note.textContent = "▲ " + text;
      tip.appendChild(note);
    });
    tip.hidden = false;
    // Beside the crosshair, on whichever side has room.
    var scale = tl.clientWidth / width;
    var left = x * scale + 14;
    if (left + tip.offsetWidth > tl.clientWidth) left = x * scale - tip.offsetWidth - 14;
    tip.style.left = Math.max(0, left) + "px";
    current = { tl: tl, i: i };
  }

  function hide() {
    if (!current) return;
    current.tl.classList.remove("hover");
    current.tl.querySelector(".tl-tip").hidden = true;
    current = null;
  }

  function indexAt(tl, clientX) {
    var rect = tl.getBoundingClientRect();
    var x = (clientX - rect.left) * (Number(tl.dataset.width) / rect.width);
    return Math.floor((x - Number(tl.dataset.x0)) / Number(tl.dataset.step));
  }

  region.addEventListener("pointermove", function (e) {
    var tl = e.target.closest && e.target.closest(".tl");
    if (tl) show(tl, indexAt(tl, e.clientX)); else hide();
  });
  region.addEventListener("pointerleave", hide);
  region.addEventListener("focusin", function (e) {
    if (e.target.classList && e.target.classList.contains("tl") && !current) show(e.target, pointsOf(e.target).length - 1);
  });
  region.addEventListener("focusout", hide);
  region.addEventListener("keydown", function (e) {
    var tl = e.target.classList && e.target.classList.contains("tl") ? e.target : null;
    if (!tl) return;
    var i = current && current.tl === tl ? current.i : pointsOf(tl).length - 1;
    if (e.key === "ArrowLeft") { e.preventDefault(); show(tl, i - 1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); show(tl, i + 1); }
    else if (e.key === "Home") { e.preventDefault(); show(tl, 0); }
    else if (e.key === "End") { e.preventDefault(); show(tl, pointsOf(tl).length - 1); }
    else if (e.key === "Escape") hide();
  });

  // ---------------------------------------------------------------- bigger chart under a row
  // The trend line in the applications table is a link to the application's details page. With
  // this script it opens a bigger chart under the row first; "More details" there goes to the page.
  function peekRow(link) { return document.getElementById(link.getAttribute("aria-controls")); }

  function setPeek(link, open, fresh) {
    var target = peekRow(link);
    if (!target) return;
    target.hidden = !open;
    link.setAttribute("aria-expanded", open ? "true" : "false");
    link.title = open ? "Hide the bigger chart" : "Show this chart bigger";
    var peek = target.querySelector(".peek");
    if (peek) peek.classList.toggle("fresh", !!(open && fresh));
  }

  function prepare() {
    region.querySelectorAll("a[data-peek]").forEach(function (link) {
      link.setAttribute("role", "button");
      link.setAttribute("aria-expanded", "false");
    });
  }
  prepare();

  function toggle(link) {
    var open = link.getAttribute("aria-expanded") !== "true";
    if (!open) hide();
    setPeek(link, open, true);
  }

  region.addEventListener("click", function (e) {
    var link = e.target.closest && e.target.closest("a[data-peek]");
    if (!link || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    toggle(link);
  });
  region.addEventListener("keydown", function (e) {
    var link = e.target.closest && e.target.closest("a[data-peek]");
    if (link && e.key === " ") { e.preventDefault(); toggle(link); } // a button also answers to Space
  });

  // ---------------------------------------------------------------- live updates
  if (!window.fetch || !window.URLSearchParams) return; // very old browser: the <noscript> refresh does the job

  function refresh() {
    if (document.hidden || current) return; // not while someone is reading a point
    var params = new URLSearchParams(location.search);
    params.set("partial", "1");
    fetch("/?" + params.toString(), { headers: { Accept: "text/html" } })
      .then(function (res) { if (!res.ok) throw new Error(res.status); return res.text(); })
      .then(function (html) {
        if (current) return;
        var open = new Set();
        region.querySelectorAll("details[data-keep]").forEach(function (d) { if (d.open) open.add(d.dataset.keep); });
        var peeks = new Set();
        region.querySelectorAll('a[data-peek][aria-expanded="true"]').forEach(function (a) { peeks.add(a.dataset.peek); });
        var active = document.activeElement;
        var focused = active && active.classList.contains("tl");
        var focusedPeek = active && active.dataset && active.dataset.peek;
        var focusedIn = focused && active.closest("[data-peek-row]");
        region.classList.add("settled");
        region.innerHTML = html;
        prepare();
        region.querySelectorAll("details[data-keep]").forEach(function (d) { if (open.has(d.dataset.keep)) d.open = true; });
        region.querySelectorAll("a[data-peek]").forEach(function (a) {
          if (peeks.has(a.dataset.peek)) setPeek(a, true, false);
          if (focusedPeek && a.dataset.peek === focusedPeek) a.focus();
        });
        if (focused) {
          // Back to the same chart: the one in the open preview, or the one on the details page.
          var tl = null;
          if (focusedIn) {
            region.querySelectorAll("[data-peek-row]").forEach(function (r) {
              if (r.dataset.peekRow === focusedIn.dataset.peekRow) tl = r.querySelector(".tl");
            });
          } else {
            tl = region.querySelector(".card > .tl-scroll .tl") || region.querySelector(".tl");
          }
          if (tl && !tl.closest("[hidden]")) tl.focus();
        }
      })
      .catch(function () { /* offline or restarting: try again next time */ });
  }
  setInterval(refresh, EVERY_MS);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) refresh(); });
})();
