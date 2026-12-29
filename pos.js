/**
 * POS Page Logic — Cart persistence, customer auto-fill, loose piece & set controls,
 * 15-day trending highlight, cascading priority filters, and safe checkout.
 */
const CART_STORAGE_KEY = "mihira_pos_cart_v1";

let inventory = [];
let customersCache = [];
let ordersCache = [];
let cart = [];
let el = {};
let currentPage = 1;
const itemsPerPage = 20;

let sales15dBySerial = {};
let sales15dByName = {};

document.addEventListener("DOMContentLoaded", async () => {
  el = {
    loading: document.getElementById("loading"),
    grid: document.getElementById("product-grid"),
    searchInput: document.getElementById("searchInput"),
    filterType: document.getElementById("filterType"),
    filterName: document.getElementById("filterName"),
    filterDesign: document.getElementById("filterDesign"),
    filterColor: document.getElementById("filterColor"),
    filterColorShade: document.getElementById("filterColorShade"),
    filterSize: document.getElementById("filterSize"),
    filterStock: document.getElementById("filterStock"),
    cartItems: document.getElementById("cart-items"),
    cartCount: document.getElementById("cartCount"),
    cartTotal: document.getElementById("cartTotal"),
    clearCartBtn: document.getElementById("clearCartBtn"),
    checkoutBtn: document.getElementById("checkoutBtn"),
    custPhone: document.getElementById("custPhone"),
    custName: document.getElementById("custName"),
    custAddress: document.getElementById("custAddress"),
    custLookupHint: document.getElementById("custLookupHint"),
    paymentMethod: document.getElementById("paymentMethod"),
    paymentStatus: document.getElementById("paymentStatus"),
    partialRow: document.getElementById("partialRow"),
    paidAmount: document.getElementById("paidAmount"),
    dueAmount: document.getElementById("dueAmount"),
    deliveryFee: document.getElementById("deliveryFee"),
    customDeliveryFee: document.getElementById("customDeliveryFee"),
    discountType: document.getElementById("discountType"),
    discountValue: document.getElementById("discountValue"),
    cartSubtotal: document.getElementById("cartSubtotal"),
    deliveryFeeRow: document.getElementById("deliveryFeeRow"),
    deliveryFeeDisplay: document.getElementById("deliveryFeeDisplay"),
    discountRow: document.getElementById("discountRow"),
    discountDisplay: document.getElementById("discountDisplay"),
    resetFiltersBtn: document.getElementById("resetFiltersBtn"),
    paginationControls: document.getElementById("paginationControls"),
    prevPageBtn: document.getElementById("prevPageBtn"),
    nextPageBtn: document.getElementById("nextPageBtn"),
    pageIndicator: document.getElementById("pageIndicator"),
    orderNote: document.getElementById("orderNote"),
  };

  restoreCartFromStorage();
  setupListeners();
  await loadData();
});

// ─── Cart Persistence ─────────────────────────────────────
function saveCartToStorage() {
  try {
    const compact = cart.map((i) => ({
      serial: i.SERIAL || i.SKU,
      cartQty: i.cartQty,
    }));
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(compact));
  } catch (e) {}
}

function restoreCartFromStorage() {
  try {
    const raw = localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return;
    window.__pendingCartRestore = JSON.parse(raw);
  } catch (e) {}
}

function applyPendingCartRestore() {
  const pending = window.__pendingCartRestore;
  if (!Array.isArray(pending) || pending.length === 0) return;
  window.__pendingCartRestore = null;

  const restored = [];
  pending.forEach((p) => {
    const inv = inventory.find((i) => safeStr(i.SERIAL || i.SKU) === safeStr(p.serial));
    if (inv) {
      const stock = getStock(inv);
      const qty = Math.min(stock, Math.max(1, parseInt(p.cartQty, 10) || 1));
      if (qty > 0) restored.push({ ...inv, cartQty: qty });
    }
  });
  if (restored.length > 0) {
    cart = restored;
    renderCart();
  }
}

