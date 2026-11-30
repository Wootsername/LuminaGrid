// ============================================================
// LuminaGrid — Notifications & Alerts
// ============================================================

const currentRole = requireRole(["super", "electrician"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

const notifModal = document.getElementById("notifModal");

let _allRows = [];

// Firebase streetlight records do not carry node_id and may use barangay
// instead of the old mock location field -- fall back gracefully.
function nodeIdOf(node) {
  return (node && (node.node_id || node.pole_number || node.streetlight_id)) || "—";
}

// Display label: "LG-03 (P-003)" when a real node_id exists, otherwise the
// plain pole/streetlight fallback — avoids rendering "P-003 (P-003)".
function nodeLabelOf(node) {
  return (node && node.node_id) ? `${node.node_id} (${node.pole_number || "—"})` : nodeIdOf(node);
}

function nodeAddressOf(node) {
  return (node && (node.location || node.barangay)) || "—";
}

function formatNotifDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm} -${dd} - ${d.getFullYear()}`;
}

async function buildRows() {
  const notifications = await DataService.getNotifications(); // Fetch all for full feed in demo
  const faultReports = await DataService.getFaultReports();
  const streetlights = await DataService.getStreetlights();

  const faultById = Object.fromEntries(faultReports.map(f => [f.fault_id, f]));
  const nodeById = Object.fromEntries(streetlights.map(s => [s.streetlight_id, s]));

  return notifications.map(n => {
    const fault = n.fault_id ? faultById[n.fault_id] || null : null;
    const node = fault ? nodeById[fault.streetlight_id] || null : null;
    const resolved = n.notification_type === "Resolution" || (fault && fault.status === "Resolved");
    return { notification: n, fault, node, resolved };
  });
}

function renderRows(rows) {
  const tbody = document.getElementById("notificationsList");

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">No notifications recorded.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map(({ notification: n, node, resolved }) => `
    <tr id="notif-${escapeHtml(n.notification_id)}">
      <td class="notif-status-icon" data-label="">${resolved ? '<span class="icon-ok" aria-label="Resolved"></span>' : '<span class="icon-warn" aria-label="Unresolved"></span>'}</td>
      <td data-label="Date">${formatNotifDate(n.sent_at)}</td>
      <td data-label="Node ID">${escapeHtml(node ? nodeIdOf(node) : '—')}</td>
      <td data-label="Pole ID">${escapeHtml(node ? (node.pole_number || '—') : '—')}</td>
      <td class="notif-addr-cell" data-label="Address">${escapeHtml(node ? nodeAddressOf(node) : (n.message || '—'))}</td>
      <td data-label="Action">
        <div class="notif-action-cell">
          <button class="notif-view-btn" onclick="viewNotification(${htmlStringArgument(n.notification_id)})">View</button>
          <span class="notif-status-btn ${resolved ? 'resolved' : 'unresolved'}">${resolved ? 'Resolved' : 'Unresolved'}</span>
        </div>
      </td>
    </tr>
  `).join("");
}

function updateUnreadBadge(rows) {
  const badge = document.getElementById("notifUnreadBadge");
  const unreadCount = rows.filter(r => r.notification.status === "Unread").length;
  const totalCount = rows.length;
  const resolvedCount = rows.filter(r => r.resolved).length;
  document.getElementById("notifTotalCount").textContent = totalCount;
  document.getElementById("notifUnreadCount").textContent = unreadCount;
  document.getElementById("notifResolvedCount").textContent = resolvedCount;
  badge.textContent = `${unreadCount} unread`;
  badge.style.display = unreadCount > 0 ? "flex" : "none";
}

function applyFilters() {
  const query = (document.getElementById("notifSearchInput").value || "").toLowerCase().trim();
  const dateFilter = document.getElementById("notifDateFilter").value;
  const specificDate = (document.getElementById("notifSpecificDate") && document.getElementById("notifSpecificDate").value) || "";

  let rows = _allRows;

  if (query) {
    rows = rows.filter(({ node, fault }) => {
      const haystack = [node?.node_id, node?.pole_number, node?.streetlight_id, node?.location, node?.barangay, fault?.fault_type]
        .filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(query);
    });
  }

  if (dateFilter) {
    rows = rows.filter(({ notification }) => matchesDateFilter(notification.sent_at, dateFilter, specificDate));
  }

  renderRows(rows);
}

async function loadNotifications() {
  try {
    if (typeof waitForFirebaseAuth === "function") await waitForFirebaseAuth();
    _allRows = await buildRows();
    updateUnreadBadge(_allRows);
    applyFilters();
  } catch (err) {
    console.error("Failed to load notifications:", err);
    const tbody = document.getElementById("notificationsList");
    if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="empty-state">Could not load notifications (${escapeHtml(err && err.message ? err.message : String(err))}).</td></tr>`;
  }
}

