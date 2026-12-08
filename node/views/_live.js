// The dashboard is one page with two views (Alerts, API analysis). This script moves between them,
// and between applications and time ranges, without loading the page again: it changes the address,
// shows the right view and asks that view to load its part. Back and forward work as usual.
(function () {
  "use strict";
  if (!window.Triage || !Triage.modern) return; // very old browser: the links load pages the normal way
  var views = {}; // name -> { el, load(how) }
  var tabs = document.getElementById("view-tabs");

  function viewOf(search) {
    return new URLSearchParams(search).get("view") === "analysis" ? "analysis" : "alerts";
  }

  // The tabs keep the chosen application, like the links the server writes.
  function syncTabs() {
    var params = new URLSearchParams(location.search);
    var app = params.get("app");
    var range = params.get("range");
    var toAlerts = new URLSearchParams();
    var toAnalysis = new URLSearchParams({ view: "analysis" });
    if (app) { toAlerts.set("app", app); toAnalysis.set("app", app); }
    if (range && viewOf(location.search) === "analysis") toAnalysis.set("range", range);
    tabs.querySelector("[data-view=alerts]").setAttribute("href", toAlerts.toString() ? "/?" + toAlerts : "/");
    tabs.querySelector("[data-view=analysis]").setAttribute("href", "/?" + toAnalysis);
  }

  function show(name) {
    Object.keys(views).forEach(function (key) { views[key].el.hidden = key !== name; });
    document.querySelectorAll("[data-for-view]").forEach(function (el) { el.hidden = el.dataset.forView !== name; });
    tabs.querySelectorAll("a[data-view]").forEach(function (a) {
      var on = a.dataset.view === name;
      a.classList.toggle("active", on);
      if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    });
    if (name !== "alerts") document.title = "Incident Triage"; // the Alerts view puts its SEV1 count in the title
    syncTabs();
  }

  // The address has changed: show its view and have it load. how.byLink: a click, not back / forward.
  function apply(how) {
    var name = viewOf(location.search);
    show(name);
    views[name].load(how);
  }

  function go(href) {
    var target = new URL(href, location.href);
    var address = target.pathname + target.search;
    if (address !== location.pathname + location.search) history.pushState(null, "", address);
    apply({ byLink: true });
  }

  // Links inside the dashboard ("/?..."): tabs, applications, time ranges, "More details".
  document.addEventListener("click", function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target.closest && e.target.closest("a[href]");
    if (!a || a.target || a.hasAttribute("download")) return;
    var target = new URL(a.href, location.href);
    if (target.origin !== location.origin || target.pathname !== "/") return; // an alert's own page, or another site
    e.preventDefault();
    go(target.href);
  });
  window.addEventListener("popstate", function () { apply({ byLink: false }); });

  Triage.register = function (name, view) { views[name] = view; };
  Triage.sync = syncTabs; // a view changed the address itself (the Alerts filters)
  Triage.active = function (name) { return viewOf(location.search) === name; };
  Triage.start = function () { show(viewOf(location.search)); };
})();
