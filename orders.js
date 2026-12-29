/**
 * Orders Page — Grouped order cards, detail modal, courier copy,
 * invoice print, edit, cancel, payment, and return management.
 */

let allOrders = [];
let groupedOrders = {};
let activeTab = "All";
let activePayFilter = "All";
let allReturns = [];
let inventoryCache = [];
let visibleOrdersLimit = 50;
let isActionBusy = false;

document.addEventListener("DOMContentLoaded", async () => {
  setupTabs();
  setupPaymentFilters();

  const searchInput = document.getElementById("searchOrders");
  let searchTimer = null;
  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      visibleOrdersLimit = 50;
      renderOrders();
      if (activeTab === "Returned") renderReturns();
    }, 150);
  });

  document.getElementById("dateFrom").addEventListener("change", () => { visibleOrdersLimit = 50; renderOrders(); });
  document.getElementById("dateTo").addEventListener("change", () => { visibleOrdersLimit = 50; renderOrders(); });

  ["updateModal", "paymentModal", "returnModal", "orderDetailModal", "editOrderModal"].forEach((id) => {
    document.getElementById(id)?.addEventListener("click", (e) => {
      if (e.target.classList.contains("modal-overlay")) e.target.classList.remove("open");
    });
  });

  await loadOrders();
});

function setupTabs() {
  document.querySelectorAll("#statusTabs .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelector("#statusTabs .tab-btn.active")?.classList.remove("active");
      btn.classList.add("active");
      activeTab = btn.dataset.status;
      visibleOrdersLimit = 50;
      renderOrders();
      toggleReturnsPanel();
    });
  });
}

function setupPaymentFilters() {
  document.querySelectorAll("#paymentFilters .pill-filter").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelector("#paymentFilters .pill-filter.active")?.classList.remove("active");
      btn.classList.add("active");
      activePayFilter = btn.dataset.pay;
      visibleOrdersLimit = 50;
      renderOrders();
    });
  });
}

async function loadOrders(showFeedback = false) {
  const refreshBtn = document.getElementById("refreshOrdersBtn");
  if (refreshBtn && showFeedback) {
    refreshBtn.disabled = true;
    refreshBtn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Refreshing...';
  }

  try {
    const [ordersData, returnsData, invData] = await Promise.all([
      Api.getOrders().catch((err) => ({ error: err.message })),
      Api.getReturns().catch(() => []),
      Api.getInventory().catch(() => []),
    ]);

    if (ordersData && ordersData.error) {
      throw new Error("Orders API failed: " + ordersData.error);
    }
    allOrders = Array.isArray(ordersData) ? ordersData : [];
    allReturns = Array.isArray(returnsData) ? returnsData : [];
    inventoryCache = Array.isArray(invData) ? invData : [];

    if (typeof window.__setKnownOrderCount === "function") {
      window.__setKnownOrderCount(allOrders.length);
    }

    groupOrders();
    renderOrders();
    toggleReturnsPanel();
    document.getElementById("loading").classList.add("hidden");
    document.getElementById("orders-list").classList.remove("hidden");

    if (showFeedback) showToast("Orders refreshed", "success");
  } catch (err) {
    console.error("loadOrders failed:", err);
    document.getElementById("loading").innerHTML =
      `<div style="text-align:center;padding:40px;">
        <i class="ri-wifi-off-line" style="font-size:48px;color:var(--text-muted);display:block;margin-bottom:12px;"></i>
        <p style="color:var(--text-muted);font-size:14px;">Failed to load orders. Check your connection.</p>
        <button class="btn btn-primary" onclick="loadOrders()" style="margin-top:12px;"><i class="ri-refresh-line"></i> Retry</button>
      </div>`;
  } finally {
    if (refreshBtn && showFeedback) {
      refreshBtn.disabled = false;
      refreshBtn.innerHTML = '<i class="ri-refresh-line"></i> Refresh';
    }
  }
}

window.resetOrderFilters = () => {
  document.getElementById("searchOrders").value = "";
  document.getElementById("dateFrom").value = "";
  document.getElementById("dateTo").value = "";
  document.querySelector("#paymentFilters .pill-filter.active")?.classList.remove("active");
  document.querySelector('#paymentFilters .pill-filter[data-pay="All"]')?.classList.add("active");
  activePayFilter = "All";
  visibleOrdersLimit = 50;
  document.querySelector('.tab-btn[data-status="All"]')?.click();
};

window.showMoreOrders = () => {
  visibleOrdersLimit += 50;
  renderOrders();
};

function inferDeliveryFee(order) {
  if (order.delivery_fee !== undefined && order.delivery_fee !== "" && order.delivery_fee !== null) {
    return parseNumber(order.delivery_fee, 0);
  }
  const subtotal = parseNumber(order.subtotal, 0);
  const total = parseNumber(order.total, 0);
  const disc = parseDiscountAmount(order.discount, subtotal);
  const inferred = Math.round(total - (subtotal - disc));
  // Common delivery fee range safeguard
  if (inferred >= 0 && inferred <= 300) return inferred;
  return 0;
}

function groupOrders() {
  groupedOrders = {};
  allOrders.forEach((row) => {
    const id = safeStr(row.order_id).trim();
    if (!id) return;

    const cleanPhone = normalizePhone(row.customer_phone || row.customer_id);
    if (!groupedOrders[id]) {
      groupedOrders[id] = {
        order_id: id,
        date: row.date,
        time: row.time,
        customer_name: safeStr(row.customer_name || "Guest").trim(),
        customer_phone: cleanPhone || safeStr(row.customer_phone).trim(),
        customer_address: safeStr(row.customer_address || "").trim(),
        delivery_status: safeStr(row.delivery_status || "Pending").trim(),
        payment_status: safeStr(row.payment_status || "Unpaid").trim(),
        payment_method: safeStr(row.payment_method || "").trim(),
        notes: safeStr(row.notes || "").trim(),
        discount: safeStr(row.discount || "").trim(),
        delivery_fee: row.delivery_fee,
        updated_by: safeStr(row.updated_by || "").trim(),
        subtotal: 0,
        total: 0,
        paid_amount: 0,
        due_amount: 0,
        rows: [],
      };
    }

    const g = groupedOrders[id];
    g.rows.push(row);

    const rowTotalAmount = parseNumber(row.total_amount, NaN);
    const rowSubtotal = parseNumber(row.total_price, 0);

    if (!isNaN(rowTotalAmount) && rowTotalAmount > 0) {
      g.total = rowTotalAmount;
      g.subtotal = rowSubtotal;
    } else if (row.total_amount === 0 || row.total_amount === "0") {
      g.total = 0;
      g.subtotal = rowSubtotal;
    } else {
      g.subtotal += rowSubtotal;
      g.total += rowSubtotal;
    }

    if (row.delivery_status) g.delivery_status = safeStr(row.delivery_status).trim();
    if (row.payment_status) g.payment_status = safeStr(row.payment_status).trim();
    if (row.payment_method) g.payment_method = safeStr(row.payment_method).trim();
    if (row.delivery_fee !== undefined && row.delivery_fee !== "") g.delivery_fee = row.delivery_fee;
    if (row.paid_amount !== undefined) g.paid_amount = parseNumber(row.paid_amount, 0);
    if (row.due_amount !== undefined) g.due_amount = parseNumber(row.due_amount, 0);
    if (row.discount) g.discount = safeStr(row.discount).trim();
    if (row.updated_by) g.updated_by = safeStr(row.updated_by).trim();
  });
}

