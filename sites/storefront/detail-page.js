/**
 * FreeAppStore per-app detail page — interactive layer.
 *
 * Loaded by templates/app-detail.html. Reads the app's id from a JSON island
 * (<script type="application/json" id="page-data">) so the page can be a
 * pure static document with no inline JS — CSP stays locked (script-src
 * 'self' + the theme-bootstrap hash, no 'unsafe-inline').
 */
(function () {
  // ── Page data from JSON island ──
  var APP_ID = "";
  try {
    var raw = document.getElementById("page-data")?.textContent;
    if (raw) APP_ID = (JSON.parse(raw) || {}).id || "";
  } catch (e) {}
  if (!APP_ID) return;

  // iPadOS may advertise a Mac and acquire a fine pointer with a trackpad.
  var previewMedia = typeof window.matchMedia === "function"
    ? window.matchMedia("(min-width: 900px) and (hover: hover) and (pointer: fine)") : { matches: false };
  var device = typeof navigator === "undefined" ? {} : navigator;
  var mobileDevice = /Android|iPad|iPhone|iPod|Mobile|Tablet/i.test(device.userAgent || "") ||
    (device.platform === "MacIntel" && device.maxTouchPoints > 1);
  var previewVisible = false;
  function updatePreview() {
    previewVisible = previewMedia.matches && !mobileDevice;
    if (!document.documentElement || typeof document.querySelector !== "function") return;
    document.documentElement.classList.toggle("app-preview-desktop", previewVisible);
    var iframe = document.querySelector(".phone-frame iframe");
    if (!iframe) return;
    if (previewVisible) {
      var source = iframe.getAttribute("data-src");
      if (source && !iframe.getAttribute("src")) iframe.src = source;
    } else iframe.removeAttribute("src");
  }
  updatePreview();
  if (previewMedia.addEventListener) previewMedia.addEventListener("change", updatePreview);
  else if (previewMedia.addListener) previewMedia.addListener(updatePreview);

  // ── Reload-preview button (refreshes the embedded app iframe) ──
  document.querySelectorAll('[data-action="reload-preview"]').forEach(function (btn) {
    btn.addEventListener("click", function () {
      var iframe = document.querySelector(".phone-frame iframe");
      if (!iframe || !previewVisible || !iframe.getAttribute("src")) return;
      var url = new URL(iframe.src);
      url.searchParams.set("_r", Date.now().toString(36));
      iframe.src = url.toString();
    });
  });

  // ── Platform vote ──
  // This mirrors the authenticated card vote behaviour on the storefront.
  var API = "https://api.freeappstore.online";
  var voteBtn = document.getElementById("rate-vote");
  var countEl = document.getElementById("vote-count");
  var statusEl = document.getElementById("rating-status");
  if (!voteBtn || !countEl || !statusEl) return;

  var count = null;
  var voted = false;

  function token() {
    try {
      var session = JSON.parse(localStorage.getItem("fas:session") || "null");
      return session && typeof session.token === "string" ? session.token : null;
    } catch (e) { return null; }
  }

  function triggerSignIn() {
    window.fasSignIn(); // auth.js
  }

  function setVoteState(nextVoted, nextCount) {
    voted = !!nextVoted;
    count = typeof nextCount === "number" ? nextCount : null;
    countEl.textContent = count === null ? "Unavailable" : String(count);
    voteBtn.setAttribute("aria-pressed", voted ? "true" : "false");
    voteBtn.classList.toggle("voted", voted);
  }

  var requestVersion = 0;
  var lastToken;
  function loadVotes() {
    var hydrationToken = token();
    lastToken = hydrationToken;
    var version = ++requestVersion;
    fetch(API + "/v1/store/votes", hydrationToken ? { headers: { Authorization: "Bearer " + hydrationToken } } : {})
      .then(function (r) {
        if (r.status === 401 && hydrationToken) return fetch(API + "/v1/store/votes");
        return r;
      })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (data) {
        if (version !== requestVersion) return;
        if (!data || !data.votes || typeof data.votes !== "object") return Promise.reject("invalid vote response");
        setVoteState(!!(data.voted && data.voted[APP_ID] === true), typeof data.votes[APP_ID] === "number" ? data.votes[APP_ID] : 0);
        voteBtn.disabled = false;
        statusEl.textContent = "";
      })
      .catch(function () {
        if (version !== requestVersion) return;
        setVoteState(false, null);
        voteBtn.disabled = false;
        statusEl.textContent = "Vote count unavailable. You can still vote.";
      });
  }
  loadVotes();
  if (typeof window.addEventListener === "function") window.addEventListener("fas:auth-ready", function () {
    if (token() !== lastToken) loadVotes();
  });

  voteBtn.addEventListener("click", function () {
    if (voteBtn.disabled) return;
    var authToken = token();
    if (!authToken) return triggerSignIn();

    var previousVoted = voted;
    // Ignore a pending refresh once this user has started a newer mutation.
    requestVersion++;
    var previousCount = count;
    var nextVoted = !previousVoted;
    var optimisticCount = previousCount === null ? null : Math.max(0, previousCount + (nextVoted ? 1 : -1));
    setVoteState(nextVoted, optimisticCount);
    voteBtn.disabled = true;
    statusEl.textContent = "Saving vote…";

    fetch(API + "/v1/store/apps/" + encodeURIComponent(APP_ID) + "/vote", {
      method: nextVoted ? "POST" : "DELETE",
      headers: { Authorization: "Bearer " + authToken }
    })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r.status); })
      .then(function (data) {
        setVoteState(!!data.voted, typeof data.count === "number" ? data.count : optimisticCount);
        statusEl.textContent = data.voted ? "Vote recorded." : "Vote removed.";
      })
      .catch(function (status) {
        setVoteState(previousVoted, previousCount);
        if (status === 401) {
          if (token() === authToken) {
            try { localStorage.removeItem("fas:session"); } catch (e) {}
          }
          statusEl.textContent = "Please sign in again to vote.";
          triggerSignIn();
        } else {
          statusEl.textContent = status === 429 ? "Too many votes at once. Please wait a minute and try again." : "Could not save your vote. Please try again.";
        }
      })
      .finally(function () { voteBtn.disabled = false; });
  });
})();
