/**
 * Customers Page — Normalized directory, live order stats, duplicate detection,
 * search, sort, copy/WhatsApp, and order history panel.
 */
let customers = [];
let orders = [];
let enrichedCustomers = [];
let inventoryCache = [];

document.addEventListener("DOMContentLoaded", async () => {
  const searchEl = document.getElementById("searchCust");
  let searchTimer = null;
  searchEl.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderTable, 120);
  });
  document.getElementById("sortCust").addEventListener("change", renderTable);

  // Close panel when clicking outside
  document.addEventListener("click", (e) => {
    const panel = document.getElementById("custPanel");
    if (!panel || !panel.classList.contains("open")) return;
    if (!panel.contains(e.target) && !e.target.closest("#custBody tr")) {
      closePanel();
    }
  });

  await loadCustomers();
});

async function loadCustomers(showFeedback = false) {
  const btn = document.getElementById("refreshCustBtn");
  if (btn && showFeedback) {
    btn.disabled = true;
    btn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Refreshing...';
  }

  try {
    const [custData, orderData, invData] = await Promise.all([
      Api.getCustomers(),
      Api.getOrders(),
      Api.getInventory().catch(() => []),
    ]);

    customers = Array.isArray(custData) ? custData : [];
    orders = Array.isArray(orderData) ? orderData : [];
    inventoryCache = Array.isArray(invData) ? invData : [];

    if (typeof window.__setKnownOrderCount === "function") {
      window.__setKnownOrderCount(orders.length);
    }

    buildEnrichedCustomers();
    renderStats();
    renderTable();
    document.getElementById("loading").classList.add("hidden");
    document.getElementById("custTable").classList.remove("hidden");
    if (showFeedback) showToast("Customers refreshed", "success");
  } catch (err) {
    console.error("Customers load error:", err);
    showToast("Failed to load data", "error");
  } finally {
    if (btn && showFeedback) {
      btn.disabled = false;
      btn.innerHTML = '<i class="ri-refresh-line"></i> Refresh';
    }
  }
}

/**
 * Merge duplicate customer rows by normalized phone and compute accurate
 * TotalOrders, TotalSpent, and OpenDue directly from non-cancelled ORDERS.
 */
function buildEnrichedCustomers() {
  const byPhone = {};
  let duplicateRows = 0;

  customers.forEach((c) => {
    const normPhone = normalizePhone(c.Phone);
    const key = normPhone || safeStr(c.Phone).trim();
    if (!key) return;

    if (byPhone[key]) {
      duplicateRows++;
      if (!byPhone[key].Name && c.Name) byPhone[key].Name = c.Name;
      if (!byPhone[key].Address && c.Address) byPhone[key].Address = c.Address;
      if (!byPhone[key].JoinDate && c.JoinDate) byPhone[key].JoinDate = c.JoinDate;
      return;
    }

    byPhone[key] = {
      Phone: normPhone || safeStr(c.Phone).trim(),
      Name: safeStr(c.Name || "Guest").trim(),
      Address: safeStr(c.Address || "").trim(),
      JoinDate: c.JoinDate || "",
      orders: [],
      orderCount: 0,
      totalSpent: 0,
      totalDue: 0,
    };
  });

  // Deduplicate orders by order_id and attach to customer
  const seenOrderIds = new Set();
  orders.forEach((o) => {
    const oid = safeStr(o.order_id).trim();
    if (!oid || seenOrderIds.has(oid)) return;
    seenOrderIds.add(oid);

    const normPhone = normalizePhone(o.customer_phone || o.customer_id);
    if (!normPhone) return;

    if (!byPhone[normPhone]) {
      byPhone[normPhone] = {
        Phone: normPhone,
        Name: safeStr(o.customer_name || "Guest").trim(),
        Address: safeStr(o.customer_address || "").trim(),
        JoinDate: o.date || "",
        orders: [],
        orderCount: 0,
        totalSpent: 0,
        totalDue: 0,
      };
    }

    const entry = byPhone[normPhone];
    entry.orders.push(o);
    if (o.delivery_status !== "Cancelled" && o.delivery_status !== "Returned") {
      const total = parseNumber(o.total_amount, parseNumber(o.total_price, 0));
      entry.orderCount += 1;
      entry.totalSpent += total;
      if (o.payment_status !== "Paid") {
        entry.totalDue += parseNumber(o.due_amount, Math.max(0, total - parseNumber(o.paid_amount, 0)));
      }
    }
  });

  const notice = document.getElementById("dupCustNotice");
  if (notice) {
    if (duplicateRows > 0) {
      notice.style.display = "flex";
      notice.innerHTML = `<span><i class="ri-information-line"></i> Merged <strong>${duplicateRows}</strong> duplicate phone row(s) in view. Run sheet cleanup in <code>backend.gs</code> to merge permanently.</span>`;
    } else {
      notice.style.display = "none";
    }
  }

  enrichedCustomers = Object.values(byPhone);
}

