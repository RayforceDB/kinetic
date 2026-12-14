/* Kinetic operations panel — read-only. No storage, no innerHTML, no remote resources. */
(function () {
  "use strict";

  var ENDPOINT = "/api/status";
  var POLL_MS = 5000;
  var TIMEOUT_MS = 4500;
  var STALE_MS = 30000;
  // A snapshot older than this (client clock, since receipt) is no longer treated as current.
  var SNAPSHOT_FRESH_MS = 12000;
  var MAX_ROWS = 400;

  var STATES = ["queued", "granted", "finished", "refused", "failed"];
  var STATE_ORDER = { granted: 0, queued: 1, failed: 2, refused: 3, finished: 4 };
  var ROLES = ["code", "test", "review", "unknown"];
  var SVGNS = "http://www.w3.org/2000/svg";

  var model = {
    snap: null,          // last valid snapshot
    receivedAt: 0,       // client ms when snap arrived
    lastError: null,     // string, or null when last poll succeeded
    lastAttemptAt: 0,
    failures: 0,
    dropped: 0,          // malformed entries ignored in last snapshot
    inFlight: false
  };

  var filters = { state: "", role: "", node: "", id: "" };
  var timer = 0;

  /* ── DOM helpers ─────────────────────────────────────── */

  function $(id) { return document.getElementById(id); }

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
        var v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === "text") el.textContent = String(v);
        else if (k === "class") el.className = v;
        else el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }

  function s(tag, attrs) {
    var el = document.createElementNS(SVGNS, tag);
    for (var k in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, k)) el.setAttribute(k, String(attrs[k]));
    }
    return el;
  }

  function append(el, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) { child.forEach(function (c) { append(el, c); }); return; }
    if (typeof child === "string" || typeof child === "number") el.appendChild(document.createTextNode(String(child)));
    else el.appendChild(child);
  }

  function setText(id, text) {
    var el = $(id);
    if (el.textContent !== text) el.textContent = text;
  }

  /* ── Formatting ──────────────────────────────────────── */

  function fmtAge(ms) {
    if (ms < 0) ms = 0;
    var sec = Math.floor(ms / 1000);
    if (sec < 2) return "just now";
    if (sec < 60) return sec + "s ago";
    var min = Math.floor(sec / 60);
    if (min < 60) return min + "m " + (sec % 60) + "s ago";
    var hr = Math.floor(min / 60);
    if (hr < 48) return hr + "h " + (min % 60) + "m ago";
    return Math.floor(hr / 24) + "d ago";
  }

  function pad(n) { return n < 10 ? "0" + n : String(n); }

  function fmtClock(ms) {
    var d = new Date(ms);
    if (isNaN(d.getTime())) return "—";
    return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
  }

  function cap(str) { return str ? str.charAt(0).toUpperCase() + str.slice(1) : str; }

  function isNum(v) { return typeof v === "number" && isFinite(v); }

  /* ── Validation ──────────────────────────────────────── */

  function numOrNull(v) { return isNum(v) ? v : null; }

  function parseSnapshot(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Response is not an object");
    if (!isNum(raw.now)) throw new Error("Response has no valid 'now'");
    if (!Array.isArray(raw.nodes)) throw new Error("Response has no 'nodes' list");
    if (!Array.isArray(raw.jobs)) throw new Error("Response has no 'jobs' list");

    var dropped = 0;
    var seenNodes = Object.create(null);
    var nodes = [];
    raw.nodes.forEach(function (n) {
      if (!n || typeof n.node !== "string" || n.node === "" || seenNodes[n.node]) { dropped++; return; }
      seenNodes[n.node] = true;
      nodes.push({
        node: n.node,
        seen: numOrNull(n.seen),
        provider: typeof n.provider === "string" ? n.provider : "",
        paused: typeof n.paused === "boolean" ? n.paused : null,
        held: numOrNull(n.held),
        limit: numOrNull(n.limit),
        available: numOrNull(n.available)
      });
    });
    nodes.sort(function (a, b) { return a.node < b.node ? -1 : a.node > b.node ? 1 : 0; });

    var jobs = [];
    raw.jobs.forEach(function (j) {
      if (!j || typeof j.id !== "string" || j.id === "") { dropped++; return; }
      jobs.push({
        id: j.id,
        node: typeof j.node === "string" ? j.node : "",
        role: typeof j.role === "string" && j.role ? j.role : "unknown",
        state: typeof j.state === "string" && j.state ? j.state : "unknown"
      });
    });

    return { now: raw.now, nodes: nodes, jobs: jobs, dropped: dropped };
  }

  /* ── Derived state ───────────────────────────────────── */

  function serverNow() {
    return model.snap.now + (Date.now() - model.receivedAt);
  }

  function snapshotCurrent() {
    return !!model.snap && model.lastError === null && (Date.now() - model.receivedAt) <= SNAPSHOT_FRESH_MS;
  }

  // Status precedence: a stale or never-seen node's pause/capacity fields are history, not state.
  function nodeStatus(n, now) {
    if (n.seen === null) return "never";
    if (now - n.seen > STALE_MS) return "stale";
    if (n.paused === true) return "paused";
    if (n.paused === null) return "unknown";
    return "live";
  }

  var STATUS_LABEL = { live: "Live", paused: "Paused", stale: "Stale", unknown: "Unknown", never: "Never seen" };

  function jobCounts(jobs) {
    var c = { total: jobs.length, other: 0 };
    STATES.forEach(function (st) { c[st] = 0; });
    jobs.forEach(function (j) {
      if (Object.prototype.hasOwnProperty.call(STATE_ORDER, j.state)) c[j.state]++;
      else c.other++;
    });
    return c;
  }

  /* ── Rendering: connection + banner ──────────────────── */

  function renderConn() {
    var conn = $("conn");
    var state, label, detail;
    var offline = typeof navigator.onLine === "boolean" && !navigator.onLine;

    if (!model.snap && model.lastError === null) {
      state = "connecting"; label = "Connecting"; detail = "Waiting for first status";
    } else if (model.lastError !== null) {
      state = offline ? "offline" : "error";
      label = offline ? "Offline" : "Disconnected";
      detail = model.snap
        ? "Last update " + fmtAge(Date.now() - model.receivedAt)
        : "No data received";
    } else if (!snapshotCurrent()) {
      state = "error"; label = "Delayed";
      detail = "Last update " + fmtAge(Date.now() - model.receivedAt);
    } else {
      state = "live"; label = "Live";
      detail = "Updated " + fmtClock(model.snap.now) + " · server";
    }
    if (conn.getAttribute("data-state") !== state) conn.setAttribute("data-state", state);
    setText("conn-label", label);
    setText("conn-detail", detail);

    var banner = $("banner");
    var showBanner = state === "error" || state === "offline";
    banner.hidden = !showBanner;
    document.body.classList.toggle("is-frozen", showBanner && !!model.snap);
    if (showBanner) {
      if (model.snap) {
        setText("banner-title", label);
        setText("banner-text",
          "Showing the last snapshot from " + fmtClock(model.snap.now) + " (" + fmtAge(Date.now() - model.receivedAt) +
          "). Availability is withheld until a fresh status arrives." +
          (model.lastError ? " Reason: " + model.lastError + "." : "") + " Retrying every 5 s.");
      } else {
        setText("banner-title", "No status");
        setText("banner-text",
          "Could not load " + ENDPOINT + (model.lastError ? ": " + model.lastError : "") +
          ". Nothing is shown until the coordinator answers. Retrying every 5 s.");
      }
    }
  }

  /* ── Rendering: summary ──────────────────────────────── */

  function setMetric(id, value, isVoid) {
    var el = $(id);
    el.textContent = "";
    append(el, value);
    el.classList.toggle("is-void", !!isVoid);
  }

  function renderSummary() {
    var snap = model.snap;
    var q = $("m-queue");

    if (!snap) {
      setMetric("m-available", "—", true);
      setText("m-available-note", model.lastError ? "No data" : "Waiting for status");
      setMetric("m-held", "—", true); setText("m-held-note", " ");
      setMetric("m-nodes", "—", true); setText("m-nodes-note", " ");
      renderQueue(q, null);
      return;
    }

    var now = serverNow();
    var current = snapshotCurrent();
    var counts = { live: 0, paused: 0, stale: 0, unknown: 0, never: 0 };
    var avail = 0, availFrom = 0, held = 0, limit = 0, capKnown = 0;

    snap.nodes.forEach(function (n) {
      var st = nodeStatus(n, now);
      counts[st]++;
      if (st === "live" && isNum(n.available)) { avail += Math.max(0, n.available); availFrom++; }
      if ((st === "live" || st === "paused" || st === "unknown") && isNum(n.held) && isNum(n.limit)) {
        held += n.held; limit += n.limit; capKnown++;
      }
    });

    var total = snap.nodes.length;

    if (!current) {
      setMetric("m-available", "—", true);
      setText("m-available-note", "Withheld · data not current");
    } else if (total === 0) {
      setMetric("m-available", "—", true);
      setText("m-available-note", "No nodes registered");
    } else if (availFrom === 0) {
      setMetric("m-available", "0", false);
      setText("m-available-note", "No live, unpaused node reports capacity");
    } else {
      setMetric("m-available", String(avail), false);
      setText("m-available-note", "From " + availFrom + " of " + total + " node" + (total === 1 ? "" : "s") + " · live & unpaused");
    }

    if (capKnown === 0) {
      setMetric("m-held", "—", true);
      setText("m-held-note", total === 0 ? " " : "No recent capacity reports");
    } else {
      setMetric("m-held", [String(held), h("span", { class: "of", text: " / " + limit })], !current);
      setText("m-held-note", (current ? "" : "Last known · ") + "Recently seen nodes");
    }

    setMetric("m-nodes", [String(counts.live), h("span", { class: "of", text: " / " + total })], total === 0 || !current);
    var parts = [];
    if (counts.paused) parts.push(counts.paused + " paused");
    if (counts.stale) parts.push(counts.stale + " stale");
    if (counts.unknown) parts.push(counts.unknown + " unknown");
    if (counts.never) parts.push(counts.never + " never seen");
    setText("m-nodes-note", (current || total === 0 ? "" : "Last known · ") + (total === 0 ? "None registered" : parts.length ? parts.join(" · ") : "All live"));

    renderQueue(q, jobCounts(snap.jobs));
  }

  function renderQueue(q, c) {
    var items = STATES.map(function (st) {
      var n = c ? c[st] : null;
      return h("div", { class: "q-" + st + (n === 0 ? " is-zero" : "") },
        h("dt", { text: st }),
        h("dd", { text: n === null ? "—" : String(n) }));
    });
    q.replaceChildren.apply(q, items);
  }

  /* ── Rendering: nodes ────────────────────────────────── */

  function bar(heldN, limitN) {
    var svg = s("svg", { class: "bar", viewBox: "0 0 200 10", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" });
    svg.appendChild(s("rect", { class: "bar-track", x: 0.5, y: 0.5, width: 199, height: 9 }));
    if (isNum(heldN) && isNum(limitN) && limitN > 0) {
      var frac = Math.max(0, Math.min(1, heldN / limitN));
      if (frac > 0) svg.appendChild(s("rect", { class: "bar-held", x: 0, y: 0, width: (200 * frac).toFixed(2), height: 10 }));
      if (limitN > 1 && limitN <= 32) {
        for (var i = 1; i < limitN; i++) {
          var x = (200 * i / limitN).toFixed(2);
          svg.appendChild(s("line", { class: "bar-tick", x1: x, x2: x, y1: 0, y2: 10 }));
        }
      }
    }
    return svg;
  }

  function nodeCard(n, now, current, perNode) {
    var st = nodeStatus(n, now);
    var countable = current && st === "live" && isNum(n.available);
    var big, note, warn = false;

    if (st === "never") {
      big = "—"; note = "Never reported to the coordinator";
    } else if (!current) {
      big = "—";
      note = isNum(n.available) ? "Last known " + n.available + " · not current" : "Not current";
    } else if (st === "stale") {
      big = "—"; warn = true;
      note = "No report for over 30 s" + (isNum(n.available) ? " · last known " + n.available + ", not counted" : "");
    } else if (st === "paused") {
      big = "—"; warn = true;
      note = "Paused · not counted" + (isNum(n.available) ? " (reports " + n.available + ")" : "");
    } else if (st === "unknown") {
      big = "—"; warn = true;
      note = "Pause state unknown · not counted" + (isNum(n.available) ? " (reports " + n.available + ")" : "");
    } else if (!isNum(n.available)) {
      big = "—"; note = "Capacity not reported";
    } else {
      big = String(n.available);
      note = n.available === 0 ? "At limit" : " ";
    }

    var ratio = (isNum(n.held) ? n.held : "—") + " / " + (isNum(n.limit) ? n.limit : "—") + " held";
    var seenText = n.seen === null ? "Never seen" : "Seen " + fmtAge(now - n.seen);
    var jc = perNode[n.node] || { queued: 0, granted: 0 };

    var label = "Node " + n.node + ", " + STATUS_LABEL[st] + ", " +
      (countable ? n.available + " available" : "availability not counted");

    return h("article", { class: "node", "data-status": st, "aria-label": label },
      h("div", { class: "node-head" },
        h("div", null,
          h("div", { class: "node-id", text: n.node }),
          h("div", { class: "node-provider", text: n.provider || "Provider not reported" })),
        h("span", { class: "badge badge-" + st, text: (current || st === "never" ? "" : "Was ") + STATUS_LABEL[st] })),
      h("div", { class: "cap" },
        h("div", { class: "cap-row" },
          h("div", { class: "cap-avail" },
            h("span", { class: "cap-num" + (countable ? "" : " is-void"), text: big }),
            h("span", { class: "cap-label", text: "available" })),
          h("span", { class: "cap-ratio", text: ratio })),
        bar(n.held, n.limit),
        h("div", { class: "cap-note" + (warn ? " is-warn" : ""), text: note })),
      h("div", { class: "node-foot" },
        h("span", { text: seenText, title: n.seen === null ? null : "Server time " + fmtClock(n.seen) }),
        h("span", null,
          h("b", { text: String(jc.queued) }), " queued · ",
          h("b", { class: jc.granted ? "hot" : null, text: String(jc.granted) }), " granted")));
  }

  function renderNodes() {
    var wrap = $("nodes");
    var snap = model.snap;
    if (!snap) {
      wrap.replaceChildren(h("div", { class: "empty" },
        h("strong", { text: model.lastError ? "No data" : "Loading" }),
        model.lastError ? "Node status is unavailable until the coordinator responds." : "Requesting status from the coordinator…"));
      setText("nodes-meta", "");
      return;
    }
    if (snap.nodes.length === 0) {
      wrap.replaceChildren(h("div", { class: "empty" },
        h("strong", { text: "No nodes" }),
        "The coordinator reports no registered nodes. Capacity will appear here when a node connects."));
      setText("nodes-meta", "0 nodes");
      return;
    }
    var now = serverNow();
    var current = snapshotCurrent();
    var perNode = Object.create(null);
    snap.jobs.forEach(function (j) {
      var p = perNode[j.node] || (perNode[j.node] = { queued: 0, granted: 0 });
      if (j.state === "queued") p.queued++;
      else if (j.state === "granted") p.granted++;
    });
    wrap.replaceChildren.apply(wrap, snap.nodes.map(function (n) { return nodeCard(n, now, current, perNode); }));
    setText("nodes-meta", snap.nodes.length + " node" + (snap.nodes.length === 1 ? "" : "s") + " · stale after 30 s");
  }

  /* ── Rendering: jobs ─────────────────────────────────── */

  var chipEls = {};

  function buildChips() {
    var wrap = $("state-chips");
    var defs = [{ key: "", label: "All" }].concat(STATES.map(function (st) { return { key: st, label: cap(st) }; }));
    defs.push({ key: "__other", label: "Other" });
    defs.forEach(function (d) {
      var n = h("span", { class: "n", text: "0" });
      var b = h("button", { type: "button", class: "chip", "aria-pressed": d.key === filters.state ? "true" : "false", "data-key": d.key },
        h("span", { text: d.label }), n);
      b.addEventListener("click", function () {
        filters.state = d.key;
        updateChipPressed();
        renderJobs();
      });
      chipEls[d.key] = { btn: b, n: n };
      wrap.appendChild(b);
    });
  }

  function updateChipPressed() {
    for (var k in chipEls) chipEls[k].btn.setAttribute("aria-pressed", k === filters.state ? "true" : "false");
  }

  function updateChipCounts(c) {
    for (var k in chipEls) {
      var v = !c ? "—" : k === "" ? c.total : k === "__other" ? c.other : c[k];
      chipEls[k].n.textContent = String(v);
    }
    // Hide "Other" unless the coordinator sends an unrecognised state or it is selected.
    chipEls.__other.btn.hidden = !(c && c.other > 0) && filters.state !== "__other";
  }

  var nodeOptionsKey = null;

  function updateNodeSelect() {
    var sel = $("f-node");
    var names = Object.create(null);
    if (model.snap) {
      model.snap.nodes.forEach(function (n) { names[n.node] = true; });
      model.snap.jobs.forEach(function (j) { if (j.node) names[j.node] = true; });
    }
    if (filters.node) names[filters.node] = true; // keep the active selection selectable
    var list = Object.keys(names).sort();
    var key = list.join("\n");
    if (key === nodeOptionsKey) return;
    nodeOptionsKey = key;
    var opts = [h("option", { value: "", text: "All nodes" })].concat(list.map(function (n) {
      return h("option", { value: n, text: n });
    }));
    sel.replaceChildren.apply(sel, opts);
    sel.value = filters.node;
  }

  function matches(j) {
    if (filters.state === "__other") { if (Object.prototype.hasOwnProperty.call(STATE_ORDER, j.state)) return false; }
    else if (filters.state && j.state !== filters.state) return false;
    if (filters.role) {
      var r = ROLES.indexOf(j.role) >= 0 ? j.role : "unknown";
      if (r !== filters.role) return false;
    }
    if (filters.node && j.node !== filters.node) return false;
    if (filters.id && j.id.toLowerCase().indexOf(filters.id) === -1) return false;
    return true;
  }

  function stateCell(j) {
    var known = Object.prototype.hasOwnProperty.call(STATE_ORDER, j.state);
    var td = h("td", { class: "c-state" },
      h("span", { class: "tag tag-" + (known ? j.state : "other"), text: j.state }));
    if (j.state === "granted") td.appendChild(h("span", { class: "sub", text: "Awaiting confirmation" }));
    return td;
  }

  function renderJobs() {
    var body = $("jobs-body");
    var snap = model.snap;
    var c = snap ? jobCounts(snap.jobs) : null;
    updateChipCounts(c);
    updateNodeSelect();
    $("f-reset").disabled = !(filters.state || filters.role || filters.node || filters.id);

    function emptyRow(text) {
      body.replaceChildren(h("tr", { class: "is-empty" }, h("td", { colspan: "4", text: text })));
    }

    if (!snap) {
      emptyRow(model.lastError ? "No job data — the coordinator has not responded." : "Loading jobs…");
      setText("jobs-meta", "");
      return;
    }
    if (snap.jobs.length === 0) {
      emptyRow("No jobs reported by the coordinator.");
      setText("jobs-meta", "0 jobs");
      return;
    }

    var now = serverNow();
    var statusByNode = Object.create(null);
    snap.nodes.forEach(function (n) { statusByNode[n.node] = nodeStatus(n, now); });

    var list = snap.jobs.filter(matches);
    list.sort(function (a, b) {
      var oa = Object.prototype.hasOwnProperty.call(STATE_ORDER, a.state) ? STATE_ORDER[a.state] : 5;
      var ob = Object.prototype.hasOwnProperty.call(STATE_ORDER, b.state) ? STATE_ORDER[b.state] : 5;
      if (oa !== ob) return oa - ob;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    var meta = "Showing " + Math.min(list.length, MAX_ROWS) + " of " + snap.jobs.length;
    if (list.length > MAX_ROWS) meta += " · refine filters to see more";
    if (model.dropped) meta += " · " + model.dropped + " malformed entr" + (model.dropped === 1 ? "y" : "ies") + " ignored";
    setText("jobs-meta", meta);

    if (list.length === 0) {
      emptyRow("No jobs match the current filters.");
      return;
    }

    var rows = list.slice(0, MAX_ROWS).map(function (j) {
      var nst = j.node ? statusByNode[j.node] : undefined;
      var nodeTd = h("td", { class: "c-node", "data-label": "Node" },
        j.node ? h("span", { text: j.node }) : h("span", { class: "node-missing", text: "unassigned" }));
      if (j.node && nst === undefined) nodeTd.appendChild(h("span", { class: "sub", text: "Not in node list" }));
      else if (nst && nst !== "live") nodeTd.appendChild(h("span", { class: "sub", text: "Node " + STATUS_LABEL[nst].toLowerCase() }));
      return h("tr", null,
        h("td", { class: "c-id" }, j.id),
        stateCell(j),
        h("td", { class: "c-role", "data-label": "Role", text: j.role }),
        nodeTd);
    });
    body.replaceChildren.apply(body, rows);
  }

  /* ── Render all ──────────────────────────────────────── */

  function render() {
    renderConn();
    renderSummary();
    renderNodes();
    renderJobs();
    setText("foot-server", model.snap ? "Server clock " + fmtClock(serverNow()) : "");
  }

  /* ── Polling ─────────────────────────────────────────── */

  function describeError(err) {
    if (!err) return "unknown error";
    if (err.name === "AbortError") return "request timed out";
    if (err.name === "TypeError") return "network error";
    return err.message || String(err);
  }

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(poll, Math.max(0, delay));
  }

  function poll() {
    if (model.inFlight) return;
    model.inFlight = true;
    var started = Date.now();
    model.lastAttemptAt = started;
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    var kill = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : 0;

    fetch(ENDPOINT, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { Accept: "application/json" },
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.json().catch(function () { throw new Error("invalid JSON"); });
    }).then(function (raw) {
      var snap = parseSnapshot(raw);
      model.snap = snap;
      model.dropped = snap.dropped;
      model.receivedAt = Date.now();
      model.lastError = null;
      model.failures = 0;
    }).catch(function (err) {
      model.lastError = describeError(err);
      model.failures++;
    }).then(function () {
      clearTimeout(kill);
      model.inFlight = false;
      render();
      schedule(POLL_MS - (Date.now() - started));
    });
  }

  /* ── Wiring ──────────────────────────────────────────── */

  function init() {
    buildChips();

    $("f-role").addEventListener("change", function (e) { filters.role = e.target.value; renderJobs(); });
    $("f-node").addEventListener("change", function (e) { filters.node = e.target.value; nodeOptionsKey = null; renderJobs(); });
    $("f-id").addEventListener("input", function (e) { filters.id = e.target.value.trim().toLowerCase(); renderJobs(); });
    $("f-reset").addEventListener("click", function () {
      filters.state = ""; filters.role = ""; filters.node = ""; filters.id = "";
      $("f-role").value = ""; $("f-id").value = ""; nodeOptionsKey = null;
      updateChipPressed();
      renderJobs();
      $("f-node").value = "";
    });

    window.addEventListener("online", function () { schedule(0); });
    window.addEventListener("offline", render);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && Date.now() - model.lastAttemptAt >= POLL_MS) schedule(0);
    });

    // Ages and freshness advance between polls; nothing here touches focusable controls.
    setInterval(function () {
      renderConn();
      renderSummary();
      renderNodes();
      setText("foot-server", model.snap ? "Server clock " + fmtClock(serverNow()) : "");
    }, 1000);

    render();
    poll();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
