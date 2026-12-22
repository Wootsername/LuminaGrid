// Run: node --test test/dashboard-map-browser.test.js
// Real headless Chromium browser integration test for dashboard.html + css/style.css +
// js/dashboard.js + js/engineering-preview.js + real Leaflet 1.9.4 + OpenStreetMap tiles.
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const read = rel => fs.readFileSync(path.join(root, rel), "utf8");
const browser = [
  process.env.LUMINAGRID_TEST_BROWSER,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(file => file && fs.existsSync(file));

function startStaticServer() {
  const mime = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
  };
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/__offline_preview") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "preview_offline" }));
        return;
      }
      if (urlPath === "/__test_dashboard.html") {
        let html = read("dashboard.html");
        // Keep real Leaflet CSS/JS and real dashboard.js + engineering-preview.js + style.css,
        // substituting only Firebase SDK/config with an authenticated read-only 5-node fixture
        // and an intentionally unavailable preview endpoint (503) so both offline-preview resilience
        // AND real Leaflet + OSM tile loading are verified in headless Chrome.
        const fixtureScript = `<script>
          window.__testErrors = [];
          window.addEventListener("error", e => window.__testErrors.push({ type: "error", message: e.message, stack: e.error && e.error.stack || "" }));
          window.addEventListener("unhandledrejection", e => window.__testErrors.push({ type: "rejection", message: String(e.reason) }));
          window.LUMINAGRID_PREVIEW_URL = location.origin + "/__offline_preview";
          window.setInterval = () => 0;
          sessionStorage.setItem("luminagrid_role", "electrician");
          sessionStorage.setItem("luminagrid_name", "Test Electrician");
          const _nowIso = new Date().toISOString();
          const _store = {
            authz: { "test-electrician-uid": { user_id: "u1", role: "electrician", status: "Active" } },
            user: { u1: { user_id: "u1", role: "electrician", status: "Active", full_name: "Test Electrician", email: "electrician@luminagrid.test" } },
            streetlight: {
              1: { streetlight_id: 1, node_id: "NODE-001", pole_number: "P-001", location: "Guadalupe Pole 1", status: "Offline", last_seen: null, latitude: 10.3201, longitude: 123.8841 },
              2: { streetlight_id: 2, node_id: "NODE-002", pole_number: "P-002", location: "Guadalupe Pole 2", status: "Active", last_seen: _nowIso, latitude: 10.3205, longitude: 123.8846 },
              3: { streetlight_id: 3, node_id: "NODE-003", pole_number: "P-003", location: "Guadalupe Pole 3", status: "Active", last_seen: _nowIso, latitude: 10.3210, longitude: 123.8850 },
              4: { streetlight_id: 4, node_id: "NODE-004", pole_number: "P-004", location: "Guadalupe Pole 4", status: "Faulty", last_seen: _nowIso, latitude: 10.3215, longitude: 123.8854 },
              5: { streetlight_id: 5, node_id: "NODE-005", pole_number: "P-005", location: "Guadalupe Pole 5", status: "Active", last_seen: _nowIso, latitude: 10.3220, longitude: 123.8858 }
            },
            sensor_reading: {
              1: null,
              2: { r2: { timestamp: _nowIso, streetlight_id: 2, voltage: 12.1, current: 1.5, power_consumption: 18.15, ambient_light: 1, light_status: "ON" } }
            },
            system_config: { heartbeat_timeout_minutes: 10 },
            fault_report: {}
          };
          window.auth = {
            onAuthStateChanged(cb) { setTimeout(() => cb({ uid: "test-electrician-uid", email: "electrician@luminagrid.test" }), 0); },
            signOut: async () => {}
          };
          window.db = {
            ref(p) {
              const q = {
                orderByChild() { return q; }, startAt() { return q; }, endAt() { return q; }, limitToLast() { return q; },
                equalTo() { return q; },
                async once() {
                  const v = p.split("/").reduce((a, k) => a?.[k], _store);
                  return { val: () => (v == null ? null : JSON.parse(JSON.stringify(v))), exists: () => v != null };
                }
              };
              return q;
            }
          };
        </script>`;
        const probeScript = `<script>
          (async () => {
            await new Promise(r => setTimeout(r, 2500));
            const mapEl = document.getElementById("map");
            const mapRect = mapEl ? mapEl.getBoundingClientRect() : null;
            const tiles = [...document.querySelectorAll(".leaflet-tile")];
            const loadedTiles = tiles.filter(img => img.complete && img.naturalWidth > 0).length;
            const zoomCtrl = !!document.querySelector(".leaflet-control-zoom");
            const markers = document.querySelectorAll(".marker-dot").length;
            const kpiTotal = document.getElementById("kpiTotal")?.textContent?.trim();
            const kpiActive = document.getElementById("kpiActive")?.textContent?.trim();
            const kpiFaults = document.getElementById("kpiFaults")?.textContent?.trim();
            const kpiOffline = document.getElementById("kpiOffline")?.textContent?.trim();
            const listText = document.getElementById("nodeList")?.textContent || "";

            // Click P-001
            window.showNodeDetail && window.showNodeDetail("1");
            await new Promise(r => setTimeout(r, 300));
            const p001DetailVisible = getComputedStyle(document.getElementById("nodeDetailView")).display !== "none";
            const p001Pole = document.getElementById("detailPoleNo")?.textContent?.trim();
            const p001Conn = document.getElementById("detailConnection")?.textContent?.trim();
            const p001PreviewDisplay = getComputedStyle(document.getElementById("engineeringPreviewPanel")).display;
            const p001PreviewBadge = document.getElementById("engPreviewConnBadge")?.textContent?.trim();

            // Click P-002
            window.showNodeDetail && window.showNodeDetail("2");
            await new Promise(r => setTimeout(r, 150));
            const p002Pole = document.getElementById("detailPoleNo")?.textContent?.trim();
            const p002Conn = document.getElementById("detailConnection")?.textContent?.trim();
            const p002PreviewDisplay = getComputedStyle(document.getElementById("engineeringPreviewPanel")).display;

            const out = document.createElement("pre");
            out.id = "map-browser-result";
            out.textContent = JSON.stringify({
              errors: window.__testErrors,
              hasLeaflet: typeof window.L === "object",
              mapWidth: mapRect ? Math.round(mapRect.width) : 0,
              mapHeight: mapRect ? Math.round(mapRect.height) : 0,
              zoomCtrl,
              tileCount: tiles.length,
              loadedTiles,
              markers,
              kpiTotal, kpiActive, kpiFaults, kpiOffline,
              stuckLoading: listText.includes("Loading..."),
              p001DetailVisible, p001Pole, p001Conn, p001PreviewDisplay, p001PreviewBadge,
              p002Pole, p002Conn, p002PreviewDisplay
            });
            document.body.append(out);
          })();
        </script>`;

        html = html
          .replace(/<script src="https:\/\/www\.gstatic\.com\/firebasejs\/[^"]+"><\/script>\s*/g, "")
          .replace(/<script src="js\/firebase-config\.js"><\/script>/, fixtureScript)
          .replace("</body>", probeScript + "\n</body>");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      const rel = urlPath.replace(/^\/+/, "");
      const filePath = path.resolve(root, rel);
      if (!filePath.startsWith(root) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "Content-Type": mime[path.extname(filePath)] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("Real headless browser loads Leaflet map, OpenStreetMap tiles, 5 markers, KPIs, and P-001/P-002 panels with zero uncaught errors", {
  skip: !browser && "Set LUMINAGRID_TEST_BROWSER to a Chromium executable",
  timeout: 45000,
}, async () => {
  const server = await startStaticServer();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumina-map-chrome-"));
  try {
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/__test_dashboard.html`;
    const run = await new Promise((resolve, reject) => {
      const child = spawn(browser, [
        "--headless=new",
        "--disable-gpu",
        "--disable-extensions",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${profileDir}`,
        "--window-size=1440,900",
        "--virtual-time-budget=8000",
        "--dump-dom",
        url,
      ], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", c => { stdout += c.toString("utf8"); });
      child.stderr.on("data", c => { stderr += c.toString("utf8"); });
      const killTimer = setTimeout(() => { try { child.kill(); } catch {} }, 25000);
      child.on("error", err => { clearTimeout(killTimer); reject(err); });
      child.on("close", code => { clearTimeout(killTimer); resolve({ status: code, stdout, stderr }); });
    });

    assert.equal(run.status, 0, run.stderr || `Chrome exited with ${run.status}`);
    const match = run.stdout.match(/<pre id="map-browser-result">([\s\S]*?)<\/pre>/);
    assert.ok(match, "Missing #map-browser-result in Chrome DOM output");
    const decoded = match[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    const r = JSON.parse(decoded);
    console.log("CHROME_BROWSER_VERIFY:", JSON.stringify(r));

    assert.deepEqual(r.errors, [], `Uncaught JS errors: ${JSON.stringify(r.errors)}`);
    assert.equal(r.hasLeaflet, true, "Leaflet must load");
    assert.ok(r.mapWidth > 300 && r.mapHeight > 300, `Map container collapsed: ${r.mapWidth}x${r.mapHeight}`);
    assert.equal(r.zoomCtrl, true, "Leaflet zoom controls must render");
    assert.ok(r.tileCount > 0, "OpenStreetMap tile elements must be created");
    assert.ok(r.loadedTiles > 0, `Expected loaded OpenStreetMap tiles, got ${r.loadedTiles}/${r.tileCount}`);
    assert.equal(r.markers, 5, "All 5 streetlight markers must render");
    assert.equal(r.kpiTotal, "5");
    assert.equal(r.kpiActive, "3");
    assert.equal(r.kpiFaults, "1");
    assert.equal(r.kpiOffline, "1");
    assert.equal(r.stuckLoading, false, "Streetlight Nodes must not stay stuck on Loading...");
    assert.equal(r.p001DetailVisible, true);
    assert.equal(r.p001Pole, "P-001");
    assert.equal(r.p001Conn, "OFFLINE");
    assert.equal(r.p001PreviewDisplay, "block");
    assert.equal(r.p001PreviewBadge, "DISCONNECTED");
    assert.equal(r.p002Pole, "P-002");
    assert.equal(r.p002Conn, "ONLINE");
    assert.equal(r.p002PreviewDisplay, "none");
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});