function getOrderItems(order) {
  if (!order || !order.rows || order.rows.length === 0) return [];
  if (order.rows.length === 1) {
    return parseOrderItems(order.rows[0], inventoryCache);
  }
  // Multi-row legacy order support
  return order.rows.flatMap((r) => parseOrderItems(r, inventoryCache));
}

function getProductImage(serial, name, color, size) {
  const match = findInventoryMatch(inventoryCache, serial, name, color, size);
  return match ? getFirstImageUrl(match["IMAGE LINK"], match.IMAGES) : "";
}

function buildCourierText(order) {
  const lines = [];
  lines.push(order.customer_name || "Customer");
  lines.push(order.customer_phone || "");
  if (order.customer_address) lines.push(order.customer_address);
  const due = order.payment_status === "Paid" ? 0 : (order.due_amount || Math.max(0, order.total - (order.paid_amount || 0)));
  lines.push(due > 0 ? `COD: ${formatCurrency(due)}` : "PAID (Do not collect)");
  if (order.notes) lines.push(`Note: ${order.notes}`);
  return lines.filter(Boolean).join("\n");
}

window.copyCourierInfo = function (orderId, event) {
  if (event) {
    event.stopPropagation();
    event.preventDefault();
  }
  const order = groupedOrders[orderId];
  if (!order) return;
  copyToClipboard(buildCourierText(order), "Courier info", event);
};

// Backwards-compatible alias
window.toggleAccordion = function (orderId) {
  openOrderDetail(orderId);
};

function renderOrderStats() {
  const fromVal = document.getElementById("dateFrom").value;
  const toVal = document.getElementById("dateTo").value;
  const container = document.getElementById("orderStatsRow");
  if (!container) return;

  const counts = { All: 0, Pending: 0, Packed: 0, Dispatched: 0, Delivered: 0, Returned: 0, Cancelled: 0 };

  Object.values(groupedOrders).forEach((order) => {
    const orderDate = parseOrderDate(order.date);
    if (orderDate) {
      if (fromVal) {
        const fp = fromVal.split("-").map(Number);
        if (orderDate < new Date(fp[0], fp[1] - 1, fp[2])) return;
      }
      if (toVal) {
        const tp = toVal.split("-").map(Number);
        if (orderDate > new Date(tp[0], tp[1] - 1, tp[2], 23, 59, 59)) return;
      }
    } else if (fromVal || toVal) {
      return;
    }
    counts.All++;
    const status = order.delivery_status || "Pending";
    if (counts[status] !== undefined) counts[status]++;
  });

  const cardConfig = [
    { key: "All", icon: "ri-file-list-3-line", color: "#3b82f6" },
    { key: "Pending", icon: "ri-time-line", color: "#f59e0b" },
    { key: "Packed", icon: "ri-inbox-archive-line", color: "#06b6d4" },
    { key: "Dispatched", icon: "ri-truck-line", color: "#8b5cf6" },
    { key: "Delivered", icon: "ri-check-double-line", color: "#10b981" },
    { key: "Returned", icon: "ri-arrow-go-back-line", color: "#ef4444" },
    { key: "Cancelled", icon: "ri-close-circle-line", color: "#64748b" },
  ];

  container.innerHTML = cardConfig.map((c) => {
    const isActive = activeTab === c.key;
    return `
      <div onclick="switchTab('${c.key}')" style="
        cursor:pointer; padding:14px 12px; border-radius:10px; text-align:center;
        background:${isActive ? c.color + "18" : "var(--panel-solid)"};
        border:1px solid ${isActive ? c.color + "60" : "var(--border)"};
        transition: all 0.2s;
      ">
        <i class="${c.icon}" style="font-size:20px; color:${c.color}; display:block; margin-bottom:4px;"></i>
        <div style="font-size:22px; font-weight:700; color:var(--text);">${counts[c.key]}</div>
        <div style="font-size:11px; color:var(--text-muted); text-transform:uppercase; letter-spacing:.5px;">${c.key}</div>
      </div>
    `;
  }).join("");
}

function switchTab(status) {
  activeTab = status;
  visibleOrdersLimit = 50;
  document.querySelectorAll("#statusTabs .tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.status === status);
  });
  renderOrders();
  toggleReturnsPanel();
}

