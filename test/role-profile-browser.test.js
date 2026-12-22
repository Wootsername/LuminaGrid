// Run separately: node --test test/role-profile-browser.test.js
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
const inline = source =>
  "<script>" + source.replace(/<\/script/gi, "<\\/script") + "</script>";

test("Operational profile block is one click target and Super Admin styles stay untouched", {
  skip: !browser && "Set LUMINAGRID_TEST_BROWSER to a Chromium executable",
  timeout: 45000
}, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumina-profile-"));
  try {
    const css = read("css/style.css").replace(/@import[^;]*;/g, "");
    const html = `<!doctype html>
      <html><head><meta charset="utf-8"><style>${css}</style></head>
      <body class="role-admin">
        <aside class="sidebar">
          <div class="user-chip">
            <div class="user-profile">
              <span class="user-avatar" aria-hidden="true">JDL</span>
              <div class="user-profile-copy">
                <span id="userName">Jamie Dela Cruz</span>
                <span class="role-badge" id="userRole">Barangay / LGU Administrator</span>
              </div>
            </div>
            <button type="button" class="profile-btn">Profile</button>
            <button type="button" class="logout-btn">Logout</button>
          </div>
        </aside>
      </body></html>`;
    const stubs = `
      function formatInitials(name) { return name.split(/\\s+/).map(part => part[0]).join(""); }
      function roleLabel(role) { return role; }
      let profileReadCount = 0;
      const DataService = {
        getUserById: async () => {
          profileReadCount++;
          return {
            first_name: "Jamie", last_name: "Dela Cruz", email: "jamie@example.test",
            contact_number: "", role: "admin", user_id: "LGU-1",
            created_at: "2025-01-01", status: "Active"
          };
        }
      };
      sessionStorage.setItem("luminagrid_user_id", "LGU-1");
    `;
    const probe = `
      setTimeout(async () => {
        const profile = document.querySelector(".user-profile");
        const getHit = selector => {
          const rect = document.querySelector(selector).getBoundingClientRect();
          return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        };
        const hitIds = [".user-avatar", "#userName", "#userRole"]
          .map(selector => getHit(selector).id);
        getHit(".user-avatar").click();
        await new Promise(resolve => setTimeout(resolve, 0));
        const modalTitle = getComputedStyle(document.querySelector(".profile-modal-header h2")).textAlign;
        const closePosition = getComputedStyle(document.getElementById("profileModalClose")).position;
        const adminButtonDisplay = getComputedStyle(document.querySelector(".profile-btn")).display;
        const identityBackground = getComputedStyle(document.querySelector(".user-avatar")).backgroundColor;
        const avatarFontSize = getComputedStyle(document.querySelector(".user-avatar")).fontSize;
        const blockBounds = profile.getBoundingClientRect();
        const operational = {};
        for (const role of ["role-admin", "role-electrician", "role-finance"]) {
          document.body.className = role;
          operational[role] = {
            profileButton: getComputedStyle(document.querySelector(".profile-btn")).display,
            roleOverflow: getComputedStyle(document.getElementById("userRole")).textOverflow,
            profileModalMaxWidth: getComputedStyle(document.querySelector("#profileModal > .card")).maxWidth
          };
        }
        document.body.className = "role-super";
        const superAdmin = {
          profileButton: getComputedStyle(document.querySelector(".profile-btn")).display,
          avatarFontSize: getComputedStyle(document.querySelector(".user-avatar")).fontSize
        };
        document.body.dataset.profileResult = btoa(JSON.stringify({
          hitIds,
          profileReadCount,
          modalTitle,
          closePosition,
          adminButtonDisplay,
          identityBackground,
          avatarFontSize,
          blockWidth: blockBounds.width,
          operational,
          superAdmin
        }));
      }, 0);
    `;
    const fixture = path.join(directory, "fixture.html");
    fs.writeFileSync(fixture, html.replace("</body>", inline(stubs) + inline(read("js/profile.js")) +
      inline(probe) + "</body>"));
    const run = spawnSync(browser, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      "--disable-extensions", "--no-default-browser-check",
      "--user-data-dir=" + path.join(directory, "profile"),
      "--window-size=1280,900", "--virtual-time-budget=3000", "--dump-dom",
      pathToFileURL(fixture).href
    ], { encoding: "utf8", windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const encoded = run.stdout.match(/data-profile-result="([A-Za-z0-9+/=]+)"/);
    assert.ok(encoded, "Browser did not return profile results: " + run.stderr);
    const result = JSON.parse(Buffer.from(encoded[1], "base64").toString());
    assert.deepEqual(result.hitIds, ["userName", "userName", "userName"]);
    assert.equal(result.profileReadCount, 1);
    assert.equal(result.modalTitle, "center");
    assert.equal(result.closePosition, "absolute");
    assert.equal(result.adminButtonDisplay, "none");
    assert.equal(result.identityBackground, "rgba(0, 0, 0, 0)");
    assert.equal(result.avatarFontSize, "0px");
    assert.ok(result.blockWidth > 100);
    for (const role of ["role-admin", "role-electrician", "role-finance"]) {
      assert.equal(result.operational[role].profileButton, "none");
      assert.equal(result.operational[role].roleOverflow, "clip");
      assert.equal(result.operational[role].profileModalMaxWidth, "520px");
    }
    // Commit 69b69ed unified role-super into the same operational profile block styling
    assert.equal(result.superAdmin.profileButton, "none");
    assert.equal(result.superAdmin.avatarFontSize, "0px");
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("lumina-profile-"));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