// ─── Listeners & Cascading Priority Setup ─────────────────
function setupListeners() {
  const resetPageAndRender = () => { currentPage = 1; renderProducts(); };

  let searchTimer = null;
  el.searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(resetPageAndRender, 120);
  });

  el.clearCartBtn.addEventListener("click", () => {
    if (cart.length > 0 && !confirm("Clear all items from the cart?")) return;
    clearCart();
  });
  el.checkoutBtn.addEventListener("click", handleCheckout);
  el.paymentStatus.addEventListener("change", togglePartialRow);
  el.paidAmount.addEventListener("input", calcDue);
  el.custPhone.addEventListener("input", lookupCustomerByPhone);

  el.deliveryFee.addEventListener("change", () => {
    const isCustom = el.deliveryFee.value === "custom";
    if (el.customDeliveryFee) {
      el.customDeliveryFee.style.display = isCustom ? "block" : "none";
      if (!isCustom) el.customDeliveryFee.value = "";
      else el.customDeliveryFee.focus();
    }
    recalcTotals();
  });
  el.customDeliveryFee?.addEventListener("input", recalcTotals);

  el.discountType.addEventListener("change", () => {
    const isNone = el.discountType.value === "none";
    el.discountValue.style.display = isNone ? "none" : "block";
    if (isNone) el.discountValue.value = "";
    recalcTotals();
  });
  el.discountValue.addEventListener("input", recalcTotals);

  if (el.filterType) {
    el.filterType.addEventListener("change", () => {
      currentPage = 1;
      const selectedType = el.filterType.value;
      if (selectedType === "all") {
        el.filterName.classList.add("hidden");
        el.filterName.value = "all";
        el.filterDesign.classList.add("hidden");
        el.filterDesign.value = "all";
      } else {
        const matching = inventory.filter((i) => safeStr(i.Type).trim() === selectedType);
        populateDropdown(el.filterName, extractUniqueValues(matching, "NAME"), "All Names");
        el.filterName.value = "all";
        el.filterName.classList.remove("hidden");
        el.filterName.classList.add("filter-appear");

        el.filterDesign.classList.add("hidden");
        el.filterDesign.value = "all";
      }
      syncAvailableColors();
      renderProducts();
    });
  }

  if (el.filterName) {
    el.filterName.addEventListener("change", () => {
      currentPage = 1;
      const selectedType = el.filterType.value;
      const selectedName = el.filterName.value;

      if (selectedName === "all") {
        el.filterDesign.classList.add("hidden");
        el.filterDesign.value = "all";
      } else {
        const matching = inventory.filter(
          (i) =>
            (selectedType === "all" || safeStr(i.Type).trim() === selectedType) &&
            safeStr(i.NAME).trim() === selectedName
        );
        const designs = extractUniqueValues(matching, "Design");
        if (designs.length > 0) {
          populateDropdown(el.filterDesign, designs, "All Designs");
          el.filterDesign.value = "all";
          el.filterDesign.classList.remove("hidden");
          el.filterDesign.classList.add("filter-appear");
        } else {
          el.filterDesign.classList.add("hidden");
          el.filterDesign.value = "all";
        }
      }
      syncAvailableColors();
      renderProducts();
    });
  }

  if (el.filterDesign) {
    el.filterDesign.addEventListener("change", () => {
      currentPage = 1;
      syncAvailableColors();
      renderProducts();
    });
  }

  if (el.filterColor) {
    el.filterColor.addEventListener("change", () => {
      currentPage = 1;
      const scoped = getScopedItemsForColor();
      syncAvailableShades(scoped, el.filterColor.value);
      renderProducts();
    });
  }

  if (el.filterColorShade) el.filterColorShade.addEventListener("change", resetPageAndRender);
  if (el.filterSize) el.filterSize.addEventListener("change", resetPageAndRender);
  if (el.filterStock) el.filterStock.addEventListener("change", resetPageAndRender);
}

function getSelectedDeliveryFee() {
  if (!el.deliveryFee) return 0;
  if (el.deliveryFee.value === "custom") {
    return Math.max(0, parseNumber(el.customDeliveryFee?.value, 0));
  }
  return Math.max(0, parseNumber(el.deliveryFee.value, 0));
}

function lookupCustomerByPhone() {
  if (!el.custLookupHint) return;
  const phone = normalizePhone(el.custPhone.value);
  if (!phone || phone.length < 10) {
    el.custLookupHint.style.display = "none";
    return;
  }

  const cust = customersCache.find((c) => phonesMatch(c.Phone, phone));
  const pastOrders = ordersCache.filter(
    (o) => phonesMatch(o.customer_phone || o.customer_id, phone) && o.delivery_status !== "Cancelled"
  );
  const unpaidDue = pastOrders.reduce((s, o) => s + (o.payment_status !== "Paid" ? parseNumber(o.due_amount, 0) : 0), 0);

  if (cust || pastOrders.length > 0) {
    const name = cust?.Name || pastOrders[pastOrders.length - 1]?.customer_name || "";
    const addr = cust?.Address || pastOrders[pastOrders.length - 1]?.customer_address || "";
    if (!el.custName.value.trim() && name && name !== "Guest") el.custName.value = name;
    if (!el.custAddress.value.trim() && addr) el.custAddress.value = addr;

    const orderCount = pastOrders.length || parseInt(cust?.TotalOrders, 10) || 0;
    const isWarn = unpaidDue > 0;
    el.custLookupHint.style.display = "block";
    el.custLookupHint.style.background = isWarn ? "rgba(245,158,11,0.12)" : "rgba(16,185,129,0.1)";
    el.custLookupHint.style.color = isWarn ? "var(--warning)" : "var(--success)";
    el.custLookupHint.textContent = `Returning customer (${orderCount} order${orderCount !== 1 ? "s" : ""})${unpaidDue > 0 ? " · Open due: " + formatCurrency(unpaidDue) : ""}`;
  } else {
    el.custLookupHint.style.display = "block";
    el.custLookupHint.style.background = "rgba(6,182,212,0.1)";
    el.custLookupHint.style.color = "var(--info)";
    el.custLookupHint.textContent = "New customer";
  }
}

