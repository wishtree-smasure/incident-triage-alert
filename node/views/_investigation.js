// An alert's page: updates in place while the AI investigation is waiting or running (progress, trace,
// verdict), instead of loading the whole page again every few seconds.
(function () {
  "use strict";
  var ACTIVE_MS = 3000; // while the AI is waiting or working
  var IDLE_MS = 30000; // otherwise: repeats of the alert, or an investigation started elsewhere
  var region = document.getElementById("inv-region");
  if (!region || !window.Triage || !Triage.modern) return; // very old browser: the <noscript> refresh does the job

  var url = "/investigations/" + encodeURIComponent(region.dataset.id) + "?partial=1";
  var lastEtag = null, timer = null, requestNo = 0;

  function state() {
    var live = document.getElementById("inv-live");
    return live ? live.dataset.state : "";
  }
  function active() { return state() === "running" || state() === "waiting"; }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(refresh, active() ? ACTIVE_MS : IDLE_MS);
  }

  function refresh() {
    if (document.hidden) return schedule();
    var mine = ++requestNo;
    return Triage.fetchPart(url)
      .then(function (part) {
        if (mine !== requestNo) return;
        if (part.etag && part.etag === lastEtag) return; // nothing changed: leave the page alone
        // Not while text in it is selected (someone is copying a stack trace or a result).
        var selection = window.getSelection && window.getSelection();
        if (selection && !selection.isCollapsed && region.contains(selection.anchorNode)) return;
        // Keep what the reader opened, and the keyboard focus, across the update.
        var open = new Set();
        region.querySelectorAll(".trace-step[id] details[open]").forEach(function (d) { open.add(d.closest(".trace-step").id); });
        var focused = document.activeElement && region.contains(document.activeElement) ? document.activeElement : null;
        var focusStep = focused && focused.closest(".trace-step[id]");
        region.innerHTML = part.html;
        lastEtag = part.etag;
        open.forEach(function (id) {
          var step = document.getElementById(id);
          var details = step && step.querySelector("details");
          if (details) details.open = true;
        });
        if (focusStep) {
          var again = document.getElementById(focusStep.id);
          var summary = again && again.querySelector("summary");
          if (summary) summary.focus();
        }
      })
      .catch(function () { /* offline or restarting: try again next time */ })
      .then(schedule);
  }

  // The button that starts an AI investigation: start it without leaving the page.
  region.addEventListener("submit", function (e) {
    var form = e.target;
    if (!form.matches || !form.matches("form.investigate")) return;
    e.preventDefault();
    var button = form.querySelector("button");
    if (button) { button.disabled = true; button.textContent = "Starting…"; }
    fetch(form.action, { method: "POST", credentials: "same-origin", redirect: "follow" })
      .then(function (res) { if (!res.ok) throw new Error(res.status); return refresh(); })
      .catch(function () { form.submit(); }); // let the browser do it, so any error is shown
  });

  document.addEventListener("visibilitychange", function () { if (!document.hidden) refresh(); });
  schedule();
})();