window.resetCustomerFilters = () => {
  document.getElementById("searchCust").value = "";
  document.getElementById("sortCust").value = "name";
  renderTable();
};

function renderStats() {
  const total = enrichedCustomers.length;
  const totalSpent = enrichedCustomers.reduce((s, c) => s + c.totalSpent, 0);
  const totalDue = enrichedCustomers.reduce((s, c) => s + c.totalDue, 0);
  const avgSpent = total > 0 ? totalSpent / total : 0;

  document.getElementById("custStats").innerHTML = `
    <div class="stat-card glass"><div class="stat-icon blue"><i class="ri-user-heart-line"></i></div><div class="stat-label">Unique Customers</div><div class="stat-value">${total}</div></div>
    <div class="stat-card glass"><div class="stat-icon green"><i class="ri-money-dollar-circle-line"></i></div><div class="stat-label">Net Order Revenue</div><div class="stat-value">${formatCurrency(totalSpent)}</div></div>
    <div class="stat-card glass"><div class="stat-icon cyan"><i class="ri-line-chart-line"></i></div><div class="stat-label">Avg Spent / Customer</div><div class="stat-value">${formatCurrency(avgSpent)}</div></div>
    <div class="stat-card glass"><div class="stat-icon red"><i class="ri-error-warning-line"></i></div><div class="stat-label">Open Due</div><div class="stat-value">${formatCurrency(totalDue)}</div></div>
  `;
}

function renderTable() {
  const search = document.getElementById("searchCust").value.toLowerCase().trim();
  const searchDigits = normalizePhone(search);
  const sort = document.getElementById("sortCust").value;
  const tbody = document.getElementById("custBody");

  const filtered = enrichedCustomers.filter((c) => {
    if (!search) return true;
    const haystack = `${c.Phone} ${c.Name} ${c.Address}`.toLowerCase();
    const phoneMatch = searchDigits && searchDigits.length >= 4 && c.Phone.includes(searchDigits);
    return haystack.includes(search) || phoneMatch;
  });

  filtered.sort((a, b) => {
    if (sort === "spent") return b.totalSpent - a.totalSpent;
    if (sort === "orders") return b.orderCount - a.orderCount;
    return String(a.Name || "").localeCompare(String(b.Name || ""));
  });

  tbody.innerHTML = "";
  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="no-data">No customers found</td></tr>';
    return;
  }

  filtered.forEach((c) => {
    const tr = document.createElement("tr");
    tr.className = "clickable";
    tr.innerHTML = `
      <td><span class="copyable-info js-copy-ph">${escapeHtml(c.Phone)}<i class="ri-file-copy-line copy-indicator"></i></span></td>
      <td>${escapeHtml(c.Name || "-")}</td>
      <td style="max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(c.Address)}">${escapeHtml(c.Address || "-")}</td>
      <td>${escapeHtml(formatDateDisplay(c.JoinDate) || "-")}</td>
      <td>${c.orderCount}</td>
      <td>${formatCurrency(c.totalSpent)}</td>
      <td style="color:${c.totalDue > 0 ? "var(--danger)" : "var(--text-muted)"};font-weight:${c.totalDue > 0 ? "600" : "400"};">${c.totalDue > 0 ? formatCurrency(c.totalDue) : "-"}</td>
    `;
    tr.querySelector(".js-copy-ph")?.addEventListener("click", (e) => copyToClipboard(c.Phone, "Phone", e));
    tr.addEventListener("click", () => openPanel(c));
    tbody.appendChild(tr);
  });
}