function renderOrders() {
  renderOrderStats();
  const search = document.getElementById("searchOrders").value.toLowerCase().trim();
  const searchDigits = normalizePhone(search);
  const fromVal = document.getElementById("dateFrom").value;
  const toVal = document.getElementById("dateTo").value;
  const container = document.getElementById("orders-list");
  const loadMoreWrap = document.getElementById("ordersLoadMoreWrap");
  container.innerHTML = "";

  const validStatuses = new Set(["Pending", "Packed", "Dispatched", "Delivered", "Returned", "Cancelled"]);

  // Sort newest first using parsed date & order index fallback
  const filtered = Object.values(groupedOrders)
    .reverse()
    .filter((order) => {
      if (activeTab !== "All" && order.delivery_status !== activeTab) return false;
      if (activePayFilter !== "All" && order.payment_status !== activePayFilter) return false;

      if (search) {
        const haystack = `${order.order_id} ${order.customer_name} ${order.customer_phone} ${order.customer_address}`.toLowerCase();
        const phoneMatch = searchDigits && searchDigits.length >= 4 && normalizePhone(order.customer_phone).includes(searchDigits);
        if (!haystack.includes(search) && !phoneMatch) return false;
      }

      const orderDate = parseOrderDate(order.date);
      if (orderDate) {
        if (fromVal) {
          const fp = fromVal.split("-").map(Number);
          if (orderDate < new Date(fp[0], fp[1] - 1, fp[2])) return false;
        }
        if (toVal) {
          const tp = toVal.split("-").map(Number);
          if (orderDate > new Date(tp[0], tp[1] - 1, tp[2], 23, 59, 59)) return false;
        }
      } else if (fromVal || toVal) {
        return false;
      }
      return true;
    });

  if (filtered.length === 0) {
    container.innerHTML = '<div class="no-data">No orders found</div>';
    if (loadMoreWrap) loadMoreWrap.classList.add("hidden");
    return;
  }

  const pageItems = filtered.slice(0, visibleOrdersLimit);

  pageItems.forEach((order) => {
    const cleanDate = formatDateDisplay(order.date);
    const cleanTime = formatTimeDisplay(order.time);
    const items = getOrderItems(order);
    const itemCount = items.length;
    const isInvalidStatus = !validStatuses.has(order.delivery_status);

    const noteHtml = order.notes
      ? `<div style="font-size:12px;color:var(--danger);margin-top:8px;padding:6px 10px;background:rgba(239,68,68,0.08);border-radius:6px;border-left:3px solid var(--danger)"><i class="ri-sticky-note-line"></i> ${escapeHtml(order.notes)}</div>`
      : "";

    const methodBadge = order.payment_method
      ? `<span class="badge badge-default" style="font-size:10px;">${escapeHtml(order.payment_method)}</span>`
      : "";

    const card = document.createElement("div");
    card.className = "order-accordion";
    card.style.cursor = "pointer";
    card.addEventListener("click", () => openOrderDetail(order.order_id));

    card.innerHTML = `
      <div class="order-accordion-header" style="cursor:pointer;">
        <div class="accordion-left" style="min-width:0;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span style="font-weight:700;color:var(--text)">${escapeHtml(order.order_id)}</span>
            ${isInvalidStatus ? `<span class="badge badge-danger" style="font-size:10px;" title="Invalid delivery status in sheet — click Update to fix">Fix Status</span>` : ""}
            ${order.updated_by ? `<span style="font-size:10px;color:var(--text-muted);"><i class="ri-user-edit-line"></i> ${escapeHtml(order.updated_by)}</span>` : ""}
          </div>
          <div style="font-size:12px;color:var(--text-muted);display:flex;align-items:center;flex-wrap:wrap;gap:2px">
            <i class="ri-user-line"></i>
            <span class="copyable-info js-copy-name" title="Click to copy name">${escapeHtml(order.customer_name)}<i class="ri-file-copy-line copy-indicator"></i></span>
            ·
            <span class="copyable-info js-copy-phone" title="Click to copy phone">${escapeHtml(order.customer_phone)}<i class="ri-file-copy-line copy-indicator"></i></span>
            ${order.customer_address ? " · " + escapeHtml(order.customer_address) : ""}
          </div>
          <div style="font-size:12px;color:var(--text-muted)">${escapeHtml(cleanDate)}${cleanTime ? " · " + escapeHtml(cleanTime) : ""} · ${itemCount} item${itemCount !== 1 ? "s" : ""}</div>
          ${noteHtml}
        </div>
        <div class="accordion-right">
          <button class="btn-icon js-copy-courier" title="Copy Courier Info (Name, Phone, Address, COD)">
            <i class="ri-clipboard-line"></i>
          </button>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
            <div style="display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;">
              ${createBadge(order.delivery_status)}
              ${createBadge(order.payment_status)}
              ${methodBadge}
            </div>
            <div style="font-weight:700;color:var(--text)">${formatCurrency(order.total)}</div>
            ${order.payment_status === "Partial" ? `<div style="font-size:11px;color:var(--danger)">Due: ${formatCurrency(order.due_amount || Math.max(0, order.total - (order.paid_amount || 0)))}</div>` : ""}
          </div>
          <i class="ri-arrow-right-s-line" style="font-size:20px;color:var(--text-muted)"></i>
        </div>
      </div>
    `;

    card.querySelector(".js-copy-name")?.addEventListener("click", (e) => copyToClipboard(order.customer_name, "Name", e));
    card.querySelector(".js-copy-phone")?.addEventListener("click", (e) => copyToClipboard(order.customer_phone, "Phone", e));
    card.querySelector(".js-copy-courier")?.addEventListener("click", (e) => copyCourierInfo(order.order_id, e));

    container.appendChild(card);
  });

  if (loadMoreWrap) {
    if (filtered.length > visibleOrdersLimit) {
      loadMoreWrap.classList.remove("hidden");
      loadMoreWrap.querySelector("button").textContent = `Show More (${filtered.length - visibleOrdersLimit} remaining)`;
    } else {
      loadMoreWrap.classList.add("hidden");
    }
  }
}

// ─── Returns History Panel ────────────────────────────
function toggleReturnsPanel() {
  const panel = document.getElementById("returns-history");
  if (!panel) return;
  if (activeTab === "Returned") {
    panel.classList.remove("hidden");
    renderReturns();
  } else {
    panel.classList.add("hidden");
  }
}

function renderReturns() {
  const container = document.getElementById("returns-list");
  if (!container) return;
  const search = document.getElementById("searchOrders").value.toLowerCase().trim();
  container.innerHTML = "";

  const filtered = allReturns.filter((r) => {
    if (!search) return true;
    const haystack = `${r.return_id} ${r.order_id} ${r.name} ${r.color} ${r.serial}`.toLowerCase();
    return haystack.includes(search);
  });

  document.getElementById("returnsCount").textContent = filtered.length;

  if (filtered.length === 0) {
    container.innerHTML = '<div class="no-data">No return records logged yet</div>';
    return;
  }

  filtered.slice().reverse().forEach((ret) => {
    const isFull = ret.return_type === "Full Return";
    const spareBadge = !isFull ? createSpareBadge(ret.spare_status) : "";
    const card = document.createElement("div");
    card.className = "order-card glass";
    card.innerHTML = `
      <div class="order-card-header">
        <div>
          <div class="order-id">${escapeHtml(ret.return_id || "-")}</div>
          <div class="order-date">${escapeHtml(formatDateDisplay(ret.return_date))} · Order: ${escapeHtml(ret.order_id || "-")}</div>
        </div>
        <div style="display:flex;gap:6px">
          ${isFull ? '<span class="badge badge-success">Full Return</span>' : '<span class="badge badge-warning">Damaged</span>'}
          ${spareBadge}
        </div>
      </div>
      <div style="font-size:13px;color:var(--text-muted);margin-bottom:8px">
        <strong>${escapeHtml(ret.name || "-")}</strong> · ${escapeHtml(ret.color || "-")} · Size ${escapeHtml(ret.size || "-")} · Serial: ${escapeHtml(ret.serial || "-")}
      </div>
      <div style="display:flex;gap:16px;font-size:13px;flex-wrap:wrap">
        <span>Set: <strong>${escapeHtml(ret.set_size || "-")}</strong></span>
        <span>Broken: <strong style="color:${Number(ret.broken_count) > 0 ? "var(--danger)" : "var(--success)"}">${escapeHtml(ret.broken_count ?? 0)}</strong></span>
        <span>Good: <strong style="color:var(--success)">${escapeHtml(ret.good_count ?? 0)}</strong></span>
        <span>Action: <strong>${escapeHtml(ret.action_taken || "-")}</strong></span>
      </div>
      ${ret.notes ? `<div style="font-size:12px;color:var(--text-muted);margin-top:6px;font-style:italic"><i class="ri-chat-3-line"></i> ${escapeHtml(ret.notes)}</div>` : ""}
    `;
    container.appendChild(card);
  });
}

function createSpareBadge(status) {
  if (status === "Available") return '<span class="badge badge-info">Spares Available</span>';
  if (status === "Used in Rebuild") return '<span class="badge badge-success">Rebuilt</span>';
  return "";
}