async function viewNotification(notificationId) {
  const row = _allRows.find(r => r.notification.notification_id === notificationId);
  if (!row) return;
  const { notification: n, fault, node } = row;

  document.getElementById("notifModalTitle").textContent = n.notification_type;
  // Build the message from live fault + node data so the label always reflects
  // the node's current node_id/pole_number. Resolution notices read "resolved /
  // back online"; Fault Alerts read "Fault detected...". Fall back to the stored
  // message when the source data is gone.
  const liveMessage = n.notification_type === "Resolution"
    ? (fault && node
        ? `Fault ${fault.fault_id} at Node ${nodeLabelOf(node)} has been resolved. The node is back online.`
        : (n.message || 'Fault resolved. The node is back online.'))
    : (fault && node
        ? `Fault detected at Node ${nodeLabelOf(node)} — ${fault.fault_type}. ${fault.description || n.message || ''}`
        : (n.message || 'Fault alert reported via GSM network.'));

  document.getElementById("notifModalBody").innerHTML = `
    <p><strong>Node:</strong> ${escapeHtml(node ? nodeLabelOf(node) : '—')}</p>
    <p><strong>Address:</strong> ${escapeHtml(nodeAddressOf(node))}</p>
    <p><strong>Message:</strong> ${escapeHtml(liveMessage)}</p>
    <p><strong>Sent:</strong> ${formatDateTime(n.sent_at)}</p>
    ${fault ? `<p><strong>Fault status:</strong> ${escapeHtml(fault.status)}</p>` : ''}
  `;

  const markReadBtn = document.getElementById("notifMarkReadBtn");
  if (n.status === "Unread") {
    markReadBtn.style.display = "inline-flex";
    markReadBtn.onclick = async () => {
      await markRead(n.notification_id);
      notifModal.classList.remove("open");
    };
  } else {
    markReadBtn.style.display = "none";
  }

  notifModal.classList.add("open");
}
window.viewNotification = viewNotification;

async function markRead(notificationId) {
  await DataService.markNotificationRead(notificationId);
  loadNotifications();
  // Instantly refresh the sidebar badge count
  if (typeof _updateNotificationBadge === "function") _updateNotificationBadge();
}
window.markRead = markRead;

async function markAllRead() {
  const btn = document.getElementById("notifMarkAllBtn");
  if (btn) btn.disabled = true;
  try {
    // Marks ONLY the current user's own Unread notifications as Read (never
    // another user's copies), then refreshes the page feed + sidebar badge.
    await DataService.markAllNotificationsRead();
  } finally {
    if (btn) btn.disabled = false;
  }
  loadNotifications();
  if (typeof _updateNotificationBadge === "function") _updateNotificationBadge();
}
window.markAllRead = markAllRead;

document.getElementById("notifModalCloseBtn").addEventListener("click", () => notifModal.classList.remove("open"));
document.getElementById("notifSearchInput").addEventListener("input", applyFilters);
if (typeof wireDateFilterControls === "function") {
  wireDateFilterControls(
    document.getElementById("notifDateFilter"),
    document.getElementById("notifSpecificDate"),
    applyFilters
  );
} else {
  document.getElementById("notifDateFilter").addEventListener("change", applyFilters);
}
document.getElementById("notifMarkAllBtn").addEventListener("click", markAllRead);

loadNotifications();