function getScopedItemsForColor() {
  const selectedType = el.filterType ? el.filterType.value : "all";
  const selectedName = el.filterName ? el.filterName.value : "all";
  const selectedDesign = el.filterDesign ? el.filterDesign.value : "all";

  let scoped = inventory;
  if (selectedType !== "all") scoped = scoped.filter((i) => safeStr(i.Type).trim() === selectedType);
  if (selectedName !== "all") scoped = scoped.filter((i) => safeStr(i.NAME).trim() === selectedName);
  if (selectedDesign !== "all") scoped = scoped.filter((i) => safeStr(i.Design).trim() === selectedDesign);
  return scoped;
}

function syncAvailableColors() {
  if (!el.filterColor) return;
  const scoped = getScopedItemsForColor();
  const availableColors = extractUniqueValues(scoped, "COLOR");
  const prevColor = el.filterColor.value;

  populateDropdown(el.filterColor, availableColors, "All Colors");

  if (prevColor !== "all" && availableColors.includes(prevColor)) {
    el.filterColor.value = prevColor;
    syncAvailableShades(scoped, prevColor);
  } else {
    el.filterColor.value = "all";
    if (el.filterColorShade) {
      el.filterColorShade.value = "all";
      el.filterColorShade.classList.add("hidden");
    }
  }
}

function syncAvailableShades(scopedItems, selectedColor) {
  if (!el.filterColorShade) return;
  if (selectedColor === "all") {
    el.filterColorShade.value = "all";
    el.filterColorShade.classList.add("hidden");
    return;
  }

  const colorItems = scopedItems.filter((i) => safeStr(i.COLOR).trim() === selectedColor);
  const availableShades = extractUniqueValues(colorItems, "Color Shade");

  if (availableShades.length > 0) {
    const prevShade = el.filterColorShade.value;
    populateDropdown(el.filterColorShade, availableShades, "All Shades");
    el.filterColorShade.value = prevShade !== "all" && availableShades.includes(prevShade) ? prevShade : "all";
    el.filterColorShade.classList.remove("hidden");
    el.filterColorShade.classList.add("filter-appear");
  } else {
    el.filterColorShade.value = "all";
    el.filterColorShade.classList.add("hidden");
  }
}

// ─── Data Loading & 15-Day Trending Calculation ───────────
async function loadData() {
  const cached = Api.getCachedInventory();
  if (cached) {
    inventory = cached.filter((item) => (item.SKU || item.SERIAL) && item.NAME);
    inventory.sort((a, b) => (parseInt(b.SOLD, 10) || 0) - (parseInt(a.SOLD, 10) || 0));
    populateInitialFilters();
    applyPendingCartRestore();
    renderProducts();
    el.loading.classList.add("hidden");
    el.grid.classList.remove("hidden");
  }

  try {
    const [invData, ordersData, custData] = await Promise.all([
      Api.getInventory(),
      Api.getOrders().catch(() => []),
      Api.getCustomers().catch(() => []),
    ]);

    inventory = (Array.isArray(invData) ? invData : []).filter((item) => (item.SKU || item.SERIAL) && item.NAME);
    ordersCache = Array.isArray(ordersData) ? ordersData : [];
    customersCache = Array.isArray(custData) ? custData : [];

    if (typeof window.__setKnownOrderCount === "function") {
      window.__setKnownOrderCount(ordersCache.length);
    }

    calculate15DayTrending(ordersCache);
    applyTrendingAndSort();
    populateInitialFilters();

    const urlParams = new URLSearchParams(window.location.search);
    const searchParam = urlParams.get("search");
    if (searchParam && !el.searchInput.value) {
      el.searchInput.value = searchParam;
    }

    applyPendingCartRestore();
    renderProducts();
    el.loading.classList.add("hidden");
    el.grid.classList.remove("hidden");
  } catch (err) {
    if (!cached) showToast("Failed to load POS data", "error");
    console.error(err);
  }
}

