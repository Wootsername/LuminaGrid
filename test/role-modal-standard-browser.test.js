// Run separately: node --test test/role-modal-standard-browser.test.js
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

test("Operational modals share the card design without changing Super Admin styling", {
  skip: !browser && "Set LUMINAGRID_TEST_BROWSER to a Chromium executable",
  timeout: 45000
}, () => {
  const source = read("node-management.html");
  const editModal = source.match(/<!-- Edit Node Modal -->\s*(<div class="modal-backdrop" id="editNodeModal">[\s\S]*?<\/div>\s*<\/div>)/);
  assert.ok(editModal, "The existing Edit Monitoring Node modal markup should be available");

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumina-modals-"));
  try {
    const css = read("css/style.css").replace(/@import[^;]*;/g, "");
    const modal = editModal[1].replace('class="modal-backdrop"', 'class="modal-backdrop open"');
    const probe = `
      const readModalStyles = () => {
        const card = document.querySelector("#editNodeModal > .card");
        const title = card.querySelector("h2");
        const label = card.querySelector("label");
        const input = card.querySelector("input");
        const actions = card.querySelector("form > div:last-child");
        return {
          width: getComputedStyle(card).maxWidth,
          padding: getComputedStyle(card).padding,
          radius: getComputedStyle(card).borderRadius,
          titleAlign: getComputedStyle(title).textAlign,
          titleBorder: getComputedStyle(title).borderBottomStyle,
          labelTransform: getComputedStyle(label).textTransform,
          inputRadius: getComputedStyle(input).borderRadius,
          actionsBorder: getComputedStyle(actions).borderTopStyle
        };
      };
      const result = {};
      for (const role of ["role-admin", "role-electrician", "role-finance"]) {
        document.body.className = role;
        result[role] = readModalStyles();
      }
      document.body.className = "";
      result.unscoped = readModalStyles();
      document.body.className = "role-super";
      result.superAdmin = readModalStyles();
      document.body.dataset.modalResult = btoa(JSON.stringify(result));
    `;
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head>
      <body class="role-admin">${modal}<script>${probe}</script></body></html>`;
    const fixture = path.join(directory, "fixture.html");
    fs.writeFileSync(fixture, html);
    const run = spawnSync(browser, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      "--disable-extensions", "--no-default-browser-check",
      "--user-data-dir=" + path.join(directory, "profile"),
      "--window-size=1280,900", "--virtual-time-budget=3000", "--dump-dom",
      pathToFileURL(fixture).href
    ], { encoding: "utf8", windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 });

    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const encoded = run.stdout.match(/data-modal-result="([A-Za-z0-9+/=]+)"/);
    assert.ok(encoded, "Browser did not return modal results: " + run.stderr);
    const result = JSON.parse(Buffer.from(encoded[1], "base64").toString());
    const expected = {
      width: "520px",
      padding: "24px",
      radius: "14px",
      titleAlign: "center",
      titleBorder: "solid",
      labelTransform: "uppercase",
      inputRadius: "8px",
      actionsBorder: "solid"
    };

    for (const role of ["role-admin", "role-electrician", "role-finance"]) {
      assert.deepEqual(result[role], expected);
    }
    assert.deepEqual(result.superAdmin, result.unscoped);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("lumina-modals-"));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