function openPanel(customer) {
  document.getElementById("panelCustName").textContent = customer.Name || customer.Phone;
  const waHref = customer.Phone && customer.Phone.startsWith("01") ? `https://wa.me/88${customer.Phone}` : "";

  const orderHtml = customer.orders.length > 0
    ? customer.orders.slice().reverse().map((o) => {
        const items = parseOrderItems(o, inventoryCache);
        const total = parseNumber(o.total_amount, parseNumber(o.total_price, 0));
        return `
          <div style="background:var(--input-bg);border:1px solid var(--border);padding:12px;border-radius:8px;margin-bottom:8px">
            <div class="flex-between" style="margin-bottom:6px">
              <span style="font-weight:600;font-size:13px">${escapeHtml(o.order_id)}</span>
              <div style="display:flex;gap:4px;">
                ${createBadge(o.delivery_status || "Pending")}
                ${createBadge(o.payment_status || "Unpaid")}
              </div>
            </div>
            <div class="text-sm text-muted" style="margin-bottom:6px">${escapeHtml(formatDateDisplay(o.date))}</div>
            ${items.map((it) => `
              <div class="order-item-row">
                <span>${escapeHtml(it.category)} · ${escapeHtml(it.color)} · Sz ${escapeHtml(it.size)} × ${it.quantity} pcs</span>
                <span>${formatCurrency(it.lineTotal)}</span>
              </div>`).join("")}
            <div style="text-align:right;font-weight:700;margin-top:8px">${formatCurrency(total)}</div>
          </div>`;
      }).join("")
    : '<div class="no-data">No orders yet</div>';

  document.getElementById("panelBody").innerHTML = `
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:20px">
      <div class="form-group">
        <label>Phone</label>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <a href="tel:${escapeHtml(customer.Phone)}" style="color:var(--primary);text-decoration:none;font-weight:600;">${escapeHtml(customer.Phone)}</a>
          ${waHref ? `<a href="${waHref}" target="_blank" rel="noopener" style="color:var(--success);font-size:14px;" title="WhatsApp"><i class="ri-whatsapp-line"></i></a>` : ""}
        </div>
      </div>
      <div class="form-group"><label>Joined</label><span>${escapeHtml(formatDateDisplay(customer.JoinDate) || "-")}</span></div>
      <div class="form-group" style="grid-column:span 2;"><label>Address</label><span>${escapeHtml(customer.Address || "-")}</span></div>
      <div class="form-group"><label>Valid Orders</label><span>${customer.orderCount}</span></div>
      <div class="form-group"><label>Total Spent</label><span>${formatCurrency(customer.totalSpent)}</span></div>
      <div class="form-group" style="grid-column:span 2;"><label>Open Due</label><span style="color:${customer.totalDue > 0 ? "var(--danger)" : "var(--success)"};font-weight:700;">${formatCurrency(customer.totalDue)}</span></div>
    </div>
    <h3 style="font-size:14px;margin-bottom:12px">Order History (${customer.orders.length})</h3>
    ${orderHtml}
  `;

  document.getElementById("custPanel").classList.add("open");
}

function closePanel() {
  document.getElementById("custPanel").classList.remove("open");
}