function calculate15DayTrending(orders) {
  sales15dBySerial = {};
  sales15dByName = {};
  if (!Array.isArray(orders)) return;

  const now = new Date();
  const fifteenDaysAgo = new Date(now.getTime() - 15 * 24 * 60 * 60 * 1000);

  orders.forEach((order) => {
    if (order.delivery_status === "Returned" || order.delivery_status === "Cancelled") return;
    const orderDate = parseOrderDate(order.date);
    if (!orderDate || orderDate < fifteenDaysAgo) return;

    const items = parseOrderItems(order, inventory);
    items.forEach((it) => {
      if (it.serial) sales15dBySerial[it.serial] = (sales15dBySerial[it.serial] || 0) + it.quantity;
      if (it.category) sales15dByName[it.category] = (sales15dByName[it.category] || 0) + it.quantity;
    });
  });
}

function applyTrendingAndSort() {
  inventory.forEach((item) => {
    const ser = safeStr(item.SERIAL || item.SKU);
    const setSize = parseInt(item["CHURI IN A SET"], 10) || 1;
    const pieces15d = sales15dBySerial[ser] || 0;
    item.soldPieces15d = pieces15d;
    item.soldSets15d = Math.round(pieces15d / setSize);
  });

  inventory.sort((a, b) => {
    const tA = a.soldPieces15d || 0;
    const tB = b.soldPieces15d || 0;
    if (tB !== tA) return tB - tA;

    const soldA = parseInt(a.SOLD, 10) || 0;
    const soldB = parseInt(b.SOLD, 10) || 0;
    if (soldB !== soldA) return soldB - soldA;

    return getStock(b) - getStock(a);
  });
}

function populateInitialFilters() {
  const prevType = el.filterType?.value || "all";
  const prevColor = el.filterColor?.value || "all";
  const prevSize = el.filterSize?.value || "all";

  populateDropdown(el.filterType, extractUniqueValues(inventory, "Type"), "All Types");
  populateDropdown(el.filterColor, extractUniqueValues(inventory, "COLOR"), "All Colors");
  populateDropdown(el.filterSize, extractUniqueValues(inventory, "SIZE"), "All Sizes");

  if (el.filterType && [...el.filterType.options].some((o) => o.value === prevType)) el.filterType.value = prevType;
  if (el.filterColor && [...el.filterColor.options].some((o) => o.value === prevColor)) el.filterColor.value = prevColor;
  if (el.filterSize && [...el.filterSize.options].some((o) => o.value === prevSize)) el.filterSize.value = prevSize;
}

function resetFilters() {
  el.searchInput.value = "";
  if (el.filterType) el.filterType.value = "all";
  if (el.filterName) { el.filterName.value = "all"; el.filterName.classList.add("hidden"); }
  if (el.filterDesign) { el.filterDesign.value = "all"; el.filterDesign.classList.add("hidden"); }
  if (el.filterColor) el.filterColor.value = "all";
  if (el.filterColorShade) { el.filterColorShade.value = "all"; el.filterColorShade.classList.add("hidden"); }
  if (el.filterSize) el.filterSize.value = "all";
  if (el.filterStock) el.filterStock.value = "in_stock";
  syncAvailableColors();
  currentPage = 1;
  renderProducts();
}

function prevPage() {
  if (currentPage > 1) {
    currentPage--;
    renderProducts();
  }
}

function nextPage() {
  currentPage++;
  renderProducts();
}

