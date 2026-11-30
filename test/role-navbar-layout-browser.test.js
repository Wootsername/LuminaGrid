// Run separately: node --test test/role-navbar-layout-browser.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");

const root = path.join(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");
const browser = [
  process.env.LUMINAGRID_TEST_BROWSER,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
].find(file => file && fs.existsSync(file));

test("Operational navbar aligns right, remains responsive, and leaves Super Admin untouched", {
  skip: !browser && "Set LUMINAGRID_TEST_BROWSER to a Chromium executable",
  timeout: 45000
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumina-navbar-"));
  try {
    const css = read("css/style.css").replace(/@import[^;]*;/g, "");
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head>
      <body class="role-admin">
        <div class="app-shell"><aside class="sidebar">
          <div class="brand">LuminaGrid</div>
          <nav class="nav-links" id="navLinks">
            <a href="dashboard.html" class="active"><span class="nav-icon"></span>Dashboard</a>
            <a href="energy_data.html"><span class="nav-icon"></span>Energy</a>
          </nav>
          <div class="user-chip">
            <div class="user-profile">
              <span class="user-avatar">JDL</span>
              <div class="user-profile-copy">
                <span id="userName">Jamie Dela Cruz</span>
                <span class="role-badge" id="userRole">Barangay / LGU Administrator</span>
              </div>
            </div>
            <button type="button" class="logout-btn" id="logoutLink">Logout</button>
          </div>
        </aside>
        <div class="modal-backdrop open" id="editNodeModal">
          <div class="card">
            <h2>Edit Monitoring Node</h2>
            <form><div class="field"><label>Node ID</label><input></div>
              <div><button type="button" class="btn btn-secondary" id="cancelEditNodeBtn">Cancel</button>
                <button type="submit" class="btn btn-amber">Save Changes</button></div>
            </form>
          </div>
        </div>
        </div>
      </body></html>`;
    const fixture = path.join(directory, "fixture.html");
    fs.writeFileSync(fixture, html);

    const inspect = width => {
      const probe = `
        setTimeout(async () => {
          try {
          let profileOpenCount = 0;
          window.openProfileModal = () => profileOpenCount++;
          configureRoleNavigation("admin");
          refreshOperationalNavPill("admin");
          const nav = document.querySelector(".nav-links");
          const role = document.getElementById("userRole");
          const close = document.getElementById("cancelEditNodeBtn");
          const indicator = nav.querySelector(".nav-pill-indicator");
          const activeX = indicator.style.getPropertyValue("--pill-x");
          const initialTransition = getComputedStyle(indicator).transition;
          const expectedActiveX = Math.round(
            nav.querySelector("a.active").getBoundingClientRect().left - nav.getBoundingClientRect().left
          ) + "px";
          await new Promise(resolve => requestAnimationFrame(resolve));
          const transitionAfterInit = getComputedStyle(indicator).transition;
          const targetLink = nav.querySelector('a[href="energy_data.html"]');
          targetLink.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
          const hoverX = indicator.style.getPropertyValue("--pill-x");
          nav.addEventListener("click", event => event.preventDefault(), { once: true });
          targetLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
          const clickX = indicator.style.getPropertyValue("--pill-x");
          nav.dispatchEvent(new PointerEvent("pointerleave"));
          const restoredX = indicator.style.getPropertyValue("--pill-x");
          const profileBlock = document.querySelector(".user-profile");
          profileBlock.querySelector(".user-avatar").click();
          profileBlock.querySelector("#userName").click();
          profileBlock.querySelector("#userRole").click();
          profileBlock.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          profileBlock.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
          const readStyles = () => ({
            navJustify: getComputedStyle(nav).justifyContent,
            navDisplay: getComputedStyle(nav).display,
            linkRadius: getComputedStyle(nav.querySelector("a")).borderRadius,
            hoverMotion: getComputedStyle(indicator).transition,
            roleWhitespace: getComputedStyle(role).whiteSpace,
            profileDisplay: getComputedStyle(profileBlock).display,
            chipBasis: getComputedStyle(document.querySelector(".user-chip")).flexBasis,
            modalClosePosition: getComputedStyle(close).position,
            modalCloseGlyph: getComputedStyle(close, "::before").content !== "none",
            profileRole: profileBlock.getAttribute("role"),
            profileTabIndex: profileBlock.getAttribute("tabindex"),
            nestedProfileButton: Boolean(profileBlock.querySelector(".profile-btn"))
          });
          const states = {};
          for (const roleClass of ["role-admin", "role-electrician", "role-finance", "role-super", ""]) {
            document.body.className = roleClass;
            states[roleClass || "unscoped"] = readStyles();
          }
          document.body.dataset.navResult = btoa(JSON.stringify({
            operational: states,
            superAdmin: states["role-super"],
            unscoped: states.unscoped,
            activeX,
            expectedActiveX,
            initialTransition,
            transitionAfterInit,
            hoverX,
            clickX,
            restoredX,
            profileOpenCount
          }));
          } catch (error) {
            document.body.dataset.navError = String(error && error.stack || error);
          }
        }, 0);
      `;
      const outputHtml = html.replace("</body>",
        `<script>sessionStorage.setItem("luminagrid_role", "admin");</script>
        <script>${read("js/profile.js")}</script><script>${read("js/utils.js")}</script>
        <script>${probe}</script></body>`);
      fs.writeFileSync(fixture, outputHtml);
      const run = spawnSync(browser, [
        "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
        "--disable-extensions", "--no-default-browser-check",
        "--user-data-dir=" + path.join(directory, "profile-" + width),
        "--window-size=" + width + ",900", "--virtual-time-budget=3000", "--dump-dom",
        pathToFileURL(fixture).href
      ], { encoding: "utf8", windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
      assert.ifError(run.error);
      assert.equal(run.status, 0, run.stderr);
      const encoded = run.stdout.match(/data-nav-result="([A-Za-z0-9+/=]+)"/);
      const error = run.stdout.match(/data-nav-error="([^"]+)"/);
      assert.ok(encoded, "Browser did not return navbar results: " + (error ? error[1] : run.stderr));
      return JSON.parse(Buffer.from(encoded[1], "base64").toString());
    };

    const desktop = inspect(1280);
    assert.equal(desktop.activeX, desktop.expectedActiveX);
    assert.equal(desktop.initialTransition, "none");
    assert.match(desktop.transitionAfterInit, /cubic-bezier\(0\.4, 0, 0\.2, 1\)/);
    assert.notEqual(desktop.activeX, desktop.hoverX);
    assert.equal(desktop.hoverX, desktop.clickX);
    assert.equal(desktop.activeX, desktop.restoredX);
    assert.equal(desktop.profileOpenCount, 5);
    for (const role of ["role-admin", "role-electrician", "role-finance"]) {
      assert.ok(["flex-end", "flow-end"].includes(desktop.operational[role].navJustify));
      assert.equal(desktop.operational[role].linkRadius, "999px");
      assert.match(desktop.operational[role].hoverMotion, /cubic-bezier\(0\.4, 0, 0\.2, 1\)/);
      assert.equal(desktop.operational[role].roleWhitespace, "nowrap");
      assert.equal(desktop.operational[role].modalClosePosition, "absolute");
      assert.equal(desktop.operational[role].modalCloseGlyph, true);
      assert.equal(desktop.operational[role].profileRole, "button");
      assert.equal(desktop.operational[role].profileTabIndex, "0");
      assert.equal(desktop.operational[role].nestedProfileButton, false);
    }
    assert.deepEqual(desktop.superAdmin, desktop.unscoped);

    const mobile = inspect(390);
    for (const role of ["role-admin", "role-electrician", "role-finance"]) {
      assert.equal(mobile.operational[role].navDisplay, "none");
      assert.notEqual(mobile.operational[role].profileDisplay, "none");
      assert.equal(mobile.operational[role].chipBasis, "100%");
      assert.equal(mobile.operational[role].roleWhitespace, "nowrap");
    }
    assert.deepEqual(mobile.superAdmin, mobile.unscoped);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("lumina-navbar-"));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
