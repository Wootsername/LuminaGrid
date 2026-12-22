// ============================================================
// LuminaGrid — Notifications & Alerts
// ============================================================

const currentRole = requireRole(["super", "electrician"]);
paintUserChip();
wireLogout();
gateNavByRole(currentRole);

const notifModal = document.getElementById("notifModal");

let _allRows = [];
let _visibleRows = [];
let _notificationPage = 1;
let _unreadOnly = false;
const NOTIFICATIONS_PER_PAGE = 10;
const notificationDateTime = new Intl.DateTimeFormat("en-PH", {
  timeZone: "Asia/Manila",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "numeric", minute: "2-digit", second: "2-digit"
});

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

function formatNotifDateTime(timestamp) {
  const date = new Date(timestamp ?? NaN);
  return Number.isFinite(date.getTime()) ? notificationDateTime.format(date) : "—";
}

async function buildRows() {
  // Super Admin can inspect the full dispatch feed; other roles receive their
  // own copies. Read actions are still limited to the signed-in user's copies.
  const notifications = await DataService.getNotifications();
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

function renderPagination(totalRows) {
  const nav = document.getElementById("notifPagination");
  if (!nav) return;

  const totalPages = Math.ceil(totalRows / NOTIFICATIONS_PER_PAGE);
  if (totalPages <= 1) {
    nav.innerHTML = "";
    return;
  }
  _notificationPage = Math.min(Math.max(1, _notificationPage), totalPages);

  let pageItems;
  if (totalPages <= 5) {
    pageItems = Array.from({ length: totalPages }, (_, i) => i + 1);
  } else if (_notificationPage <= 3) {
    pageItems = [1, 2, 3, "…", totalPages];
  } else if (_notificationPage >= totalPages - 2) {
    pageItems = [1, "…", totalPages - 2, totalPages - 1, totalPages];
  } else {
    pageItems = [1, "…", _notificationPage - 1, _notificationPage, _notificationPage + 1, "…", totalPages];
  }

  const pageButton = (page, label = page) =>
    `<button type="button" data-notif-page="${page}"${page === _notificationPage ? ' class="active" aria-current="page"' : ""} aria-label="Page ${page}">${label}</button>`;

  nav.innerHTML = [
    `<button type="button" data-notif-page="${_notificationPage - 1}" aria-label="Previous page"${_notificationPage === 1 ? " disabled" : ""}>‹</button>`,
    ...pageItems.map((item) => item === "…"
      ? `<input class="notif-page-jump" data-notif-page-jump type="number" min="1" max="${totalPages}" step="1" placeholder="..." aria-label="Type a page number and press Enter">`
      : pageButton(item)),
    `<button type="button" data-notif-page="${_notificationPage + 1}" aria-label="Next page"${_notificationPage === totalPages ? " disabled" : ""}>›</button>`
  ].join("");
}

function renderRows(rows) {
  const tbody = document.getElementById("notificationsList");
  _visibleRows = rows;

  if (rows.length === 0) {
    _notificationPage = 1;
    renderPagination(0);
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">No notifications recorded.</td></tr>`;
    return;
  }

  renderPagination(rows.length);
  const start = (_notificationPage - 1) * NOTIFICATIONS_PER_PAGE;
  const pageRows = rows.slice(start, start + NOTIFICATIONS_PER_PAGE);
  tbody.innerHTML = pageRows.map(({ notification: n, node, resolved }) => `
    <tr id="notif-${escapeHtml(n.notification_id)}">
      <td class="notif-status-icon notif-read-state" data-label="Read status"><span class="${n.status === "Unread" ? "unread" : "read"}" role="img" aria-label="${n.status === "Unread" ? "Unread" : "Read"}" title="${n.status === "Unread" ? "Unread" : "Read"}"></span></td>
      <td data-label="Sent at">${formatNotifDateTime(n.sent_at)}</td>
      <td data-label="Node ID">${escapeHtml(node ? nodeIdOf(node) : '—')}</td>
      <td data-label="Pole ID">${escapeHtml(node ? (node.pole_number || '—') : '—')}</td>
      <td class="notif-addr-cell" data-label="Address">${escapeHtml(node ? nodeAddressOf(node) : (n.message || '—'))}</td>
      <td data-label="Action">
        <div class="notif-action-cell">
          <button class="notif-view-btn" onclick="viewNotification(${htmlStringArgument(n.notification_id)})">View</button>
          <span class="notif-alert-status ${resolved ? 'resolved' : 'unresolved'}">${resolved ? 'Resolved' : 'Unresolved'}</span>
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
  const alertFilter = document.getElementById("notifAlertFilter").value;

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

  if (_unreadOnly) {
    rows = rows.filter(({ notification }) => notification.status === "Unread");
  }

  if (alertFilter === "unresolved") rows = rows.filter(({ resolved }) => !resolved);
  if (alertFilter === "resolved") rows = rows.filter(({ resolved }) => resolved);

  _notificationPage = 1;
  renderRows(rows);
}

const unreadFilterCard = document.getElementById("notifUnreadCard");
function toggleUnreadFilter() {
  _unreadOnly = !_unreadOnly;
  unreadFilterCard.setAttribute("aria-pressed", String(_unreadOnly));
  unreadFilterCard.classList.toggle("filter-active", _unreadOnly);
  applyFilters();
}
unreadFilterCard.addEventListener("click", toggleUnreadFilter);
unreadFilterCard.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  toggleUnreadFilter();
});

function goToNotificationPage(nextPage) {
  const totalPages = Math.ceil(_visibleRows.length / NOTIFICATIONS_PER_PAGE);
  if (!Number.isInteger(nextPage) || nextPage < 1 || nextPage > totalPages || nextPage === _notificationPage) return;
  _notificationPage = nextPage;
  renderRows(_visibleRows);
  document.getElementById("notifTableScroll").scrollTop = 0;
}

const notifPagination = document.getElementById("notifPagination");
notifPagination.addEventListener("click", (event) => {
  const button = event.target.closest("[data-notif-page]");
  if (!button || button.disabled) return;
  goToNotificationPage(Number(button.dataset.notifPage));
});
notifPagination.addEventListener("keydown", (event) => {
  const input = event.target.closest("[data-notif-page-jump]");
  if (!input || event.key !== "Enter") return;
  event.preventDefault();
  const page = Number(input.value);
  const totalPages = Math.ceil(_visibleRows.length / NOTIFICATIONS_PER_PAGE);
  if (!input.value || !Number.isInteger(page) || page < 1 || page > totalPages) {
    input.setCustomValidity(`Enter a page number from 1 to ${totalPages}.`);
    input.reportValidity();
    return;
  }
  input.setCustomValidity("");
  goToNotificationPage(page);
});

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
  const accessNote = document.getElementById("notifReadAccessNote");
  accessNote.hidden = true;
  const actionMessage = document.getElementById("notifActionMessage");
  actionMessage.textContent = "";
  actionMessage.hidden = true;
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
    <p><strong>Sent:</strong> ${formatNotifDateTime(n.sent_at)}</p>
    ${fault ? `<p><strong>Fault status:</strong> ${escapeHtml(fault.status)}</p>` : ''}
  `;

  const markReadBtn = document.getElementById("notifMarkReadBtn");
  const sessionUser = typeof currentSessionProfile === "function" ? currentSessionProfile() : null;
  const currentUserId = sessionUser?.user_id || (typeof protectedPage !== "undefined" && protectedPage ? null : sessionStorage.getItem("luminagrid_user_id"));
  const canMarkRead = Boolean(currentUserId) && String(n.user_id) === String(currentUserId);
  if (n.status === "Unread" && canMarkRead) {
    markReadBtn.style.display = "inline-flex";
    markReadBtn.textContent = "Mark as read";
    markReadBtn.disabled = false;
    markReadBtn.onclick = async () => {
      markReadBtn.disabled = true;
      markReadBtn.textContent = "Saving...";
      try {
        await markRead(n.notification_id);
        notifModal.classList.remove("open");
        if (typeof showLuminaToast === "function") {
          showLuminaToast("Notification marked as read.", { type: "success", title: "Notification Updated" });
        }
      } catch (err) {
        actionMessage.textContent = "Could not mark this notification as read: " + (err && err.message ? err.message : String(err));
        actionMessage.hidden = false;
        markReadBtn.disabled = false;
        markReadBtn.textContent = "Mark as read";
      }
    };
  } else {
    markReadBtn.style.display = "none";
    if (n.status === "Unread") accessNote.hidden = false;
  }

  notifModal.classList.add("open");
}
window.viewNotification = viewNotification;

async function markRead(notificationId) {
  const result = await DataService.markNotificationRead(notificationId);
  if (!result) throw new Error("This notification could not be found. Refresh the list and try again.");
  await loadNotifications();
  // Instantly refresh the sidebar badge count
  if (typeof _updateNotificationBadge === "function") await _updateNotificationBadge();
}
window.markRead = markRead;

async function markAllRead() {
  const btn = document.getElementById("notifMarkAllBtn");
  const originalLabel = btn ? btn.textContent : "Mark all as read";
  if (btn) btn.disabled = true;
  if (btn) btn.textContent = "Marking...";
  try {
    const updatedCount = await DataService.markAllNotificationsRead();
    await loadNotifications();
    if (typeof _updateNotificationBadge === "function") await _updateNotificationBadge();
    if (typeof showLuminaToast === "function") {
      showLuminaToast(
        updatedCount > 0
          ? `${updatedCount} notification${updatedCount === 1 ? "" : "s"} marked as read.`
          : "There are no unread notifications to mark as read.",
        { type: updatedCount > 0 ? "success" : "info", title: updatedCount > 0 ? "Notifications Updated" : "All caught up" }
      );
    }
  } catch (err) {
    console.error("Failed to mark notifications as read:", err);
    if (typeof showLuminaToast === "function") {
      showLuminaToast("Could not mark notifications as read: " + (err && err.message ? err.message : String(err)), {
        type: "error",
        title: "Update Failed"
      });
    }
  } finally {
    if (btn) btn.disabled = false;
    if (btn) btn.textContent = originalLabel;
  }
}
window.markAllRead = markAllRead;

if (currentRole === "super") {
  document.getElementById("notifMarkAllBtn").textContent = "Mark my alerts as read";
}

document.getElementById("notifModalCloseBtn").addEventListener("click", () => notifModal.classList.remove("open"));
document.getElementById("notifSearchInput").addEventListener("input", applyFilters);
document.getElementById("notifAlertFilter").addEventListener("change", applyFilters);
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