// ─── Render Product Grid ──────────────────────────────────
function renderProducts() {
  const search = el.searchInput.value.toLowerCase().trim();
  const typeFilter = el.filterType ? el.filterType.value : "all";
  const nameFilter = el.filterName ? el.filterName.value : "all";
  const designFilter = el.filterDesign ? el.filterDesign.value : "all";
  const colorFilter = el.filterColor ? el.filterColor.value : "all";
  const shadeFilter = el.filterColorShade ? el.filterColorShade.value : "all";
  const sizeFilter = el.filterSize ? el.filterSize.value : "all";
  const stockFilter = el.filterStock ? el.filterStock.value : "in_stock";

  const filtered = inventory.filter((item) => {
    const idField = safeStr(item.SERIAL || item.SKU);
    const skuName = safeStr(item["SKU NAME"]);
    const itemType = safeStr(item.Type);
    const itemName = safeStr(item.NAME);
    const itemDesign = safeStr(item.Design);
    const itemColor = safeStr(item.COLOR);
    const itemShade = safeStr(item["Color Shade"]);
    const itemSize = safeStr(item.SIZE);

    const ms =
      !search ||
      idField.toLowerCase().includes(search) ||
      skuName.toLowerCase().includes(search) ||
      itemType.toLowerCase().includes(search) ||
      itemName.toLowerCase().includes(search) ||
      itemDesign.toLowerCase().includes(search) ||
      itemColor.toLowerCase().includes(search) ||
      itemShade.toLowerCase().includes(search);

    const itemStock = getStock(item);
    const setSize = parseInt(item["CHURI IN A SET"], 10) || 12;
    let stockMatch = true;
    if (stockFilter === "in_stock") stockMatch = itemStock > 0;
    else if (stockFilter === "low_stock") stockMatch = itemStock > 0 && itemStock <= setSize;
    else if (stockFilter === "out_of_stock") stockMatch = itemStock <= 0;

    return (
      ms &&
      stockMatch &&
      (typeFilter === "all" || itemType.trim() === typeFilter) &&
      (nameFilter === "all" || itemName.trim() === nameFilter) &&
      (designFilter === "all" || itemDesign.trim() === designFilter) &&
      (colorFilter === "all" || itemColor.trim() === colorFilter) &&
      (shadeFilter === "all" || itemShade.trim() === shadeFilter) &&
      (sizeFilter === "all" || itemSize.trim() === sizeFilter)
    );
  });

  el.grid.innerHTML = "";

  if (filtered.length === 0) {
    el.grid.innerHTML = '<div class="no-data" style="grid-column:1/-1;">No products found</div>';
    el.paginationControls.classList.add("hidden");
    return;
  }

  const totalPages = Math.ceil(filtered.length / itemsPerPage);
  if (currentPage > totalPages) currentPage = totalPages;

  const startIdx = (currentPage - 1) * itemsPerPage;
  const paginated = filtered.slice(startIdx, startIdx + itemsPerPage);

  paginated.forEach((item) => {
    const stock = getStock(item);
    const price = parseNumber(item["SELLING PRICE"], 0);
    const setSize = parseInt(item["CHURI IN A SET"], 10) || 12;
    const isOut = stock <= 0;
    const isLow = stock > 0 && stock <= setSize;
    const imgUrl = getFirstImageUrl(item["IMAGE LINK"], item.IMAGES);
    const isTrending = (item.soldPieces15d || 0) > 0;
    const trendingSets = item.soldSets15d || 0;
    const idField = safeStr(item.SERIAL || item.SKU);

    const card = document.createElement("div");
    card.className = `product-card ${isOut ? "out-of-stock" : ""}`;
    card.innerHTML = `
      <div class="product-img-wrapper">
        <div class="product-img">${imgUrl ? `<img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(item.NAME)}" referrerpolicy="no-referrer" onerror="this.parentElement.innerHTML='<i class=\\'ri-image-line\\' style=\\'font-size:28px\\'></i>'">` : '<i class="ri-image-line" style="font-size:28px"></i>'}</div>
        ${isTrending ? `<div class="badge-trending"><i class="ri-fire-fill"></i> ${trendingSets > 0 ? trendingSets + " Sets (15d)" : "Trending"}</div>` : ""}
        ${!isOut ? `<button class="quick-add-btn" type="button" title="Add 1 Set"><i class="ri-add-line"></i></button>` : ""}
      </div>
      <div class="product-info">
        <h3>${escapeHtml(item.NAME)}${item.Design ? ` <span style="font-weight:400;color:var(--text-muted);font-size:12px;">(${escapeHtml(item.Design)})</span>` : ""}</h3>
        <div class="product-meta">
          ${item.Type ? `<span class="badge-type">${escapeHtml(item.Type)}</span>` : ""}
          <span class="badge-set-pcs"><i class="ri-stack-line"></i> ${setSize} pcs/set</span>
          <span>${escapeHtml(item.COLOR)}${item["Color Shade"] ? ` · ${escapeHtml(item["Color Shade"])}` : ""}</span>
          <span class="size-badge">Size ${escapeHtml(item.SIZE || "-")}</span>
        </div>
        <div class="product-footer">
          <span class="product-price">${formatCurrency(price)} <span class="price-unit">(${setSize} pcs)</span></span>
          <span class="stock-badge ${isOut ? "stock-out" : isLow ? "stock-low" : "stock-ok"}">${isOut ? "Out" : formatStockDisplay(stock, setSize)}</span>
        </div>
      </div>`;

    if (!isOut) {
      card.addEventListener("click", () => addToCart(item));
      card.querySelector(".quick-add-btn")?.addEventListener("click", (e) => {
        e.stopPropagation();
        addToCartByData(idField);
      });
    }
    el.grid.appendChild(card);
  });

  el.paginationControls.classList.remove("hidden");
  el.pageIndicator.textContent = `Page ${currentPage} of ${totalPages}`;
  el.prevPageBtn.disabled = currentPage === 1;
  el.nextPageBtn.disabled = currentPage === totalPages;
}

// ─── Cart Management ──────────────────────────────────────
function addToCartByData(idField) {
  const product = inventory.find((i) => safeStr(i.SERIAL || i.SKU) === safeStr(idField));
  if (product) addToCart(product);
}

function addToCart(product) {
  const stock = getStock(product);
  const idField = safeStr(product.SERIAL || product.SKU);
  const existing = cart.find((i) => safeStr(i.SERIAL || i.SKU) === idField);
  const setPieces = parseInt(product["CHURI IN A SET"], 10) || 1;

  if (existing) {
    if (existing.cartQty + setPieces > stock) {
      return showToast("Not enough stock for another full set", "error");
    }
    existing.cartQty += setPieces;
  } else {
    if (stock <= 0) return showToast("Out of stock", "error");
    const addQty = Math.min(stock, setPieces);
    cart.push({ ...product, cartQty: addQty });
    if (addQty < setPieces) {
      showToast(`Only ${addQty} pcs available — added remaining pcs`, "warning");
      renderCart();
      return;
    }
  }
  showToast(`${product.NAME} added (${setPieces} pcs)`, "success");
  renderCart();
}

function updateCartQty(id, delta) {
  const idx = cart.findIndex((i) => safeStr(i.SERIAL || i.SKU) === safeStr(id));
  if (idx === -1) return;
  const item = cart[idx];
  const max = getStock(item);
  const newQty = item.cartQty + delta;

  if (newQty <= 0) cart.splice(idx, 1);
  else if (newQty > max) showToast(`Max stock reached (${max} pcs)`, "error");
  else item.cartQty = newQty;
  renderCart();
}

function clearCart() {
  cart = [];
  saveCartToStorage();
  renderCart();
}

function renderCart() {
  saveCartToStorage();
  el.cartItems.innerHTML = "";

  if (cart.length === 0) {
    el.cartItems.innerHTML = '<div class="empty-cart"><i class="ri-shopping-cart-2-line"></i><p>Cart is empty</p></div>';
    el.cartCount.textContent = "0";
    el.cartSubtotal.textContent = "৳0";
    el.cartTotal.textContent = "৳0";
    el.checkoutBtn.disabled = true;
    updateFabBadge(0);
    recalcTotals();
    return;
  }

  let total = 0;
  let totalSets = 0;
  let totalPieces = 0;

  cart.forEach((item) => {
    const setPrice = parseNumber(item["SELLING PRICE"], 0);
    const setSize = parseInt(item["CHURI IN A SET"], 10) || 1;
    const numberOfSets = Math.floor(item.cartQty / setSize);
    const extraPieces = item.cartQty % setSize;
    const lineTotal = setPrice * numberOfSets + (extraPieces > 0 ? (setPrice / setSize) * extraPieces : 0);

    total += lineTotal;
    totalSets += numberOfSets;
    totalPieces += item.cartQty;

    const imgUrl = getFirstImageUrl(item["IMAGE LINK"], item.IMAGES);
    const idField = safeStr(item.SERIAL || item.SKU);
    const qtyDisplay =
      extraPieces > 0
        ? (numberOfSets > 0 ? `${numberOfSets} Set + ${extraPieces} Pcs` : `${extraPieces} Pcs`)
        : `${numberOfSets} Set${numberOfSets !== 1 ? "s" : ""}`;

    const div = document.createElement("div");
    div.className = "cart-item";
    div.innerHTML = `
      ${imgUrl ? `<img src="${escapeHtml(imgUrl)}" class="cart-item-img" referrerpolicy="no-referrer" onerror="this.style.display='none'">` : '<div class="cart-item-img"></div>'}
      <div class="cart-item-details">
        <h4>${escapeHtml(item.NAME)}${item.Design ? ` (${escapeHtml(item.Design)})` : ""}</h4>
        <div class="cart-item-meta">${escapeHtml(item.COLOR)}${item["Color Shade"] ? ` · ${escapeHtml(item["Color Shade"])}` : ""} · Size ${escapeHtml(item.SIZE || "-")}</div>
        <div class="cart-item-meta" style="color:var(--accent);font-weight:600;margin-top:2px;">${formatCurrency(setPrice)}/set · ${setSize} pcs/set</div>
      </div>
      <div class="cart-item-controls">
        <div class="cart-item-price">${formatCurrency(lineTotal)}</div>
        <div style="font-size:11px;color:var(--text-muted);text-align:right;">${qtyDisplay}</div>
        <div style="display:flex; align-items:center; gap:6px;">
          <div class="qty-control" title="Adjust full sets">
            <button class="qty-btn js-set-minus" type="button" style="font-size:11px;font-weight:700;">-1S</button>
            <span class="qty-val">${numberOfSets}${extraPieces > 0 ? `+${extraPieces}` : ""}</span>
            <button class="qty-btn js-set-plus" type="button" style="font-size:11px;font-weight:700;">+1S</button>
          </div>
          <button class="btn-icon danger js-remove-item" type="button" style="padding:4px;margin:0;" title="Remove Item">
            <i class="ri-delete-bin-line"></i>
          </button>
        </div>
        ${setSize > 1 ? `
        <div style="display:flex; gap:4px; align-items:center;">
          <button type="button" class="qty-btn js-pc-minus" title="Remove 1 loose piece" style="font-size:10px;width:auto;padding:0 5px;border:1px solid var(--border);">-1pc</button>
          <button type="button" class="qty-btn js-pc-plus" title="Add 1 loose piece" style="font-size:10px;width:auto;padding:0 5px;border:1px solid var(--border);">+1pc</button>
        </div>` : ""}
      </div>`;

    div.querySelector(".js-set-minus")?.addEventListener("click", () => updateCartQty(idField, -setSize));
    div.querySelector(".js-set-plus")?.addEventListener("click", () => updateCartQty(idField, setSize));
    div.querySelector(".js-pc-minus")?.addEventListener("click", () => updateCartQty(idField, -1));
    div.querySelector(".js-pc-plus")?.addEventListener("click", () => updateCartQty(idField, 1));
    div.querySelector(".js-remove-item")?.addEventListener("click", () => updateCartQty(idField, -999999));

    el.cartItems.appendChild(div);
  });

  el.cartCount.textContent = totalSets > 0 ? `${totalSets} Set (${totalPieces} pcs)` : `${totalPieces} pcs`;
  el.cartSubtotal.textContent = formatCurrency(total);
  el.checkoutBtn.disabled = false;
  updateFabBadge(totalSets || totalPieces);
  recalcTotals();
}

function toggleMobileCart() {
  document.querySelector(".pos-cart")?.classList.toggle("cart-open");
}

function updateFabBadge(count) {
  const badge = document.getElementById("fabBadge");
  if (badge) badge.textContent = count;
}

function getCartSubtotalValue() {
  return cart.reduce((sum, item) => {
    const setPrice = parseNumber(item["SELLING PRICE"], 0);
    const setSize = parseInt(item["CHURI IN A SET"], 10) || 1;
    const numberOfSets = Math.floor(item.cartQty / setSize);
    const extraPieces = item.cartQty % setSize;
    return sum + setPrice * numberOfSets + (extraPieces > 0 ? (setPrice / setSize) * extraPieces : 0);
  }, 0);
}

function recalcTotals() {
  const subtotal = Math.round(getCartSubtotalValue());
  const deliveryFee = getSelectedDeliveryFee();

  el.deliveryFeeRow.style.display = deliveryFee > 0 ? "flex" : "none";
  el.deliveryFeeDisplay.textContent = formatCurrency(deliveryFee);

  let discountAmount = 0;
  const discType = el.discountType.value;
  const discVal = Math.max(0, parseNumber(el.discountValue.value, 0));
  if (discType === "percent" && discVal > 0) discountAmount = Math.round(subtotal * (Math.min(100, discVal) / 100));
  else if (discType === "fixed" && discVal > 0) discountAmount = Math.round(discVal);

  el.discountRow.style.display = discountAmount > 0 ? "flex" : "none";
  el.discountDisplay.textContent = `-${formatCurrency(discountAmount)}`;

  const grandTotal = Math.max(0, subtotal + deliveryFee - discountAmount);
  el.cartTotal.textContent = formatCurrency(grandTotal);
  calcDue();
}

function togglePartialRow() {
  el.partialRow.classList.toggle("hidden", el.paymentStatus.value !== "Partial");
  calcDue();
}

function calcDue() {
  const total = parseNumber(el.cartTotal.textContent, 0);
  const paid = Math.max(0, parseNumber(el.paidAmount.value, 0));
  el.dueAmount.value = formatCurrency(Math.max(0, total - paid));
}

// ─── Checkout ─────────────────────────────────────────────
let isProcessingCheckout = false;
async function handleCheckout() {
  if (isProcessingCheckout) return;
  if (cart.length === 0) return showToast("Cart is empty", "error");

  const rawPhone = el.custPhone.value.trim();
  const phone = normalizePhone(rawPhone);
  if (!phone || phone.length < 6) {
    showToast("Valid phone number is required", "error");
    el.custPhone.focus();
    return;
  }

  // Verify cart quantities do not exceed available stock
  const overStock = cart.find((item) => item.cartQty > getStock(item));
  if (overStock) {
    showToast(`Not enough stock for ${overStock.NAME} (${getStock(overStock)} pcs left)`, "error");
    return;
  }

  const subtotal = Math.round(getCartSubtotalValue());
  const deliveryFee = getSelectedDeliveryFee();
  const discType = el.discountType.value;
  const discVal = Math.max(0, parseNumber(el.discountValue.value, 0));
  let discountAmount = 0;
  if (discType === "percent" && discVal > 0) discountAmount = Math.round(subtotal * (Math.min(100, discVal) / 100));
  else if (discType === "fixed" && discVal > 0) discountAmount = Math.round(discVal);
  const orderTotal = Math.max(0, subtotal + deliveryFee - discountAmount);

  const payStatus = el.paymentStatus.value;
  let paidAmt = 0;
  if (payStatus === "Paid") {
    paidAmt = orderTotal;
  } else if (payStatus === "Partial") {
    paidAmt = parseNumber(el.paidAmount.value, 0);
    if (paidAmt <= 0 || paidAmt >= orderTotal) {
      showToast(`Partial payment must be between ৳1 and ${formatCurrency(orderTotal - 1)}`, "error");
      el.paidAmount.focus();
      return;
    }
  }
  const dueAmt = Math.max(0, orderTotal - paidAmt);

  isProcessingCheckout = true;
  el.checkoutBtn.disabled = true;
  el.checkoutBtn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Processing...';

  const orderId = "ORD-" + Date.now().toString().slice(-8);
  const now = new Date();
  const custName = el.custName.value.trim() || "Guest";
  const custAddress = el.custAddress.value.trim() || "";
  const payMethod = el.paymentMethod.value;
  const discountLabel = discountAmount > 0 ? (discType === "percent" ? `${Math.min(100, discVal)}%` : `৳${discountAmount}`) : "";

  const itemsJsonArr = cart.map((i) => {
    const setPrice = parseNumber(i["SELLING PRICE"], 0);
    const setSize = parseInt(i["CHURI IN A SET"], 10) || 1;
    return {
      serial: safeStr(i.SERIAL || i.SKU),
      name: safeStr(i.NAME),
      color: safeStr(i.COLOR),
      size: safeStr(i.SIZE),
      qty: i.cartQty,
      unit_price: Math.round((setPrice / setSize) * 10000) / 10000,
      set_size: setSize,
    };
  });

  const serialList = itemsJsonArr.map((i) => i.serial).join(", ");
  const categoryList = itemsJsonArr.map((i) => i.name).join(", ");
  const colorList = itemsJsonArr.map((i) => i.color).join(", ");
  const sizeList = itemsJsonArr.map((i) => i.size).join(", ");
  const qtyList = itemsJsonArr.map((i) => i.qty).join(", ");
  const unitPriceList = itemsJsonArr.map((i) => i.unit_price).join(", ");
  const totalQty = itemsJsonArr.reduce((s, i) => s + i.qty, 0);

  const userNote = (el.orderNote.value || "").trim();

  const orderRow = {
    order_id: orderId,
    timestamp: now.toISOString(),
    date: formatDateInput(now), // ISO YYYY-MM-DD — unambiguous across timezones & Sheets
    time: now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true }),
    customer_id: phone,
    customer_name: custName,
    customer_phone: phone,
    customer_address: custAddress,
    serial: serialList,
    category: categoryList,
    color: colorList,
    size: sizeList,
    quantity: qtyList,
    total_quantity: totalQty,
    unit_price: unitPriceList,
    total_price: subtotal,
    delivery_fee: deliveryFee,
    discount: discountLabel,
    total_amount: orderTotal,
    items_json: JSON.stringify(itemsJsonArr),
    action: "Sale",
    payment_method: payMethod,
    payment_status: payStatus,
    paid_amount: paidAmt,
    due_amount: dueAmt,
    delivery_status: "Pending",
    notes: userNote,
    updated_by: getOperatorName(),
  };

  try {
    const result = await Api.saveOrder({
      items: [orderRow],
      customer: {
        Phone: phone,
        Name: custName,
        Address: custAddress,
        _addToTotalOrders: 1,
        _addToTotalSpent: orderTotal,
      },
    });

    if (!result.success) throw new Error(result.error || "Save failed");

    showToast(`Order ${orderId} completed!`, "success");

    // Update local inventory & orders caches
    cart.forEach((ci) => {
      const idField = safeStr(ci.SERIAL || ci.SKU);
      const inv = inventory.find((i) => safeStr(i.SERIAL || i.SKU) === idField);
      if (inv) inv["SOLD"] = (parseInt(inv["SOLD"], 10) || 0) + ci.cartQty;
    });
    ordersCache.push(orderRow);
    if (typeof window.__setKnownOrderCount === "function") {
      window.__setKnownOrderCount(ordersCache.length);
    }

    // Reset form fields (keep active product filters intact!)
    el.custPhone.value = "";
    el.custName.value = "";
    el.custAddress.value = "";
    el.orderNote.value = "";
    el.paidAmount.value = "";
    if (el.custLookupHint) el.custLookupHint.style.display = "none";
    el.paymentStatus.value = "Unpaid";
    togglePartialRow();
    el.deliveryFee.value = "80";
    if (el.customDeliveryFee) {
      el.customDeliveryFee.value = "";
      el.customDeliveryFee.style.display = "none";
    }
    el.discountType.value = "none";
    el.discountValue.value = "";
    el.discountValue.style.display = "none";
    clearCart();
    renderProducts();
  } catch (err) {
    showToast(err.message || "Checkout failed", "error");
    console.error(err);
  } finally {
    isProcessingCheckout = false;
    el.checkoutBtn.innerHTML = "Complete Checkout";
    el.checkoutBtn.disabled = cart.length === 0;
  }
}