// ─── Quick Status Update ────────────────────────────────
async function quickUpdate(orderId, newStatus) {
  if (isActionBusy) return;
  isActionBusy = true;
  try {
    const result = await Api.updateOrder({ order_id: orderId, delivery_status: newStatus });
    if (!result.success) throw new Error(result.error || "Update failed");
    showToast(`Order marked as ${newStatus}`, "success");
    if (groupedOrders[orderId]) {
      groupedOrders[orderId].delivery_status = newStatus;
      groupedOrders[orderId].updated_by = getOperatorName() || groupedOrders[orderId].updated_by;
      groupedOrders[orderId].rows.forEach((r) => {
        r.delivery_status = newStatus;
      });
    }
    renderOrders();
  } catch (err) {
    showToast(err.message || "Update failed", "error");
  } finally {
    isActionBusy = false;
  }
}

// ─── Payment Modal ──────────────────────────────────────
function openPaymentModal(orderId) {
  const order = groupedOrders[orderId];
  if (!order) return;
  const due = order.due_amount || Math.max(0, order.total - (order.paid_amount || 0));
  document.getElementById("payModalOrderId").value = orderId;
  document.getElementById("payModalTotal").textContent = formatCurrency(order.total);
  document.getElementById("payModalPrevPaid").textContent = formatCurrency(order.paid_amount || 0);
  document.getElementById("payModalDue").textContent = formatCurrency(due);
  document.getElementById("payModalAmount").value = "";
  document.getElementById("payModalFull").checked = true;
  togglePayModalAmount();
  document.getElementById("paymentModal").classList.add("open");
}

function closePaymentModal() {
  document.getElementById("paymentModal").classList.remove("open");
}

function togglePayModalAmount() {
  const isFull = document.getElementById("payModalFull").checked;
  document.getElementById("payModalAmountRow").style.display = isFull ? "none" : "block";
}

async function confirmPayment() {
  const orderId = document.getElementById("payModalOrderId").value;
  const order = groupedOrders[orderId];
  if (!order) return;

  const isFull = document.getElementById("payModalFull").checked;
  let newPaidAmount;
  let newPayStatus;
  let newDueAmount;

  if (isFull) {
    newPaidAmount = order.total;
    newPayStatus = "Paid";
    newDueAmount = 0;
  } else {
    const additionalPay = parseNumber(document.getElementById("payModalAmount").value, 0);
    if (additionalPay <= 0) return showToast("Enter a valid positive amount", "error");
    const maxRemaining = Math.max(0, order.total - (order.paid_amount || 0));
    if (additionalPay > maxRemaining) {
      return showToast(`Amount exceeds due (${formatCurrency(maxRemaining)})`, "error");
    }
    newPaidAmount = (order.paid_amount || 0) + additionalPay;
    newDueAmount = Math.max(0, order.total - newPaidAmount);
    newPayStatus = newDueAmount <= 0 ? "Paid" : "Partial";
  }

  const btn = document.getElementById("confirmPayBtn");
  btn.disabled = true;
  try {
    const result = await Api.updateOrder({
      order_id: orderId,
      payment_status: newPayStatus,
      paid_amount: newPaidAmount,
      due_amount: newDueAmount,
    });
    if (!result.success) throw new Error(result.error || "Payment update failed");
    showToast(`Payment updated to ${newPayStatus}`, "success");
    order.payment_status = newPayStatus;
    order.paid_amount = newPaidAmount;
    order.due_amount = newDueAmount;
    order.rows.forEach((r) => {
      r.payment_status = newPayStatus;
      r.paid_amount = newPaidAmount;
      r.due_amount = newDueAmount;
    });
    closePaymentModal();
    renderOrders();
  } catch (err) {
    showToast(err.message || "Payment update failed", "error");
  } finally {
    btn.disabled = false;
  }
}

// ─── Update Modal ───────────────────────────────────────
function openUpdateModal(orderId) {
  const order = groupedOrders[orderId];
  if (!order) return;
  document.getElementById("updateOrderId").value = orderId;
  const validDel = ["Pending", "Packed", "Dispatched", "Delivered", "Returned", "Cancelled"];
  document.getElementById("updateDelivery").value = validDel.includes(order.delivery_status)
    ? order.delivery_status
    : "Pending";
  document.getElementById("updatePayStatus").value = order.payment_status || "Unpaid";
  document.getElementById("updatePayMethod").value = order.payment_method || "COD";
  document.getElementById("updateNotes").value = order.notes || "";
  document.getElementById("updateModal").classList.add("open");
}

function closeUpdateModal() {
  document.getElementById("updateModal").classList.remove("open");
}

async function saveUpdate() {
  const orderId = document.getElementById("updateOrderId").value;
  const order = groupedOrders[orderId];
  if (!order) return;

  const newDel = document.getElementById("updateDelivery").value;
  const newPayStatus = document.getElementById("updatePayStatus").value;
  const newPayMethod = document.getElementById("updatePayMethod").value;
  const newNotes = document.getElementById("updateNotes").value.trim();

  // Keep paid/due consistent when manually flipping payment status
  const payload = {
    order_id: orderId,
    delivery_status: newDel,
    payment_status: newPayStatus,
    payment_method: newPayMethod,
    notes: newNotes,
  };
  if (newPayStatus === "Paid") {
    payload.paid_amount = order.total;
    payload.due_amount = 0;
  } else if (newPayStatus === "Unpaid") {
    payload.paid_amount = 0;
    payload.due_amount = order.total;
  }

  const btn = document.getElementById("saveUpdateBtn");
  btn.disabled = true;
  try {
    // Route Cancelled through cancelOrder so inventory/customer stats reverse properly
    let result;
    if (newDel === "Cancelled" && order.delivery_status !== "Cancelled") {
      result = await Api.cancelOrder({ order_id: orderId });
      if (result && result.error && /invalid/i.test(result.error)) {
        result = await Api.updateOrder(payload);
      } else if (result && result.success) {
        await Api.updateOrder(payload);
      }
    } else {
      result = await Api.updateOrder(payload);
    }

    if (!result || !result.success) throw new Error(result?.error || "Update failed");
    showToast("Order updated", "success");
    Object.assign(order, payload);
    order.rows.forEach((r) => Object.assign(r, payload));
    closeUpdateModal();
    renderOrders();
  } catch (err) {
    showToast(err.message || "Update failed", "error");
  } finally {
    btn.disabled = false;
  }
}

// ─── Return Management ──────────────────────────────────
let returnMaxQty = 0;

