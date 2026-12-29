/**
 * Mihira POS — Shared Utilities
 * Loaded on every page. Provides API client, data normalizers,
 * corrupted-quantity recovery, sidebar, operator tag, toasts, and formatters.
 */

const API_URL = window.APP_CONFIG?.API_URL || "";

const CACHE_KEY_INVENTORY = "mihira_inventory_cache";
const CACHE_KEY_OPERATOR = "mihira_operator_name";
const CACHE_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes
const BD_TZ_OFFSET_MS = ((window.APP_CONFIG?.TIMEZONE_OFFSET_MINUTES ?? 360) * 60 * 1000);

// ─── Apply Theme Immediately ──────────────────────────────
if (localStorage.getItem("mihira_theme") === "dark") {
  document.documentElement.setAttribute("data-theme", "dark");
}

// ─── API Client ───────────────────────────────────────────
const Api = {
  async get(action) {
    const response = await fetch(`${API_URL}?action=${encodeURIComponent(action)}&_t=${Date.now()}`, {
      redirect: "follow",
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Server error (${response.status})`);
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error("Invalid response from Google Sheet API");
    }
  },

  async post(action, payload) {
    const operator = getOperatorName();
    const enrichedPayload = operator && payload && typeof payload === "object"
      ? { ...payload, _operator: payload._operator || operator }
      : payload;

    const response = await fetch(API_URL, {
      method: "POST",
      redirect: "follow",
      body: JSON.stringify({ action, payload: enrichedPayload }),
    });
    if (!response.ok) throw new Error(`Server error (${response.status})`);
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error("Invalid response from Google Sheet API");
    }
  },

  async getInventory() {
    const freshData = await this.get("getInventory");
    if (Array.isArray(freshData)) this._saveCache(freshData);
    return freshData;
  },

  // Returns cached inventory intact so stock doesn't flash as "Out of Stock"
  // while fresh data loads in the background.
  getCachedInventory() {
    return this._loadCache();
  },

  _loadCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY_INVENTORY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (Date.now() - parsed.ts > CACHE_MAX_AGE_MS) return null;
      return Array.isArray(parsed.data) ? parsed.data : null;
    } catch (e) {
      return null;
    }
  },

  _saveCache(data) {
    try {
      localStorage.setItem(CACHE_KEY_INVENTORY, JSON.stringify({ ts: Date.now(), data }));
    } catch (e) {}
  },

  getCustomers() { return this.get("getCustomers"); },
  getOrders() { return this.get("getOrders"); },
  getReturns() { return this.get("getReturns"); },

  saveOrder(payload) { return this.post("saveOrder", payload); },
  updateOrder(payload) { return this.post("updateOrder", payload); },
  cancelOrder(payload) { return this.post("cancelOrder", payload); },
  editOrder(payload) { return this.post("editOrder", payload); },
  saveCustomer(payload) { return this.post("saveCustomer", payload); },
  saveInventory(payload) { return this.post("saveInventory", payload); },
  updateInventory(payload) { return this.post("updateInventory", payload); },
  requestProduct(payload) { return this.post("requestProduct", payload); },
  processReturn(payload) { return this.post("processReturn", payload); },
  checkRebuild(payload) { return this.post("checkRebuild", payload); },
  executeRebuild(payload) { return this.post("executeRebuild", payload); },
};

// ─── Operator Name (lightweight, no login) ───────────────
function getOperatorName() {
  return (localStorage.getItem(CACHE_KEY_OPERATOR) || "").trim();
}

window.promptOperatorName = function () {
  const current = getOperatorName();
  const next = prompt(
    "Enter your name (saved in this browser to tag order updates, leave blank to clear):",
    current
  );
  if (next === null) return;
  const clean = next.trim();
  if (clean) {
    localStorage.setItem(CACHE_KEY_OPERATOR, clean);
    showToast(`Operator set to "${clean}"`, "success");
  } else {
    localStorage.removeItem(CACHE_KEY_OPERATOR);
    showToast("Operator tag cleared", "info");
  }
  updateOperatorDisplay();
};

function updateOperatorDisplay() {
  const op = getOperatorName() || "Set Operator";
  const label = document.getElementById("operatorNameLabel");
  if (label) label.textContent = op;
  const labelM = document.getElementById("operatorNameLabelMobile");
  if (labelM) labelM.textContent = op;
}

// ─── Core Data Normalizers ────────────────────────────────
function safeStr(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

/**
 * Normalize Bangladeshi phone numbers into a consistent 11-digit string (01XXXXXXXXX).
 * Prevents duplicate customer rows when Google Sheets strips leading zeros.
 */
function normalizePhone(phone) {
  if (phone === null || phone === undefined) return "";
  let digits = String(phone).replace(/[^\d]/g, "");
  if (!digits) return "";
  if (digits.startsWith("8801") && digits.length === 13) {
    digits = digits.slice(2); // 01XXXXXXXXX
  } else if (digits.startsWith("1") && digits.length === 10) {
    digits = "0" + digits; // Restore stripped leading zero
  }
  return digits;
}

function phonesMatch(a, b) {
  const na = normalizePhone(a);
  const nb = normalizePhone(b);
  return Boolean(na && nb && na === nb);
}

function parseNumber(val, fallback = 0) {
  if (val === null || val === undefined || val === "") return fallback;
  if (typeof val === "number") return isNaN(val) ? fallback : val;
  const cleaned = String(val).replace(/[৳,\s]/g, "");
  const n = parseFloat(cleaned);
  return isNaN(n) ? fallback : n;
}

function parseDiscountAmount(discountStr, subtotal) {
  const s = safeStr(discountStr).trim();
  if (!s) return 0;
  if (s.includes("%")) {
    const pct = parseFloat(s.replace(/[^\d.]/g, "")) || 0;
    return Math.max(0, (parseNumber(subtotal, 0) * pct) / 100);
  }
  const fixed = parseFloat(s.replace(/[^\d.]/g, "")) || 0;
  return Math.max(0, fixed);
}

/**
 * Recover comma-separated quantities that Google Sheets accidentally converted into Date strings
 * (e.g., "4, 12" -> "2026-04-11T18:00:00.000Z" in UTC+6).
 * Validates candidates against row subtotal (total_price) and unit_price array.
 */
function recoverCorruptedQuantities(qtyRaw, itemCount, unitPrices, subtotal) {
  const str = safeStr(qtyRaw).trim();
  if (!str) return [];

  // Normal comma-separated numeric quantities
  if (!/^\d{4}-\d{2}-\d{2}T/.test(str)) {
    return str.split(",").map((q) => {
      const n = parseInt(q.trim(), 10);
      return isNaN(n) || n < 0 ? 0 : n;
    });
  }

  // ISO date string created by Google Sheets auto-parsing "a, b" or "a, b, c"
  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) return [];

  // Shift to Bangladesh local date (UTC+6)
  const local = new Date(parsed.getTime() + BD_TZ_OFFSET_MS);
  const yearFull = local.getUTCFullYear();
  const year2 = yearFull % 100;
  const month = local.getUTCMonth() + 1;
  const day = local.getUTCDate();

  const candidates = [];
  if (itemCount === 2) {
    candidates.push([month, day], [day, month]);
  } else if (itemCount === 3) {
    candidates.push(
      [month, day, year2],
      [day, month, year2],
      [year2, month, day],
      [month, day, yearFull],
      [day, month, yearFull],
      [yearFull, month, day]
    );
  } else if (itemCount === 1) {
    candidates.push([day], [month]);
  }

  const sub = parseNumber(subtotal, 0);
  if (candidates.length > 0 && unitPrices.length === itemCount && sub > 0) {
    for (const cand of candidates) {
      const sum = cand.reduce((acc, q, i) => acc + q * (parseNumber(unitPrices[i], 0)), 0);
      if (Math.abs(sum - sub) <= 2) {
        return cand;
      }
    }
  }

  // Best-effort fallback when subtotal differs (e.g. after partial return)
  if (itemCount === 2) return [month, day];
  if (itemCount === 3) return [month, day, year2];
  return [];
}

/**
 * Unified order line-item parser.
 * Prefers structured `items_json` (if present in newer sheet rows) and gracefully falls back
 * to comma-separated columns with automatic ISO-date quantity recovery.
 */
function parseOrderItems(row, inventoryList = []) {
  if (!row) return [];

  // 1. Prefer structured items_json when available
  if (row.items_json) {
    try {
      const parsed = typeof row.items_json === "string" ? JSON.parse(row.items_json) : row.items_json;
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((it) => {
          const serial = safeStr(it.serial || it.SKU || "").trim();
          const invMatch = findInventoryMatch(inventoryList, serial, it.name || it.category, it.color, it.size);
          const setSize = parseInt(it.set_size || invMatch?.["CHURI IN A SET"]) || 12;
          const qty = Math.max(0, parseInt(it.qty ?? it.quantity, 10) || 0);
          const unitPrice = parseNumber(it.unit_price, 0);
          return {
            serial,
            category: safeStr(it.name || it.category || invMatch?.NAME || "Product").trim(),
            color: safeStr(it.color || invMatch?.COLOR || "-").trim(),
            size: safeStr(it.size || invMatch?.SIZE || "-").trim(),
            quantity: qty,
            unitPrice,
            lineTotal: unitPrice * qty,
            setSize,
            recovered: false,
            match: invMatch || null,
          };
        });
      }
    } catch (e) {
      // Fallback to CSV fields
    }
  }

  // 2. Fallback to legacy CSV fields
  const rawSerial = safeStr(row.serial).trim();
  const rawCat = safeStr(row.category).trim();
  const rawColor = safeStr(row.color).trim();
  const rawSize = safeStr(row.size).trim();
  const rawQty = safeStr(row.quantity).trim();
  const rawPrice = safeStr(row.unit_price).trim();

  const serials = rawSerial ? rawSerial.split(",").map((s) => s.trim()) : [];
  const categories = rawCat ? rawCat.split(",").map((s) => s.trim()) : [];
  const colors = rawColor ? rawColor.split(",").map((s) => s.trim()) : [];
  const sizes = rawSize ? rawSize.split(",").map((s) => s.trim()) : [];
  const unitPrices = rawPrice ? rawPrice.split(",").map((s) => parseNumber(s.trim(), 0)) : [];

  const count = Math.max(serials.length, categories.length, unitPrices.length, 0);
  if (count === 0) return [];

  const isIsoQty = /^\d{4}-\d{2}-\d{2}T/.test(rawQty);
  const quantities = recoverCorruptedQuantities(rawQty, count, unitPrices, row.total_price);

  const items = [];
  for (let i = 0; i < count; i++) {
    const serial = serials[i] || "";
    const category = categories[i] || categories[0] || "Product";
    const color = colors[i] || colors[0] || "-";
    const size = sizes[i] || sizes[0] || "-";
    const invMatch = findInventoryMatch(inventoryList, serial, category, color, size);
    const setSize = invMatch ? (parseInt(invMatch["CHURI IN A SET"]) || 12) : 12;
    const unitPrice = unitPrices[i] !== undefined ? unitPrices[i] : (unitPrices[0] || 0);
    let qty = quantities[i];
    if (qty === undefined || isNaN(qty) || qty < 0 || qty > 500) {
      qty = setSize;
    }
    items.push({
      serial,
      category,
      color,
      size,
      quantity: qty,
      unitPrice,
      lineTotal: unitPrice * qty,
      setSize,
      recovered: isIsoQty,
      match: invMatch || null,
    });
  }
  return items;
}

function findInventoryMatch(inventoryList, serial, name, color, size) {
  if (!Array.isArray(inventoryList) || inventoryList.length === 0) return null;
  const ser = safeStr(serial).trim();
  if (ser) {
    const bySerial = inventoryList.find((i) => safeStr(i.SERIAL || i.SKU).trim() === ser);
    if (bySerial) return bySerial;
  }
  const n = safeStr(name).trim().toLowerCase();
  const c = safeStr(color).trim().toLowerCase();
  const sz = safeStr(size).trim();
  if (n && c && sz && sz !== "-") {
    const exact = inventoryList.find(
      (i) =>
        safeStr(i.NAME).trim().toLowerCase() === n &&
        safeStr(i.COLOR).trim().toLowerCase() === c &&
        safeStr(i.SIZE).trim() === sz
    );
    if (exact) return exact;
  }
  if (n && c) {
    return inventoryList.find(
      (i) =>
        safeStr(i.NAME).trim().toLowerCase() === n &&
        safeStr(i.COLOR).trim().toLowerCase() === c
    ) || null;
  }
  return null;
}

// Available stock = TOTAL UNIT - SOLD - DAMAGED (never mutate TOTAL UNIT)
function getStock(item) {
  const totalQty = parseInt(item["TOTAL UNIT"], 10) || 0;
  const sold = parseInt(item["SOLD"], 10) || 0;
  const damaged = parseInt(item["DAMAGED"], 10) || 0;
  return Math.max(0, totalQty - sold - damaged);
}

// Format stock into Sets and Pieces (e.g. "10 Sets + 9 Pcs")
function formatStockDisplay(totalPieces, setSize) {
  const pcs = Math.max(0, parseInt(totalPieces, 10) || 0);
  const sz = parseInt(setSize, 10) || 1;
  if (sz <= 1) return `${pcs} Pcs`;
  const sets = Math.floor(pcs / sz);
  const pieces = pcs % sz;
  if (sets === 0 && pieces === 0) return "0";
  if (sets === 0) return `${pieces} Pcs`;
  if (pieces === 0) return `<span style="color:var(--accent);font-weight:700">${sets} Set${sets > 1 ? "s" : ""}</span>`;
  return `<span style="color:var(--accent);font-weight:700">${sets} Set${sets > 1 ? "s" : ""}</span> + ${pieces} Pcs`;
}

// ─── Toast Notifications ────────────────────────────────
function showToast(message, type = "success") {
  const container = document.getElementById("toast-container");
  if (!container) return;

  const toast = document.createElement("div");
  toast.className = `toast ${type}`;

  const iconMap = {
    success: "ri-checkbox-circle-fill",
    error: "ri-error-warning-fill",
    warning: "ri-alert-fill",
    info: "ri-information-fill",
  };

  const icon = document.createElement("i");
  icon.className = iconMap[type] || iconMap.info;
  const span = document.createElement("span");
  span.textContent = message;
  toast.appendChild(icon);
  toast.appendChild(span);

  container.appendChild(toast);

  setTimeout(() => {
    toast.style.animation = "slideIn 0.3s forwards reverse";
    setTimeout(() => toast.remove(), 300);
  }, 3200);
}

// ─── HTML Escape ────────────────────────────────────────
function escapeHtml(str) {
  return safeStr(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ─── Copy to Clipboard ─────────────────────────────────
function copyToClipboard(text, label, event) {
  if (event) {
    event.stopPropagation();
    event.preventDefault();
  }
  const value = safeStr(text);
  if (!value) return;
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(value).then(() => {
      showToast(`${label || "Text"} copied!`, "success");
    }).catch(() => fallbackCopy(value, label));
  } else {
    fallbackCopy(value, label);
  }
}

function fallbackCopy(text, label) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
    showToast(`${label || "Text"} copied!`, "success");
  } catch (e) {
    showToast("Copy failed", "error");
  }
  document.body.removeChild(ta);
}

// ─── Currency Formatter ─────────────────────────────────
function formatCurrency(amount) {
  const num = parseNumber(amount, 0);
  return "৳" + Math.round(num).toLocaleString("en-BD");
}

// ─── Date & Time Parsers / Formatters ───────────────────
function parseOrderDate(dateStr) {
  if (!dateStr) return null;
  if (dateStr instanceof Date) return isNaN(dateStr.getTime()) ? null : dateStr;
  const str = String(dateStr).trim();
  // Handle ISO timestamps cleanly in BD local date
  if (/^\d{4}-\d{2}-\d{2}T/.test(str)) {
    const d = new Date(str);
    if (isNaN(d.getTime())) return null;
    const local = new Date(d.getTime() + BD_TZ_OFFSET_MS);
    return new Date(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  }
  // Handle YYYY-MM-DD as local midnight (never UTC shift)
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const [y, m, day] = str.split("-").map(Number);
    return new Date(y, m - 1, day);
  }
  // Handle DD/MM/YYYY or DD-MM-YYYY
  if (/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}/.test(str)) {
    const parts = str.split(/[\/\-]/);
    return new Date(Number(parts[2]), Number(parts[1]) - 1, Number(parts[0]));
  }
  const d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

function formatDateDisplay(dateStr) {
  const d = parseOrderDate(dateStr);
  if (!d) return safeStr(dateStr);
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

function formatTimeDisplay(timeStr) {
  const s = safeStr(timeStr).trim();
  if (!s) return "";
  if (s.includes("T")) {
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      return d.toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
        timeZone: "Asia/Dhaka",
      });
    }
  }
  return s;
}

function formatDateInput(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// ─── Sidebar ────────────────────────────────────────────
function initSidebar() {
  const sidebar = document.getElementById("sidebar");
  const toggle = document.getElementById("sidebar-toggle");
  if (!sidebar || !toggle) return;

  toggle.addEventListener("click", () => {
    sidebar.classList.toggle("collapsed");
  });

  const currentPage = window.location.pathname.split("/").pop() || "pos.html";
  const links = sidebar.querySelectorAll(".nav-link[href]");
  links.forEach((link) => {
    const href = link.getAttribute("href");
    if (href === currentPage) {
      link.classList.add("active");
    }
  });
}

function renderSidebar() {
  const sidebarEl = document.getElementById("sidebar");
  if (!sidebarEl) return;

  const opName = escapeHtml(getOperatorName() || "Set Operator");

  sidebarEl.innerHTML = `
    <div class="sidebar-brand" style="cursor:pointer;" onclick="window.location.href='pos.html'" title="Go to POS">
      <img src="Logo/MihiraLogo.png" alt="Mihira" style="width:36px;height:36px;border-radius:6px;">
      <span class="brand-text">Mihira</span>
    </div>
    <nav class="sidebar-nav">
      <a href="pos.html" class="nav-link" data-tooltip="POS">
        <i class="ri-shopping-cart-2-line"></i>
        <span>POS</span>
      </a>
      <a href="inventory.html" class="nav-link" data-tooltip="Inventory">
        <i class="ri-archive-line"></i>
        <span>Inventory</span>
      </a>
      <a href="orders.html" class="nav-link" data-tooltip="Orders">
        <i class="ri-file-list-3-line"></i>
        <span>Orders</span>
      </a>
      <a href="customers.html" class="nav-link" data-tooltip="Customers">
        <i class="ri-user-heart-line"></i>
        <span>Customers</span>
      </a>
      <a href="analytics.html" class="nav-link" data-tooltip="Analytics">
        <i class="ri-bar-chart-grouped-line"></i>
        <span>Analytics</span>
      </a>
    </nav>
    <div class="sidebar-footer-actions">
      <button class="nav-link" onclick="promptOperatorName()" style="width:100%; background:transparent; border:none; cursor:pointer; text-align:left;" title="Who is using this browser?">
        <i class="ri-user-settings-line"></i>
        <span id="operatorNameLabel">${opName}</span>
      </button>
      <button id="theme-toggle" class="nav-link" style="width:100%; background:transparent; border:none; cursor:pointer;" title="Toggle Theme">
        <i class="ri-moon-line" id="theme-icon"></i>
        <span>Dark Theme</span>
      </button>
      <button class="nav-link" onclick="clearSystemCache()" style="background:transparent; border:none; width:100%; cursor:pointer; text-align:left;" data-tooltip="Clear Cache">
        <i class="ri-refresh-line"></i>
        <span>Clear Cache</span>
      </button>
    </div>
    <div class="mobile-settings-drawer">
      <button id="mobileSettingsToggle" class="mobile-settings-toggle" title="Settings">
        <i class="ri-settings-3-line"></i>
      </button>
      <div id="mobileSettingsPanel" class="mobile-settings-panel">
        <button class="nav-link" onclick="promptOperatorName()" style="width:100%; background:transparent; border:none; cursor:pointer;" title="Operator">
          <i class="ri-user-settings-line"></i>
          <span id="operatorNameLabelMobile">${opName}</span>
        </button>
        <button id="theme-toggle-mobile" class="nav-link" style="width:100%; background:transparent; border:none; cursor:pointer;" title="Toggle Theme">
          <i class="ri-moon-line" id="theme-icon-mobile"></i>
          <span>Theme</span>
        </button>
        <button class="nav-link" onclick="clearSystemCache()" style="background:transparent; border:none; width:100%; cursor:pointer;" data-tooltip="Clear Cache">
          <i class="ri-refresh-line"></i>
          <span>Cache</span>
        </button>
      </div>
    </div>
    <button id="sidebar-toggle" class="sidebar-toggle-btn" title="Toggle Sidebar">
      <i class="ri-menu-fold-line"></i>
    </button>
  `;

  initSidebar();
  initThemeToggle();
  initMobileSettingsDrawer();
}

// ─── Theme Toggle Logic ─────────────────────────────────
function initThemeToggle() {
  const currentTheme = localStorage.getItem("mihira_theme") || "light";

  function applyTheme(isDark) {
    if (isDark) {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    localStorage.setItem("mihira_theme", isDark ? "dark" : "light");
    syncThemeButtons(isDark);
    // Notify pages (e.g., Analytics charts) to redraw theme-aware labels
    window.dispatchEvent(new CustomEvent("mihira:themechange", { detail: { isDark } }));
  }

  function syncThemeButtons(isDark) {
    const icon = document.getElementById("theme-icon");
    const btn = document.getElementById("theme-toggle");
    if (icon) icon.className = isDark ? "ri-sun-line" : "ri-moon-line";
    if (btn) {
      const span = btn.querySelector("span");
      if (span) span.textContent = isDark ? "Light Theme" : "Dark Theme";
    }
    const iconM = document.getElementById("theme-icon-mobile");
    const btnM = document.getElementById("theme-toggle-mobile");
    if (iconM) iconM.className = isDark ? "ri-sun-line" : "ri-moon-line";
    if (btnM) {
      const spanM = btnM.querySelector("span");
      if (spanM) spanM.textContent = isDark ? "Light" : "Dark";
    }
  }

  syncThemeButtons(currentTheme === "dark");

  const btn = document.getElementById("theme-toggle");
  if (btn) {
    btn.addEventListener("click", () => {
      const isDark = document.documentElement.getAttribute("data-theme") === "dark";
      applyTheme(!isDark);
    });
  }

  const btnM = document.getElementById("theme-toggle-mobile");
  if (btnM) {
    btnM.addEventListener("click", () => {
      const isDark = document.documentElement.getAttribute("data-theme") === "dark";
      applyTheme(!isDark);
    });
  }
}

function initMobileSettingsDrawer() {
  const toggle = document.getElementById("mobileSettingsToggle");
  const panel = document.getElementById("mobileSettingsPanel");
  if (!toggle || !panel) return;

  toggle.addEventListener("click", (e) => {
    e.stopPropagation();
    const isOpen = panel.classList.toggle("open");
    toggle.querySelector("i").className = isOpen ? "ri-close-line" : "ri-settings-3-line";
  });

  document.addEventListener("click", (e) => {
    if (!panel.contains(e.target) && !toggle.contains(e.target)) {
      panel.classList.remove("open");
      toggle.querySelector("i").className = "ri-settings-3-line";
    }
  });
}

// ─── Escape Key closes any open modal/panel ─────────────
function initGlobalKeyboard() {
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    document.querySelectorAll(".modal-overlay.open").forEach((m) => m.classList.remove("open"));
    document.querySelectorAll(".detail-panel.open").forEach((p) => p.classList.remove("open"));
    const targetModal = document.getElementById("targetModal");
    if (targetModal && targetModal.style.display === "flex") targetModal.style.display = "none";
  });
}

// ─── Filter Helpers ─────────────────────────────────────
function extractUniqueValues(data, key) {
  const values = new Set();
  (data || []).forEach((item) => {
    const val = safeStr(item[key]).trim();
    if (val) values.add(val);
  });
  return Array.from(values).sort();
}

function populateDropdown(selectElement, values, allLabel = "All") {
  if (!selectElement) return;
  selectElement.innerHTML = `<option value="all">${escapeHtml(allLabel)}</option>`;
  values.forEach((val) => {
    const option = document.createElement("option");
    option.value = val;
    option.textContent = val;
    selectElement.appendChild(option);
  });
}

// ─── Image URL Helper ───────────────────────────────────
function getFirstImageUrl(...fields) {
  let finalStr = "";
  for (const field of fields) {
    if (typeof field === "string" && field.trim()) {
      finalStr = field.trim();
      break;
    }
  }

  if (!finalStr) return "";
  if (finalStr.includes(",")) finalStr = finalStr.split(",")[0].trim();

  try {
    const match = finalStr.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    if (match) {
      return `https://drive.google.com/thumbnail?id=${match[1]}&sz=w1000`;
    }
    const match2 = finalStr.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    if (match2 && finalStr.includes("drive.google.com")) {
      return `https://drive.google.com/thumbnail?id=${match2[1]}&sz=w1000`;
    }
  } catch (e) {}

  return finalStr;
}

// ─── Status Badge Helper ────────────────────────────────
function createBadge(text) {
  const label = safeStr(text || "Pending");
  const badgeMap = {
    Pending: "badge-warning",
    Packed: "badge-info",
    Dispatched: "badge-info",
    Delivered: "badge-success",
    Returned: "badge-danger",
    Cancelled: "badge-default",
    Paid: "badge-success",
    Unpaid: "badge-danger",
    Partial: "badge-warning",
  };
  const cls = badgeMap[label] || "badge-default";
  return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
}

// ─── PWA & Notifications ────────────────────────────────
function initPWA() {
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("./service-worker.js")
      .catch((err) => console.warn("Service Worker registration skipped:", err));
  }
}

