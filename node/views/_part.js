// Fetching a live part of a page (?partial=1). The server labels each part with an ETag: the browser
// sends it back, gets an empty "not changed" answer when nothing happened, and the page is left alone.
window.Triage = (function () {
  "use strict";

  // Resolves to { html, etag }. `etag` is the same as last time when the part has not changed:
  // compare it before touching the page, and remember it only once the html has been put in.
  function fetchPart(url) {
    return fetch(url, { headers: { Accept: "text/html" }, credentials: "same-origin" }).then(function (res) {
      if (!res.ok) throw new Error(res.status);
      return res.text().then(function (html) { return { html: html, etag: res.headers.get("ETag") }; });
    });
  }

  // Show that a region is waiting only when its answer is slow: a quick update should not flicker.
  // Returns the function to call when the answer is in.
  function busy(region) {
    var timer = setTimeout(function () {
      region.classList.add("loading");
      if (!region.firstElementChild) { // a view that has not been shown yet: say so instead of staying blank
        var note = document.createElement("p");
        note.className = "muted";
        note.textContent = "Loading…";
        region.appendChild(note);
      }
    }, 250);
    return function () { clearTimeout(timer); region.classList.remove("loading"); };
  }

  return { fetchPart: fetchPart, busy: busy, modern: !!(window.fetch && window.URLSearchParams && window.history && history.pushState) };
})();