function openReturnModal(orderId, serial, name, color, size, unitPrice, qty) {
  const order = groupedOrders[orderId];
  if (!order) return;

  document.getElementById("returnOrderId").value = orderId;
  document.getElementById("returnSerial").value = serial;
  document.getElementById("returnName").value = name;
  document.getElementById("returnColor").value = color;
  document.getElementById("returnSize").value = size;

  let unitPriceInput = document.getElementById("returnUnitPrice");
  if (!unitPriceInput) {
    unitPriceInput = document.createElement("input");
    unitPriceInput.type = "hidden";
    unitPriceInput.id = "returnUnitPrice";
    document.querySelector("#returnModal .modal-body").appendChild(unitPriceInput);
  }
  unitPriceInput.value = unitPrice;

  const invItem = findInventoryMatch(inventoryCache, serial, name, color, size);
  const setSize = invItem ? (parseInt(invItem["CHURI IN A SET"], 10) || 12) : 12;
  const setPrice = parseNumber(unitPrice, 0) * setSize;

  let parsedQty = parseInt(qty, 10) || 0;
  if (parsedQty <= 0 || parsedQty > 500) parsedQty = setSize;
  returnMaxQty = parsedQty;

  document.getElementById("returnTotalCount").value = returnMaxQty;
  document.getElementById("returnBrokenCount").value = "0";
  document.getElementById("returnNotes").value = "";
  document.getElementById("returnPreview").style.display = "none";

  document.getElementById("returnItemInfo").innerHTML = `
    <strong>${escapeHtml(orderId)}</strong> — ${escapeHtml(name)} · ${escapeHtml(color)} · Size ${escapeHtml(size)}<br>
    <span style="color:var(--text-muted)">Customer: ${escapeHtml(order.customer_name)} · ${escapeHtml(order.customer_phone)}${order.customer_address ? " · " + escapeHtml(order.customer_address) : ""}</span><br>
    <span style="color:var(--accent);font-weight:600">Set Price: ${formatCurrency(setPrice)} (${setSize} pcs/set)</span>
  `;

  updateReturnPreview();
  document.getElementById("returnModal").classList.add("open");
}

function adjustReturnQty(delta) {
  const input = document.getElementById("returnTotalCount");
  const newVal = Math.max(1, Math.min(returnMaxQty, (parseInt(input.value, 10) || 0) + delta));
  input.value = newVal;
  const brokenInput = document.getElementById("returnBrokenCount");
  if ((parseInt(brokenInput.value, 10) || 0) > newVal) brokenInput.value = newVal;
  updateReturnPreview();
}

function adjustDamagedQty(delta) {
  const totalCount = parseInt(document.getElementById("returnTotalCount").value, 10) || 0;
  const input = document.getElementById("returnBrokenCount");
  const newVal = Math.max(0, Math.min(totalCount, (parseInt(input.value, 10) || 0) + delta));
  input.value = newVal;
  updateReturnPreview();
}

function updateReturnPreview() {
  const totalReturning = parseInt(document.getElementById("returnTotalCount").value, 10) || 0;
  const broken = parseInt(document.getElementById("returnBrokenCount").value, 10) || 0;
  const good = Math.max(0, totalReturning - broken);
  const unitPrice = parseNumber(document.getElementById("returnUnitPrice")?.value, 0);
  const preview = document.getElementById("returnPreview");

  document.getElementById("returnGoodDisplay").textContent = good;
  document.getElementById("returnDamagedDisplay").textContent = broken;

  if (totalReturning > 0) {
    preview.style.display = "block";
    preview.style.background = "rgba(59, 130, 246, 0.1)";
    preview.style.color = "var(--info)";
    preview.innerHTML = `<strong>Refund: ${formatCurrency(totalReturning * unitPrice)}</strong> — ${good} good + ${broken} damaged`;
    document.getElementById("confirmReturnBtn").disabled = false;
  } else {
    preview.style.display = "none";
    document.getElementById("confirmReturnBtn").disabled = true;
  }

  document.getElementById("returnTotalCount").oninput = () => adjustReturnQty(0);
  document.getElementById("returnBrokenCount").oninput = () => adjustDamagedQty(0);
}

function closeReturnModal() {
  document.getElementById("returnModal").classList.remove("open");
}

async function confirmReturn() {
  const btn = document.getElementById("confirmReturnBtn");
  btn.disabled = true;
  btn.innerHTML = '<div class="spinner" style="width:18px;height:18px;margin:0 auto"></div>';

  const totalReturning = parseInt(document.getElementById("returnTotalCount").value, 10) || 0;
  const brokenCount = parseInt(document.getElementById("returnBrokenCount").value, 10) || 0;
  const goodCount = Math.max(0, totalReturning - brokenCount);

  const payload = {
    order_id: document.getElementById("returnOrderId").value,
    serial: document.getElementById("returnSerial").value,
    name: document.getElementById("returnName").value,
    color: document.getElementById("returnColor").value,
    size: document.getElementById("returnSize").value,
    unit_price: parseNumber(document.getElementById("returnUnitPrice").value, 0),
    good_count: goodCount,
    broken_count: brokenCount,
    notes: document.getElementById("returnNotes").value.trim(),
  };

  try {
    const result = await Api.processReturn(payload);
    if (!result.success) throw new Error(result.error || "Return failed");

    if (brokenCount === 0) {
      showToast("Return processed — All pieces restocked", "success");
    } else {
      showToast(`Return processed — ${goodCount} restocked, ${brokenCount} damaged`, "warning");
    }

    closeReturnModal();
    await loadOrders();
  } catch (err) {
    showToast(err.message || "Return failed", "error");
  } finally {
    btn.disabled = false;
    btn.innerHTML = "Process Return";
  }
}

// ─── Rebuild Banner Stubs (for backend support) ─────────
function dismissRebuild() {
  const banner = document.getElementById("rebuildBanner");
  if (banner) banner.style.display = "none";
}