function requestNotificationPermission() {
  if ("Notification" in window && Notification.permission === "default") {
    Notification.requestPermission().catch(() => {});
  }
}

function sendNotification(title, options) {
  if ("Notification" in window && Notification.permission === "granted") {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.ready.then((reg) => {
        reg.showNotification(title, options);
      }).catch(() => {});
    } else {
      new Notification(title, options);
    }
  }
}

// Smart Polling: only checks when tab is visible, avoids duplicate calls on orders.html load
let lastKnownOrderCount = null;
window.__setKnownOrderCount = function (count) {
  if (typeof count === "number" && !isNaN(count)) {
    lastKnownOrderCount = count;
  }
};

function startOrderPolling() {
  setInterval(async () => {
    if (document.hidden) return;
    try {
      const orders = await Api.getOrders();
      if (!Array.isArray(orders)) return;
      if (lastKnownOrderCount === null) {
        lastKnownOrderCount = orders.length;
        return;
      }
      if (orders.length > lastKnownOrderCount) {
        const diff = orders.length - lastKnownOrderCount;
        const latest = orders[orders.length - 1];
        sendNotification("New Order Received!", {
          body: `${diff} new order(s)! Latest: ${safeStr(latest?.customer_name || "Customer")}`,
          icon: "Logo/MihiraLogo.png",
          badge: "Logo/MihiraLogo.png",
        });
        showToast(`${diff} new order(s) received!`, "info");
        lastKnownOrderCount = orders.length;

        if (window.location.pathname.includes("orders.html") && typeof loadOrders === "function") {
          loadOrders();
        }
      } else {
        lastKnownOrderCount = orders.length;
      }
    } catch (e) {}
  }, 3 * 60 * 1000);
}

window.clearSystemCache = async function () {
  if (!confirm("Clear all cache and reload the system freshly from the server?")) return;

  localStorage.removeItem(CACHE_KEY_INVENTORY);

  if ("caches" in window) {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    } catch (e) {}
  }

  if ("serviceWorker" in navigator) {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((reg) => reg.unregister()));
    } catch (e) {}
  }

  window.location.reload();
};

// ─── Init on DOM Ready ──────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  renderSidebar();
  initGlobalKeyboard();
  initPWA();

  document.body.addEventListener("click", () => {
    requestNotificationPermission();
  }, { once: true });

  // Avoid duplicate initial getOrders() call on pages that already load orders immediately
  const page = window.location.pathname.split("/").pop() || "";
  if (!["orders.html", "analytics.html", "customers.html", "pos.html"].includes(page)) {
    Api.getOrders().then((o) => {
      if (Array.isArray(o)) lastKnownOrderCount = o.length;
    }).catch(() => {});
  }
  startOrderPolling();
});