// ─── Automated Invoice Printing ─────────────────────────
function printOrder(id) {
  const order = groupedOrders[id];
  if (!order) return;

  const printWindow = window.open("", "_blank");
  if (!printWindow) {
    showToast("Popup blocked — please allow popups to print", "warning");
    return;
  }

  const items = getOrderItems(order);
  const deliveryFee = inferDeliveryFee(order);
  const subtotal = order.subtotal || items.reduce((s, it) => s + it.lineTotal, 0);

  const itemsHtml = items.length > 0
    ? items.map((it) => {
        const sets = Math.floor(it.quantity / it.setSize);
        const pcs = it.quantity % it.setSize;
        let qtyDisplay = "";
        if (sets > 0) qtyDisplay += `${sets} Set${sets > 1 ? "s" : ""}`;
        if (pcs > 0) qtyDisplay += (sets > 0 ? " + " : "") + `${pcs} Pcs`;
        if (!qtyDisplay) qtyDisplay = `${it.quantity} Pcs`;

        const title = `${it.category}${it.match?.Design ? ` (${it.match.Design})` : ""} - ${it.color} (Size ${it.size})`;
        return `
          <tr>
            <td style="padding:8px;border-bottom:1px solid #ddd;">${escapeHtml(title)}</td>
            <td style="padding:8px;border-bottom:1px solid #ddd;text-align:center;">${escapeHtml(qtyDisplay)}</td>
            <td style="padding:8px;border-bottom:1px solid #ddd;text-align:right;">${formatCurrency(it.lineTotal)}</td>
          </tr>
        `;
      }).join("")
    : `<tr><td colspan="3" style="padding:8px;text-align:center;color:#666;">Order items unavailable</td></tr>`;

  const paid = order.paid_amount || 0;
  const due = order.due_amount !== undefined ? order.due_amount : Math.max(0, order.total - paid);

  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <title>Invoice ${escapeHtml(order.order_id)}</title>
      <style>
        body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; padding: 20px; color: #000; }
        .header { text-align: center; border-bottom: 2px solid #000; padding-bottom: 10px; margin-bottom: 20px; }
        .header h1 { margin: 0; font-size: 24px; letter-spacing: 2px; }
        .details { margin-bottom: 20px; font-size: 14px; line-height: 1.6; }
        .details strong { width: 95px; display: inline-block; }
        table { width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px; }
        th { background: #f5f5f5; padding: 10px 8px; text-align: left; border-bottom: 2px solid #000; }
        .totals { margin-left: auto; width: 280px; font-size: 14px; }
        .totals-row { display: flex; justify-content: space-between; padding: 4px 0; }
        .totals-row.grand { font-size: 18px; font-weight: bold; border-top: 2px solid #000; padding-top: 8px; margin-top: 4px; }
        .note { margin-top: 16px; padding: 10px; border: 1px dashed #aaa; font-size: 12px; clear: both; }
      </style>
    </head>
    <body onload="window.print();">
      <div class="header">
        <h1>MIHIRA</h1>
        <p style="margin:4px 0 0;font-size:12px;color:#555;">Order Invoice / Receipt</p>
      </div>
      <div class="details">
        <div><strong>Order ID:</strong> ${escapeHtml(order.order_id)}</div>
        <div><strong>Date:</strong> ${escapeHtml(formatDateDisplay(order.date))} ${escapeHtml(formatTimeDisplay(order.time))}</div>
        <div><strong>Customer:</strong> ${escapeHtml(order.customer_name)}</div>
        <div><strong>Phone:</strong> ${escapeHtml(order.customer_phone)}</div>
        ${order.customer_address ? `<div><strong>Address:</strong> ${escapeHtml(order.customer_address)}</div>` : ""}
        ${order.payment_method ? `<div><strong>Method:</strong> ${escapeHtml(order.payment_method)}</div>` : ""}
      </div>
      <table>
        <thead>
          <tr>
            <th>Item</th>
            <th style="text-align:center;">Qty</th>
            <th style="text-align:right;">Total</th>
          </tr>
        </thead>
        <tbody>${itemsHtml}</tbody>
      </table>
      <div class="totals">
        <div class="totals-row"><span>Subtotal:</span><span>${formatCurrency(subtotal)}</span></div>
        ${deliveryFee > 0 ? `<div class="totals-row"><span>Delivery Fee:</span><span>${formatCurrency(deliveryFee)}</span></div>` : ""}
        ${order.discount ? `<div class="totals-row"><span>Discount:</span><span>-${escapeHtml(order.discount)}</span></div>` : ""}
        <div class="totals-row grand"><span>Total:</span><span>${formatCurrency(order.total)}</span></div>
        <div class="totals-row"><span>Paid:</span><span>${formatCurrency(paid)}</span></div>
        <div class="totals-row"><span>Due:</span><span>${formatCurrency(due)}</span></div>
      </div>
      ${order.notes ? `<div class="note"><strong>Note:</strong> ${escapeHtml(order.notes)}</div>` : ""}
    </body>
    </html>
  `;

  printWindow.document.write(html);
  printWindow.document.close();
}

// ─── Order Detail Popup ─────────────────────────────────
function openOrderDetail(orderId) {
  const order = groupedOrders[orderId];
  if (!order) return;

  const cleanDate = formatDateDisplay(order.date);
  const cleanTime = formatTimeDisplay(order.time);
  const waPhone = normalizePhone(order.customer_phone);
  const waHref = waPhone && waPhone.startsWith("01") ? `https://wa.me/88${waPhone}` : "";

  document.getElementById("detailOrderId").textContent = order.order_id;
  document.getElementById("detailOrderMeta").textContent =
    `${cleanDate}${cleanTime ? " · " + cleanTime : ""}${order.updated_by ? " · Updated by " + order.updated_by : ""}`;

  document.getElementById("detailCustomerInfo").innerHTML = `
    <div style="display:flex;flex-direction:column;gap:10px;padding:14px;background:rgba(201,168,130,0.06);border:1px solid rgba(201,168,130,0.18);border-radius:10px;width:100%;">
      <div style="display:flex;align-items:center;gap:10px;">
        <div style="width:40px;height:40px;border-radius:50%;background:rgba(201,168,130,0.15);display:flex;align-items:center;justify-content:center;flex-shrink:0;">
          <i class="ri-user-3-line" style="font-size:20px;color:var(--primary);"></i>
        </div>
        <div style="flex:1;min-width:0;">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span style="font-size:17px;font-weight:700;color:var(--text);">${escapeHtml(order.customer_name)}</span>
            <span class="copyable-info" id="detailCopyName" title="Copy name" style="padding:4px 8px;border-radius:6px;background:rgba(201,168,130,0.12);">
              <i class="ri-file-copy-line" style="font-size:14px;color:var(--accent);"></i>
            </span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;margin-top:4px;flex-wrap:wrap;">
            <a href="tel:${escapeHtml(order.customer_phone)}" style="font-size:14px;color:var(--primary);text-decoration:none;font-weight:600;">
              <i class="ri-phone-line" style="font-size:13px;"></i> ${escapeHtml(order.customer_phone)}
            </a>
            <span class="copyable-info" id="detailCopyPhone" title="Copy phone" style="padding:4px 8px;border-radius:6px;background:rgba(201,168,130,0.12);">
              <i class="ri-file-copy-line" style="font-size:14px;color:var(--accent);"></i>
            </span>
            ${waHref ? `<a href="${waHref}" target="_blank" rel="noopener" style="font-size:12px;color:#10b981;text-decoration:none;font-weight:600;display:inline-flex;align-items:center;gap:3px;"><i class="ri-whatsapp-line"></i> WhatsApp</a>` : ""}
          </div>
        </div>
      </div>
      ${order.customer_address ? `
        <div style="display:flex;align-items:flex-start;gap:8px;padding-top:8px;border-top:1px dashed rgba(201,168,130,0.2);">
          <i class="ri-map-pin-2-line" style="font-size:16px;color:var(--warning);margin-top:1px;flex-shrink:0;"></i>
          <span style="font-size:13px;color:var(--text-muted);line-height:1.5;flex:1;">${escapeHtml(order.customer_address)}</span>
          <span class="copyable-info" id="detailCopyAddress" title="Copy address" style="padding:3px 6px;border-radius:6px;background:rgba(201,168,130,0.12);">
            <i class="ri-file-copy-line" style="font-size:13px;color:var(--accent);"></i>
          </span>
        </div>
      ` : ""}
      <div style="display:flex;justify-content:flex-end;">
        <button class="btn btn-outline" id="detailCopyCourierBtn" style="padding:6px 12px;font-size:12px;">
          <i class="ri-clipboard-line"></i> Copy for Courier
        </button>
      </div>
    </div>
  `;

  document.getElementById("detailCopyName")?.addEventListener("click", (e) => copyToClipboard(order.customer_name, "Name", e));
  document.getElementById("detailCopyPhone")?.addEventListener("click", (e) => copyToClipboard(order.customer_phone, "Phone", e));
  document.getElementById("detailCopyAddress")?.addEventListener("click", (e) => copyToClipboard(order.customer_address, "Address", e));
  document.getElementById("detailCopyCourierBtn")?.addEventListener("click", (e) => copyCourierInfo(order.order_id, e));

  document.getElementById("detailBadges").innerHTML =
    createBadge(order.delivery_status) +
    createBadge(order.payment_status) +
    (order.payment_method ? `<span class="badge badge-default">${escapeHtml(order.payment_method)}</span>` : "");

  // Items
  const itemsListEl = document.getElementById("detailItemsList");
  itemsListEl.innerHTML = buildDetailItemCards(order);
  itemsListEl.querySelectorAll(".js-return-item-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      closeOrderDetail();
      openReturnModal(
        btn.dataset.orderId,
        btn.dataset.serial,
        btn.dataset.name,
        btn.dataset.color,
        btn.dataset.size,
        btn.dataset.unitPrice,
        btn.dataset.qty
      );
    });
  });

  // Notes
  const notesSection = document.getElementById("detailNotesSection");
  if (order.notes) {
    notesSection.style.display = "block";
    document.getElementById("detailNotes").innerHTML = `<i class="ri-sticky-note-line"></i> ${escapeHtml(order.notes)}`;
  } else {
    notesSection.style.display = "none";
  }

  // Financials
  const deliveryFee = inferDeliveryFee(order);
  const paidAmt = order.paid_amount || 0;
  const dueAmt = order.due_amount !== undefined ? order.due_amount : Math.max(0, order.total - paidAmt);
  document.getElementById("detailFinancials").innerHTML = `
    <div style="display:flex;justify-content:space-between;"><span>Subtotal</span><span>${formatCurrency(order.subtotal || order.total)}</span></div>
    ${deliveryFee > 0 ? `<div style="display:flex;justify-content:space-between;"><span>Delivery Fee</span><span>${formatCurrency(deliveryFee)}</span></div>` : ""}
    ${order.discount ? `<div style="display:flex;justify-content:space-between;"><span>Discount</span><span style="color:var(--accent)">-${escapeHtml(order.discount)}</span></div>` : ""}
    ${paidAmt > 0 || dueAmt > 0 ? `
      <div style="display:flex;justify-content:space-between;"><span>Paid</span><span style="color:var(--success)">${formatCurrency(paidAmt)}</span></div>
      <div style="display:flex;justify-content:space-between;"><span>Due</span><span style="color:${dueAmt > 0 ? "var(--danger)" : "var(--success)"}">${formatCurrency(dueAmt)}</span></div>
    ` : ""}
    <div style="display:flex;justify-content:space-between;padding-top:6px;border-top:1px solid var(--border);font-size:18px;font-weight:700;">
      <span>Total</span><span>${formatCurrency(order.total)}</span>
    </div>
  `;

  // Actions
  const id = order.order_id;
  let actionsHtml = `<button class="btn btn-outline" style="flex:1" onclick="closeOrderDetail();printOrder('${escapeHtml(id)}')"><i class="ri-printer-line"></i> Print</button>`;
  if (order.delivery_status === "Pending") {
    actionsHtml += `<button class="btn btn-info" style="flex:1" onclick="closeOrderDetail();quickUpdate('${escapeHtml(id)}','Packed')"><i class="ri-inbox-archive-line"></i> Pack</button>`;
  }
  if (order.delivery_status === "Packed") {
    actionsHtml += `<button class="btn btn-warning" style="flex:1" onclick="closeOrderDetail();quickUpdate('${escapeHtml(id)}','Dispatched')"><i class="ri-truck-line"></i> Dispatch</button>`;
  }
  if (order.delivery_status === "Dispatched") {
    actionsHtml += `<button class="btn btn-success" style="flex:1" onclick="closeOrderDetail();quickUpdate('${escapeHtml(id)}','Delivered')"><i class="ri-check-line"></i> Delivered</button>`;
  }
  if (order.payment_status !== "Paid") {
    actionsHtml += `<button class="btn btn-success" style="flex:1" onclick="closeOrderDetail();openPaymentModal('${escapeHtml(id)}')"><i class="ri-money-dollar-circle-line"></i> Pay</button>`;
  }
  if (order.delivery_status === "Pending" || order.delivery_status === "Packed") {
    actionsHtml += `<button class="btn btn-outline" style="flex:1;border-color:var(--info);color:var(--info)" onclick="closeOrderDetail();openEditOrderModal('${escapeHtml(id)}')"><i class="ri-edit-line"></i> Edit</button>`;
  }
  actionsHtml += `<button class="btn btn-outline" style="flex:1" onclick="closeOrderDetail();openUpdateModal('${escapeHtml(id)}')"><i class="ri-settings-4-line"></i> Update</button>`;
  if (order.delivery_status !== "Delivered" && order.delivery_status !== "Cancelled" && order.delivery_status !== "Returned") {
    actionsHtml += `<button class="btn btn-danger" style="flex:1" onclick="closeOrderDetail();cancelOrder('${escapeHtml(id)}')"><i class="ri-close-circle-line"></i> Cancel</button>`;
  }
  document.getElementById("detailActions").innerHTML = actionsHtml;

  document.getElementById("orderDetailModal").classList.add("open");
}

function closeOrderDetail() {
  document.getElementById("orderDetailModal").classList.remove("open");
}

function buildDetailItemCards(order) {
  const items = getOrderItems(order);
  if (items.length === 0) {
    return '<div class="no-data" style="padding:16px;">No line items found for this order</div>';
  }

  const canReturn = order.delivery_status !== "Returned" && order.delivery_status !== "Pending" && order.delivery_status !== "Cancelled";

  return items.map((item) => {
    const imgUrl = item.match ? getFirstImageUrl(item.match["IMAGE LINK"], item.match.IMAGES) : "";
    const designLabel = item.match?.Design ? ` (${escapeHtml(item.match.Design)})` : "";
    const typeBadge = item.match?.Type ? `<span class="badge-type">${escapeHtml(item.match.Type)}</span> ` : "";
    const shadeLabel = item.match?.["Color Shade"] ? ` · ${escapeHtml(item.match["Color Shade"])}` : "";
    const qtyDisplay = formatStockDisplay(item.quantity, item.setSize);
    const recoveredBadge = item.recovered
      ? `<span class="badge badge-warning" style="font-size:9px;padding:1px 5px;" title="Auto-recovered from Google Sheet date-formatted quantity">Auto-fixed</span>`
      : "";

    return `
      <div class="order-item-card" style="display:flex;justify-content:space-between;align-items:center;">
        <div style="display:flex;gap:12px;align-items:center;flex:1;min-width:0;">
          ${imgUrl
            ? `<img src="${escapeHtml(imgUrl)}" class="order-item-img" referrerpolicy="no-referrer" onerror="this.style.display='none'">`
            : `<div class="order-item-img" style="display:flex;align-items:center;justify-content:center;color:var(--text-muted);"><i class="ri-image-line" style="font-size:20px;"></i></div>`}
          <div class="order-item-info" style="min-width:0;">
            <div class="order-item-title">${escapeHtml(item.category)}${designLabel} ${recoveredBadge}</div>
            <div class="order-item-meta">${typeBadge}${escapeHtml(item.color)}${shadeLabel} · Size ${escapeHtml(item.size)}${item.serial ? ` · #${escapeHtml(item.serial)}` : ""}</div>
            <div style="display:flex;gap:12px;margin-top:4px;font-size:12px;align-items:center;flex-wrap:wrap;">
              <span style="font-weight:600;color:var(--text);">${qtyDisplay} (${item.quantity} pcs)</span>
              <span style="font-weight:700;color:var(--accent);">${formatCurrency(item.lineTotal)}</span>
            </div>
          </div>
        </div>
        ${canReturn && item.serial ? `
          <button class="btn-icon danger js-return-item-btn"
            data-order-id="${escapeHtml(order.order_id)}"
            data-serial="${escapeHtml(item.serial)}"
            data-name="${escapeHtml(item.category)}"
            data-color="${escapeHtml(item.color)}"
            data-size="${escapeHtml(item.size)}"
            data-unit-price="${escapeHtml(item.unitPrice)}"
            data-qty="${escapeHtml(item.quantity)}"
            title="Return Item" style="flex-shrink:0;">
            <i class="ri-arrow-go-back-line"></i>
          </button>` : ""}
      </div>`;
  }).join("");
}

// ─── Cancel Order ───────────────────────────────────────
async function cancelOrder(orderId) {
  if (isActionBusy) return;
  if (!confirm(`Cancel order ${orderId}?\n\nStock will be returned to inventory and customer total spent will be adjusted (once updated backend.gs is deployed).`)) return;

  isActionBusy = true;
  try {
    let result = await Api.cancelOrder({ order_id: orderId });
    if (result && result.error && /invalid/i.test(result.error)) {
      result = await Api.updateOrder({ order_id: orderId, delivery_status: "Cancelled" });
    }
    if (!result || !result.success) throw new Error(result?.error || "Cancel failed");
    showToast("Order cancelled", "warning");
    if (groupedOrders[orderId]) {
      groupedOrders[orderId].delivery_status = "Cancelled";
      groupedOrders[orderId].rows.forEach((r) => { r.delivery_status = "Cancelled"; });
    }
    renderOrders();
  } catch (err) {
    showToast(err.message || "Cancel failed", "error");
  } finally {
    isActionBusy = false;
  }
}

// ─── Edit Order Products ────────────────────────────────
function openEditOrderModal(orderId) {
  const order = groupedOrders[orderId];
  if (!order) return;

  const items = getOrderItems(order);
  const deliveryFee = inferDeliveryFee(order);
  document.getElementById("editOrderId").value = orderId;
  const container = document.getElementById("editItemsContainer");

  container.innerHTML = items.map((item, idx) => `
    <div class="edit-item-row" style="background:var(--input-bg);padding:12px;border-radius:8px;border:1px solid var(--border);display:flex;flex-direction:column;gap:8px;" data-idx="${idx}">
      <div style="font-size:13px;font-weight:600;color:var(--text);">${escapeHtml(item.category)} · ${escapeHtml(item.color)} · Size ${escapeHtml(item.size)}</div>
      <div style="font-size:11px;color:var(--text-muted);">Serial: ${escapeHtml(item.serial || "-")}</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <div class="form-group" style="margin:0;">
          <label style="font-size:11px;">Quantity (pcs)</label>
          <input type="number" class="edit-qty" value="${item.quantity}" min="1" data-serial="${escapeHtml(item.serial)}" style="padding:8px;">
        </div>
        <div class="form-group" style="margin:0;">
          <label style="font-size:11px;">Unit Price / pc (৳)</label>
          <input type="number" class="edit-price" value="${Math.round(item.unitPrice * 100) / 100}" min="0" step="0.01" data-serial="${escapeHtml(item.serial)}" style="padding:8px;">
        </div>
      </div>
    </div>
  `).join("") + `
    <div class="form-group" style="margin-top:6px;">
      <label style="font-size:11px;">Delivery Fee (৳) — preserved in order total</label>
      <input type="number" id="editDeliveryFee" value="${deliveryFee}" min="0" style="padding:8px;">
    </div>
  `;

  document.getElementById("editOrderModal").classList.add("open");
}

function closeEditOrderModal() {
  document.getElementById("editOrderModal").classList.remove("open");
}

async function saveEditOrder() {
  const orderId = document.getElementById("editOrderId").value;
  const order = groupedOrders[orderId];
  if (!order) return;

  const oldItems = getOrderItems(order);
  const qtyInputs = document.querySelectorAll("#editItemsContainer .edit-qty");
  const priceInputs = document.querySelectorAll("#editItemsContainer .edit-price");
  const deliveryFee = parseNumber(document.getElementById("editDeliveryFee")?.value, 0);

  const newQuantities = Array.from(qtyInputs).map((i) => Math.max(1, parseInt(i.value, 10) || 1));
  const newPrices = Array.from(priceInputs).map((i) => Math.max(0, parseFloat(i.value) || 0));

  let newSubtotal = 0;
  newQuantities.forEach((q, i) => {
    newSubtotal += q * newPrices[i];
  });
  newSubtotal = Math.round(newSubtotal);

  const discountAmt = parseDiscountAmount(order.discount, newSubtotal);
  const newTotal = Math.max(0, Math.round(newSubtotal - discountAmt + deliveryFee));
  const newDue = Math.max(0, newTotal - (order.paid_amount || 0));
  const totalQty = newQuantities.reduce((s, q) => s + q, 0);

  const newItemsJson = oldItems.map((it, idx) => ({
    serial: it.serial,
    name: it.category,
    color: it.color,
    size: it.size,
    qty: newQuantities[idx],
    unit_price: newPrices[idx],
    set_size: it.setSize,
  }));

  const btn = document.getElementById("saveEditOrderBtn");
  btn.disabled = true;

  try {
    const payload = {
      order_id: orderId,
      quantity: newQuantities.join(", "),
      unit_price: newPrices.join(", "),
      total_quantity: totalQty,
      total_price: newSubtotal,
      delivery_fee: deliveryFee,
      total_amount: newTotal,
      due_amount: newDue,
      items_json: JSON.stringify(newItemsJson),
    };

    let result = await Api.editOrder(payload);
    if (result && result.error && /invalid/i.test(result.error)) {
      result = await Api.updateOrder(payload);
    }
    if (!result || !result.success) throw new Error(result?.error || "Edit failed");

    showToast("Order updated successfully", "success");

    const firstRow = order.rows[0];
    Object.assign(firstRow, payload);
    order.subtotal = newSubtotal;
    order.delivery_fee = deliveryFee;
    order.total = newTotal;
    order.due_amount = newDue;

    closeEditOrderModal();
    renderOrders();
  } catch (err) {
    showToast(err.message || "Edit failed", "error");
  } finally {
    btn.disabled = false;
  }
}
