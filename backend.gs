/**
 * Mihira POS — Hardened Google Apps Script Backend
 *
 * Key guarantees:
 * - ScriptLock around all mutations (safe for 2–4 concurrent office workers)
 * - Plain-text formatting ("@") for phone numbers, serials, CSV lists, dates, and quantities
 *   so Google Sheets never converts "4, 12" into a Date or strips leading "0" from phones
 * - Structured `items_json` support with automatic fallback + recovery for legacy ISO-date rows
 * - Atomic stock & customer updates on saveOrder, editOrder, cancelOrder, processReturn
 * - Built-in `RETURNS` logging + `updateInventory` (edit price, cost, image, restock, damaged)
 * - One-time backup-protected cleanup helpers: `previewDataCleanup()` & `applyDataCleanup()`
 */

const INVENTORY_SHEET = "INVENTORY";
const CUSTOMERS_SHEET = "CUSTOMERS";
const ORDERS_SHEET = "ORDERS";
const RETURNS_SHEET = "RETURNS";

const BD_TZ_OFFSET_MS = 6 * 60 * 60 * 1000; // Asia/Dhaka (UTC+6)

const PLAIN_TEXT_FIELDS = {
  order_id: true,
  date: true,
  time: true,
  customer_id: true,
  customer_phone: true,
  serial: true,
  category: true,
  color: true,
  size: true,
  quantity: true,
  unit_price: true,
  discount: true,
  items_json: true,
  updated_by: true,
  Phone: true,
  JoinDate: true,
  SERIAL: true,
  SIZE: true,
  Date: true,
};

const RETURNS_HEADERS = [
  "return_id",
  "return_date",
  "order_id",
  "serial",
  "name",
  "color",
  "size",
  "set_size",
  "good_count",
  "broken_count",
  "return_type",
  "refund_amount",
  "spare_status",
  "action_taken",
  "notes",
  "updated_by",
];

// ─── GET Handler ────────────────────────────────────────
function doGet(e) {
  var action = e && e.parameter ? e.parameter.action : "";

  if (action === "getInventory") return createJsonResponse(getSheetDataAsJson(INVENTORY_SHEET));
  if (action === "getCustomers") return createJsonResponse(getSheetDataAsJson(CUSTOMERS_SHEET));
  if (action === "getOrders") return createJsonResponse(getSheetDataAsJson(ORDERS_SHEET));
  if (action === "getReturns") return createJsonResponse(getSheetDataAsJson(RETURNS_SHEET));

  return createJsonResponse({ error: "Invalid action" });
}

// ─── POST Handler (with concurrency lock) ───────────────
function doPost(e) {
  var lock = LockService.getScriptLock();
  var gotLock = false;
  try {
    gotLock = lock.tryLock(15000);
    if (!gotLock) {
      return createJsonResponse({ error: "Server busy — another staff member is saving. Please retry." });
    }

    var data = JSON.parse(e.postData.contents);
    var action = data.action;
    var payload = data.payload || {};

    if (action === "saveOrder") return handleSaveOrder(payload);
    if (action === "updateOrder") return handleUpdateOrder(payload);
    if (action === "cancelOrder") return handleCancelOrder(payload);
    if (action === "editOrder") return handleEditOrder(payload);
    if (action === "saveCustomer") return handleSaveCustomer(payload);
    if (action === "saveInventory") return handleSaveInventory(payload);
    if (action === "updateInventory") return handleUpdateInventory(payload);
    if (action === "requestProduct") return handleRequestProduct(payload);
    if (action === "processReturn") return handleProcessReturn(payload);
    if (action === "checkRebuild") return handleCheckRebuild(payload);
    if (action === "executeRebuild") return handleExecuteRebuild(payload);

    return createJsonResponse({ error: "Invalid POST action" });
  } catch (error) {
    return createJsonResponse({ error: error.toString() });
  } finally {
    if (gotLock) {
      try { lock.releaseLock(); } catch (err) {}
    }
  }
}

// ─── Save Order (idempotent + plain-text safe) ──────────
function handleSaveOrder(payload) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(ORDERS_SHEET);
  if (!sheet) return createJsonResponse({ error: "ORDERS sheet not found" });

  if (!payload.items || payload.items.length === 0) {
    return createJsonResponse({ error: "No items provided" });
  }

  // Ensure new schema columns exist so no data is silently dropped
  ensureColumns(sheet, ["payment_method", "delivery_fee", "items_json", "updated_by", "total_quantity"]);

  var headers = getTrimmedHeaders(sheet);
  var orderIdIdx = headers.indexOf("order_id");
  var incomingOrderId = String(payload.items[0].order_id || "").trim();

  // Idempotency guard: avoid duplicate rows / double stock deduction on retries
  if (incomingOrderId && orderIdIdx > -1 && sheet.getLastRow() > 1) {
    var existingIds = sheet.getRange(2, orderIdIdx + 1, sheet.getLastRow() - 1, 1).getValues();
    for (var k = 0; k < existingIds.length; k++) {
      if (String(existingIds[k][0]).trim() === incomingOrderId) {
        return createJsonResponse({ success: true, duplicate: true, message: "Order already saved" });
      }
    }
  }

  var operator = String(payload._operator || "").trim();
  var startRow = sheet.getLastRow() + 1;
  var newRows = [];

  payload.items.forEach(function (item) {
    var cleanPhone = normalizePhone(item.customer_phone || item.customer_id);
    if (cleanPhone) {
      item.customer_phone = cleanPhone;
      item.customer_id = cleanPhone;
    }
    if (operator && !item.updated_by) item.updated_by = operator;

    var row = headers.map(function (h) {
      var val = item[h] !== undefined ? item[h] : "";
      if (PLAIN_TEXT_FIELDS[h] && val !== "") {
        return String(val);
      }
      return val;
    });
    newRows.push(row);
  });

  // Format plain-text columns BEFORE writing values so Sheets doesn't auto-parse Dates/numbers
  headers.forEach(function (h, colIdx) {
    if (PLAIN_TEXT_FIELDS[h]) {
      sheet.getRange(startRow, colIdx + 1, newRows.length, 1).setNumberFormat("@");
    }
  });
  sheet.getRange(startRow, 1, newRows.length, headers.length).setValues(newRows);

  // Deduct SOLD in INVENTORY
  var stockDelta = {};
  payload.items.forEach(function (item) {
    parseOrderItemsServer(item).forEach(function (it) {
      if (it.serial && it.qty > 0) {
        stockDelta[it.serial] = (stockDelta[it.serial] || 0) + it.qty;
      }
    });
  });
  adjustInventorySold(stockDelta);

  // Upsert customer record
  if (payload.customer) {
    payload.customer.Phone = normalizePhone(payload.customer.Phone);
    if (payload.customer.Phone) {
      handleSaveCustomerInternal(payload.customer);
    }
  }

  return createJsonResponse({ success: true, message: "Order saved" });
}

// ─── Update Order (status, payment, notes, operator) ────
function handleUpdateOrder(payload) {
  var orderId = String(payload.order_id || "").trim();
  if (!orderId) return createJsonResponse({ error: "order_id is required" });

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ORDERS_SHEET);
  if (!sheet) return createJsonResponse({ error: "ORDERS sheet not found" });

  ensureColumns(sheet, ["payment_method", "delivery_fee", "items_json", "updated_by", "total_quantity"]);

  var data = sheet.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });
  var orderIdIdx = headers.indexOf("order_id");
  if (orderIdIdx === -1) return createJsonResponse({ error: "order_id column not found" });

  var allowedFields = [
    "delivery_status",
    "payment_status",
    "paid_amount",
    "due_amount",
    "payment_method",
    "delivery_fee",
    "notes",
    "action",
    "quantity",
    "unit_price",
    "total_quantity",
    "total_price",
    "total_amount",
    "items_json",
    "updated_by",
  ];

  var operator = String(payload._operator || "").trim();
  if (operator && payload.updated_by === undefined) {
    payload.updated_by = operator;
  }

  var updatedCount = 0;
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][orderIdIdx]).trim() !== orderId) continue;

    allowedFields.forEach(function (field) {
      if (payload[field] === undefined) return;
      var colIdx = headers.indexOf(field);
      if (colIdx === -1) return;

      var cell = sheet.getRange(i + 1, colIdx + 1);
      if (PLAIN_TEXT_FIELDS[field] && payload[field] !== "") {
        cell.setNumberFormat("@");
        cell.setValue(String(payload[field]));
      } else {
        cell.setValue(payload[field]);
      }
    });
    updatedCount++;
  }

  return createJsonResponse({ success: true, message: updatedCount + " row(s) updated" });
}

// ─── Cancel Order (atomic stock & customer reversal) ────
function handleCancelOrder(payload) {
  var orderId = String(payload.order_id || "").trim();
  if (!orderId) return createJsonResponse({ error: "order_id is required" });

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(ORDERS_SHEET);
  if (!sheet) return createJsonResponse({ error: "ORDERS sheet not found" });

  ensureColumns(sheet, ["updated_by"]);
  var data = sheet.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });

  var orderIdIdx = headers.indexOf("order_id");
  var delStatusIdx = headers.indexOf("delivery_status");
  var updatedByIdx = headers.indexOf("updated_by");
  if (orderIdIdx === -1 || delStatusIdx === -1) {
    return createJsonResponse({ error: "Required columns missing in ORDERS" });
  }

  var found = false;
  var alreadyCancelledOrReturned = false;
  var reverseStockDelta = {};
  var customerPhone = "";
  var orderTotalToReverse = 0;
  var operator = String(payload._operator || "").trim();

  for (var i = 1; i < data.length; i++) {
    if (String(data[i][orderIdIdx]).trim() !== orderId) continue;
    found = true;

    var curStatus = String(data[i][delStatusIdx]).trim();
    if (curStatus === "Cancelled" || curStatus === "Returned") {
      alreadyCancelledOrReturned = true;
      continue;
    }

    var rowObj = rowToObject(headers, data[i]);
    if (!customerPhone) customerPhone = normalizePhone(rowObj.customer_phone || rowObj.customer_id);
    var rt = parseFloat(rowObj.total_amount) || parseFloat(rowObj.total_price) || 0;
    if (rt > orderTotalToReverse) orderTotalToReverse = rt;

    parseOrderItemsServer(rowObj).forEach(function (it) {
      if (it.serial && it.qty > 0) {
        reverseStockDelta[it.serial] = (reverseStockDelta[it.serial] || 0) - it.qty;
      }
    });

    sheet.getRange(i + 1, delStatusIdx + 1).setValue("Cancelled");
    if (operator && updatedByIdx > -1) {
      sheet.getRange(i + 1, updatedByIdx + 1).setNumberFormat("@").setValue(operator);
    }
  }

  if (!found) return createJsonResponse({ error: "Order not found" });
  if (alreadyCancelledOrReturned) {
    return createJsonResponse({ success: true, message: "Order was already cancelled or returned" });
  }

  // Return pieces back to stock (decrement SOLD)
  adjustInventorySold(reverseStockDelta);

  // Decrement customer totals
  if (customerPhone) {
    adjustCustomerTotals(customerPhone, -1, -orderTotalToReverse);
  }

  return createJsonResponse({ success: true, message: "Order cancelled and stock reversed" });
}

// ─── Edit Order (adjusts stock delta & customer spent) ───
function handleEditOrder(payload) {
  var orderId = String(payload.order_id || "").trim();
  if (!orderId) return createJsonResponse({ error: "order_id is required" });

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(ORDERS_SHEET);
  if (!sheet) return createJsonResponse({ error: "ORDERS sheet not found" });

  ensureColumns(sheet, ["delivery_fee", "items_json", "updated_by", "total_quantity"]);
  var data = sheet.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });
  var orderIdIdx = headers.indexOf("order_id");
  if (orderIdIdx === -1) return createJsonResponse({ error: "order_id column not found" });

  var rowIdx = -1;
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][orderIdIdx]).trim() === orderId) {
      rowIdx = i;
      break;
    }
  }
  if (rowIdx === -1) return createJsonResponse({ error: "Order not found" });

  var oldRowObj = rowToObject(headers, data[rowIdx]);
  var oldItems = parseOrderItemsServer(oldRowObj);
  var newItems = [];
  if (payload.items_json) {
    try { newItems = JSON.parse(payload.items_json); } catch (e) {}
  }

  // Compute inventory SOLD delta (newQty - oldQty)
  var stockDelta = {};
  oldItems.forEach(function (it) {
    if (it.serial) stockDelta[it.serial] = (stockDelta[it.serial] || 0) - it.qty;
  });
  newItems.forEach(function (it) {
    var ser = String(it.serial || "").trim();
    var q = parseInt(it.qty, 10) || 0;
    if (ser) stockDelta[ser] = (stockDelta[ser] || 0) + q;
  });

  // Compute customer spent delta
  var oldTotal = parseFloat(oldRowObj.total_amount) || parseFloat(oldRowObj.total_price) || 0;
  var newTotal = payload.total_amount !== undefined ? (parseFloat(payload.total_amount) || 0) : oldTotal;
  var spentDelta = newTotal - oldTotal;

  // Update order row fields with plain-text formatting where needed
  var fields = [
    "quantity", "unit_price", "total_quantity", "total_price",
    "delivery_fee", "total_amount", "due_amount", "items_json", "updated_by",
  ];
  var operator = String(payload._operator || "").trim();
  if (operator) payload.updated_by = operator;

  fields.forEach(function (f) {
    if (payload[f] === undefined) return;
    var cIdx = headers.indexOf(f);
    if (cIdx === -1) return;
    var cell = sheet.getRange(rowIdx + 1, cIdx + 1);
    if (PLAIN_TEXT_FIELDS[f] && payload[f] !== "") {
      cell.setNumberFormat("@").setValue(String(payload[f]));
    } else {
      cell.setValue(payload[f]);
    }
  });

  // Update payment status consistency
  var paidAmt = parseFloat(oldRowObj.paid_amount) || 0;
  var payStatusIdx = headers.indexOf("payment_status");
  if (payStatusIdx > -1) {
    var newDue = Math.max(0, newTotal - paidAmt);
    var newPayStatus = paidAmt <= 0 ? "Unpaid" : (newDue <= 0 ? "Paid" : "Partial");
    sheet.getRange(rowIdx + 1, payStatusIdx + 1).setValue(newPayStatus);
  }

  adjustInventorySold(stockDelta);
  var phone = normalizePhone(oldRowObj.customer_phone || oldRowObj.customer_id);
  if (phone && Math.abs(spentDelta) > 0.01) {
    adjustCustomerTotals(phone, 0, spentDelta);
  }

  return createJsonResponse({ success: true, message: "Order updated with stock adjustment" });
}

// ─── Save / Update Customer (normalized phone key) ──────
function handleSaveCustomer(payload) {
  return createJsonResponse(handleSaveCustomerInternal(payload));
}

function handleSaveCustomerInternal(payload) {
  var phone = normalizePhone(payload.Phone || "");
  if (!phone) return { error: "Phone is required" };

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CUSTOMERS_SHEET);
  if (!sheet) return { error: "CUSTOMERS sheet not found" };

  var data = sheet.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });
  var phoneIdx = headers.indexOf("Phone");
  if (phoneIdx === -1) return { error: "Phone column not found" };

  var existingRow = -1;
  for (var i = 1; i < data.length; i++) {
    if (normalizePhone(data[i][phoneIdx]) === phone) {
      existingRow = i;
      break;
    }
  }

  if (existingRow > -1) {
    // Store normalized phone as plain text
    sheet.getRange(existingRow + 1, phoneIdx + 1).setNumberFormat("@").setValue(phone);

    // Only overwrite Name/Address if non-empty (don't erase saved details with blank or "Guest")
    var nameIdx = headers.indexOf("Name");
    if (nameIdx > -1 && payload.Name && String(payload.Name).trim() && String(payload.Name).trim() !== "Guest") {
      sheet.getRange(existingRow + 1, nameIdx + 1).setValue(String(payload.Name).trim());
    }
    var addrIdx = headers.indexOf("Address");
    if (addrIdx > -1 && payload.Address && String(payload.Address).trim()) {
      sheet.getRange(existingRow + 1, addrIdx + 1).setValue(String(payload.Address).trim());
    }

    if (payload._addToTotalOrders) {
      var ordersIdx = headers.indexOf("TotalOrders");
      if (ordersIdx > -1) {
        var curOrd = parseInt(data[existingRow][ordersIdx], 10) || 0;
        sheet.getRange(existingRow + 1, ordersIdx + 1).setValue(Math.max(0, curOrd + Number(payload._addToTotalOrders)));
      }
    }
    if (payload._addToTotalSpent) {
      var spentIdx = headers.indexOf("TotalSpent");
      if (spentIdx > -1) {
        var curSpent = parseFloat(data[existingRow][spentIdx]) || 0;
        sheet.getRange(existingRow + 1, spentIdx + 1).setValue(Math.max(0, curSpent + Number(payload._addToTotalSpent)));
      }
    }
  } else {
    var nextRow = sheet.getLastRow() + 1;
    var todayStr = Utilities.formatDate(new Date(), "Asia/Dhaka", "yyyy-MM-dd");
    var newRow = headers.map(function (h) {
      if (h === "Phone") return phone;
      if (h === "JoinDate") return payload.JoinDate || todayStr;
      if (h === "TotalOrders") return payload._addToTotalOrders || 0;
      if (h === "TotalSpent") return payload._addToTotalSpent || 0;
      return payload[h] !== undefined ? payload[h] : "";
    });

    headers.forEach(function (h, cIdx) {
      if (PLAIN_TEXT_FIELDS[h]) {
        sheet.getRange(nextRow, cIdx + 1).setNumberFormat("@");
      }
    });
    sheet.getRange(nextRow, 1, 1, headers.length).setValues([newRow]);
  }

  return { success: true, message: "Customer saved" };
}

function adjustCustomerTotals(phone, deltaOrders, deltaSpent) {
  var norm = normalizePhone(phone);
  if (!norm) return;
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CUSTOMERS_SHEET);
  if (!sheet) return;
  var data = sheet.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });
  var phoneIdx = headers.indexOf("Phone");
  var ordersIdx = headers.indexOf("TotalOrders");
  var spentIdx = headers.indexOf("TotalSpent");
  if (phoneIdx === -1) return;

  for (var i = 1; i < data.length; i++) {
    if (normalizePhone(data[i][phoneIdx]) !== norm) continue;
    if (ordersIdx > -1 && deltaOrders) {
      var curO = parseInt(data[i][ordersIdx], 10) || 0;
      sheet.getRange(i + 1, ordersIdx + 1).setValue(Math.max(0, curO + deltaOrders));
    }
    if (spentIdx > -1 && deltaSpent) {
      var curS = parseFloat(data[i][spentIdx]) || 0;
      sheet.getRange(i + 1, spentIdx + 1).setValue(Math.max(0, Math.round(curS + deltaSpent)));
    }
    break;
  }
}

// ─── Save Inventory (new products) ──────────────────────
function handleSaveInventory(payload) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(INVENTORY_SHEET);
  if (!sheet) return createJsonResponse({ error: "INVENTORY sheet not found" });

  var headers = getTrimmedHeaders(sheet);
  var newRows = (payload.items || []).map(function (item) {
    return headers.map(function (h) {
      var val = item[h] !== undefined ? item[h] : "";
      return (PLAIN_TEXT_FIELDS[h] && val !== "") ? String(val) : val;
    });
  });

  if (newRows.length === 0) return createJsonResponse({ error: "No items provided" });

  var startRow = sheet.getLastRow() + 1;
  headers.forEach(function (h, cIdx) {
    if (PLAIN_TEXT_FIELDS[h]) {
      sheet.getRange(startRow, cIdx + 1, newRows.length, 1).setNumberFormat("@");
    }
  });
  sheet.getRange(startRow, 1, newRows.length, headers.length).setValues(newRows);

  return createJsonResponse({ success: true, message: "Inventory saved" });
}

// ─── Update Inventory (edit price, cost, image, restock, damaged) ─
function handleUpdateInventory(payload) {
  var serial = String(payload.serial || "").trim();
  if (!serial) return createJsonResponse({ error: "serial is required" });

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(INVENTORY_SHEET);
  if (!sheet) return createJsonResponse({ error: "INVENTORY sheet not found" });

  var data = sheet.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });

  var skuIdx = headers.indexOf("SERIAL");
  var setQtyIdx = headers.indexOf("SET QUANTITY");
  var churiIdx = headers.indexOf("CHURI IN A SET");
  var totalUnitIdx = headers.indexOf("TOTAL UNIT");
  var soldIdx = headers.indexOf("SOLD");
  var damagedIdx = headers.indexOf("DAMAGED");
  var remainIdx = headers.indexOf("REMAIN UNIT");
  var sellPriceIdx = headers.indexOf("SELLING PRICE");
  var lastPriceIdx = headers.indexOf("LAST PRICE");
  var imgIdx = headers.indexOf("IMAGE LINK");

  if (skuIdx === -1) return createJsonResponse({ error: "SERIAL column not found" });

  for (var i = 1; i < data.length; i++) {
    if (String(data[i][skuIdx]).trim() !== serial) continue;

    var churiInSet = churiIdx > -1 ? (parseInt(data[i][churiIdx], 10) || 12) : 12;
    var curSetQty = setQtyIdx > -1 ? (parseInt(data[i][setQtyIdx], 10) || 0) : 0;
    var curTotal = totalUnitIdx > -1 ? (parseInt(data[i][totalUnitIdx], 10) || 0) : 0;
    var curSold = soldIdx > -1 ? (parseInt(data[i][soldIdx], 10) || 0) : 0;
    var curDamaged = damagedIdx > -1 ? (parseInt(data[i][damagedIdx], 10) || 0) : 0;

    if (payload.selling_price !== undefined && sellPriceIdx > -1) {
      sheet.getRange(i + 1, sellPriceIdx + 1).setValue(parseFloat(payload.selling_price) || 0);
    }
    if (payload.last_price !== undefined && lastPriceIdx > -1) {
      sheet.getRange(i + 1, lastPriceIdx + 1).setValue(parseFloat(payload.last_price) || 0);
    }
    if (payload.image_link !== undefined && imgIdx > -1) {
      sheet.getRange(i + 1, imgIdx + 1).setValue(String(payload.image_link).trim());
    }

    var restockSets = parseInt(payload.restock_sets, 10) || 0;
    if (restockSets > 0) {
      curSetQty += restockSets;
      curTotal += restockSets * churiInSet;
      if (setQtyIdx > -1) sheet.getRange(i + 1, setQtyIdx + 1).setValue(curSetQty);
      if (totalUnitIdx > -1) sheet.getRange(i + 1, totalUnitIdx + 1).setValue(curTotal);
    }

    var addDamaged = parseInt(payload.add_damaged, 10) || 0;
    if (addDamaged > 0) {
      curDamaged += addDamaged;
      if (damagedIdx > -1) sheet.getRange(i + 1, damagedIdx + 1).setValue(curDamaged);
    }

    // Only overwrite REMAIN UNIT if it doesn't already contain a spreadsheet formula
    if (remainIdx > -1) {
      var remainCell = sheet.getRange(i + 1, remainIdx + 1);
      if (!remainCell.getFormula()) {
        remainCell.setValue(Math.max(0, curTotal - curSold - curDamaged));
      }
    }

    return createJsonResponse({ success: true, message: "Product updated" });
  }

  return createJsonResponse({ error: "Product not found" });
}

// ─── Inventory Stock Delta Helper ───────────────────────
function adjustInventorySold(deltaMap) {
  var keys = Object.keys(deltaMap || {});
  if (keys.length === 0) return;

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(INVENTORY_SHEET);
  if (!sheet) return;
  var data = sheet.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });
  var skuIdx = headers.indexOf("SERIAL");
  var soldIdx = headers.indexOf("SOLD");
  var totalIdx = headers.indexOf("TOTAL UNIT");
  var damagedIdx = headers.indexOf("DAMAGED");
  var remainIdx = headers.indexOf("REMAIN UNIT");
  if (skuIdx === -1 || soldIdx === -1) return;

  for (var i = 1; i < data.length; i++) {
    var rowSku = String(data[i][skuIdx]).trim();
    var delta = deltaMap[rowSku];
    if (!delta) continue;

    var curSold = parseInt(data[i][soldIdx], 10) || 0;
    var nextSold = Math.max(0, curSold + delta);
    sheet.getRange(i + 1, soldIdx + 1).setValue(nextSold);

    if (remainIdx > -1) {
      var remainCell = sheet.getRange(i + 1, remainIdx + 1);
      if (!remainCell.getFormula()) {
        var totalU = totalIdx > -1 ? (parseInt(data[i][totalIdx], 10) || 0) : 0;
        var dmg = damagedIdx > -1 ? (parseInt(data[i][damagedIdx], 10) || 0) : 0;
        remainCell.setValue(Math.max(0, totalU - nextSold - dmg));
      }
    }
  }
}

// ─── Request Product ────────────────────────────────────
function handleRequestProduct(payload) {
  var serial = String(payload.serial || "").trim();
  if (!serial) return createJsonResponse({ error: "Serial is required" });

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(INVENTORY_SHEET);
  var data = sheet.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });
  var skuIdx = headers.indexOf("SERIAL");
  var reqIdx = -1;
  for (var h = 0; h < headers.length; h++) {
    if (headers[h].toUpperCase() === "REQUEST") { reqIdx = h; break; }
  }
  if (skuIdx === -1 || reqIdx === -1) return createJsonResponse({ error: "SERIAL or REQUEST column not found" });

  for (var i = 1; i < data.length; i++) {
    if (String(data[i][skuIdx]).trim() === serial) {
      var cur = parseInt(data[i][reqIdx], 10) || 0;
      sheet.getRange(i + 1, reqIdx + 1).setValue(cur + 1);
      return createJsonResponse({ success: true, message: "Request recorded", count: cur + 1 });
    }
  }
  return createJsonResponse({ error: "Product not found" });
}

// ─── Return Management (now logs to RETURNS + updates all sheets) ─
function handleProcessReturn(payload) {
  var orderId = String(payload.order_id || "").trim();
  var serial = String(payload.serial || "").trim();
  var goodCount = Math.max(0, parseInt(payload.good_count, 10) || 0);
  var brokenCount = Math.max(0, parseInt(payload.broken_count, 10) || 0);
  var unitPrice = Math.max(0, parseFloat(payload.unit_price) || 0);
  var notes = String(payload.notes || "").trim();
  var operator = String(payload._operator || "").trim();

  if (!orderId || !serial) return createJsonResponse({ error: "order_id and serial are required" });
  var totalReturnedPieces = goodCount + brokenCount;
  if (totalReturnedPieces <= 0) return createJsonResponse({ error: "Return count must be greater than 0" });

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var orderSheet = ss.getSheetByName(ORDERS_SHEET);
  if (!orderSheet) return createJsonResponse({ error: "ORDERS sheet not found" });

  ensureColumns(orderSheet, ["items_json", "updated_by"]);
  var orderData = orderSheet.getDataRange().getValues();
  var orderHeaders = orderData[0].map(function (h) { return String(h).trim(); });

  var orderIdIdx = orderHeaders.indexOf("order_id");
  var qtyIdx = orderHeaders.indexOf("quantity");
  var totalPriceIdx = orderHeaders.indexOf("total_price");
  var totalAmountIdx = orderHeaders.indexOf("total_amount");
  var dueAmountIdx = orderHeaders.indexOf("due_amount");
  var paidAmountIdx = orderHeaders.indexOf("paid_amount");
  var payStatusIdx = orderHeaders.indexOf("payment_status");
  var delStatusIdx = orderHeaders.indexOf("delivery_status");
  var itemsJsonIdx = orderHeaders.indexOf("items_json");
  var updatedByIdx = orderHeaders.indexOf("updated_by");

  var rowUpdated = false;
  var customerPhone = "";
  var refundValue = Math.round(totalReturnedPieces * unitPrice);
  var returnMeta = {
    name: String(payload.name || ""),
    color: String(payload.color || ""),
    size: String(payload.size || ""),
    setSize: 12,
  };

  for (var i = 1; i < orderData.length; i++) {
    if (String(orderData[i][orderIdIdx]).trim() !== orderId) continue;

    var rowObj = rowToObject(orderHeaders, orderData[i]);
    customerPhone = normalizePhone(rowObj.customer_phone || rowObj.customer_id);
    var items = parseOrderItemsServer(rowObj);

    var itemIdx = -1;
    for (var j = 0; j < items.length; j++) {
      if (items[j].serial === serial) { itemIdx = j; break; }
    }
    if (itemIdx === -1) continue;

    var target = items[itemIdx];
    var actualReturned = Math.min(target.qty, totalReturnedPieces);
    if (actualReturned <= 0) return createJsonResponse({ error: "No remaining quantity to return for this item" });
    var actualBroken = Math.min(brokenCount, actualReturned);
    var actualGood = actualReturned - actualBroken;
    goodCount = actualGood;
    brokenCount = actualBroken;

    refundValue = Math.round(actualReturned * (unitPrice || target.unit_price || 0));
    target.qty = Math.max(0, target.qty - actualReturned);
    returnMeta.name = returnMeta.name || target.name;
    returnMeta.color = returnMeta.color || target.color;
    returnMeta.size = returnMeta.size || target.size;
    returnMeta.setSize = target.set_size || 12;

    // Persist updated quantities as Plain Text + items_json
    var updatedQtyStr = items.map(function (it) { return it.qty; }).join(", ");
    orderSheet.getRange(i + 1, qtyIdx + 1).setNumberFormat("@").setValue(updatedQtyStr);
    if (itemsJsonIdx > -1) {
      orderSheet.getRange(i + 1, itemsJsonIdx + 1).setNumberFormat("@").setValue(JSON.stringify(items));
    }

    var curTotalPrice = parseFloat(orderData[i][totalPriceIdx]) || 0;
    var newTotalPrice = Math.max(0, curTotalPrice - refundValue);
    orderSheet.getRange(i + 1, totalPriceIdx + 1).setValue(newTotalPrice);

    var curTotalAmount = parseFloat(orderData[i][totalAmountIdx]) || 0;
    var newTotalAmount = Math.max(0, curTotalAmount - refundValue);
    orderSheet.getRange(i + 1, totalAmountIdx + 1).setValue(newTotalAmount);

    var curPaid = parseFloat(orderData[i][paidAmountIdx]) || 0;
    var newDueAmount = Math.max(0, newTotalAmount - curPaid);
    if (dueAmountIdx > -1) orderSheet.getRange(i + 1, dueAmountIdx + 1).setValue(newDueAmount);

    if (payStatusIdx > -1) {
      var newPayStatus = curPaid <= 0 ? (newDueAmount <= 0 ? "Paid" : "Unpaid") : (newDueAmount <= 0 ? "Paid" : "Partial");
      orderSheet.getRange(i + 1, payStatusIdx + 1).setValue(newPayStatus);
    }

    var remainingQtyAll = items.reduce(function (s, it) { return s + (it.qty || 0); }, 0);
    if (remainingQtyAll === 0 && delStatusIdx > -1) {
      orderSheet.getRange(i + 1, delStatusIdx + 1).setValue("Returned");
    }

    if (operator && updatedByIdx > -1) {
      orderSheet.getRange(i + 1, updatedByIdx + 1).setNumberFormat("@").setValue(operator);
    }

    rowUpdated = true;
    break;
  }

  if (!rowUpdated) return createJsonResponse({ error: "Order or item not found" });

  // Update INVENTORY: subtract all returned from SOLD, add broken to DAMAGED
  var invSheet = ss.getSheetByName(INVENTORY_SHEET);
  if (invSheet) {
    var invData = invSheet.getDataRange().getValues();
    var invHeaders = invData[0].map(function (h) { return String(h).trim(); });
    var skuIdx = invHeaders.indexOf("SERIAL");
    var soldIdx = invHeaders.indexOf("SOLD");
    var damagedIdx = invHeaders.indexOf("DAMAGED");
    var churiIdx = invHeaders.indexOf("CHURI IN A SET");
    var totalIdx = invHeaders.indexOf("TOTAL UNIT");
    var remainIdx = invHeaders.indexOf("REMAIN UNIT");

    for (var m = 1; m < invData.length; m++) {
      if (String(invData[m][skuIdx]).trim() !== serial) continue;
      if (churiIdx > -1) returnMeta.setSize = parseInt(invData[m][churiIdx], 10) || returnMeta.setSize;
      var curSold = parseInt(invData[m][soldIdx], 10) || 0;
      var nextSold = Math.max(0, curSold - (goodCount + brokenCount));
      invSheet.getRange(m + 1, soldIdx + 1).setValue(nextSold);

      var curDmg = parseInt(invData[m][damagedIdx], 10) || 0;
      var nextDmg = curDmg + brokenCount;
      if (brokenCount > 0 && damagedIdx > -1) {
        invSheet.getRange(m + 1, damagedIdx + 1).setValue(nextDmg);
      }

      if (remainIdx > -1) {
        var remCell = invSheet.getRange(m + 1, remainIdx + 1);
        if (!remCell.getFormula()) {
          var tu = totalIdx > -1 ? (parseInt(invData[m][totalIdx], 10) || 0) : 0;
          remCell.setValue(Math.max(0, tu - nextSold - nextDmg));
        }
      }
      break;
    }
  }

  // Adjust customer spent
  if (customerPhone && refundValue > 0) {
    adjustCustomerTotals(customerPhone, 0, -refundValue);
  }

  // Log record into RETURNS sheet (create with headers if missing/empty)
  var retSheet = ensureReturnsSheet(ss);
  var returnId = "RET-" + Date.now().toString().slice(-6);
  var todayStr = Utilities.formatDate(new Date(), "Asia/Dhaka", "yyyy-MM-dd");
  var nextRetRow = retSheet.getLastRow() + 1;
  retSheet.getRange(nextRetRow, 1, 1, 4).setNumberFormat("@");
  retSheet.getRange(nextRetRow, 1, 1, RETURNS_HEADERS.length).setValues([[
    returnId,
    todayStr,
    orderId,
    serial,
    returnMeta.name,
    returnMeta.color,
    returnMeta.size,
    returnMeta.setSize,
    goodCount,
    brokenCount,
    brokenCount === 0 ? "Full Return" : "Damaged",
    refundValue,
    brokenCount > 0 && goodCount > 0 ? "Available" : "None",
    brokenCount === 0 ? "Restocked" : (goodCount > 0 ? "Partial Restock" : "Marked Damaged"),
    notes,
    operator,
  ]]);

  return createJsonResponse({
    success: true,
    return_id: returnId,
    type: brokenCount === 0 ? "full" : "damaged",
    message: "Return processed and logged",
  });
}

// ─── Rebuild Helpers ────────────────────────────────────
function checkRebuildInternal(name, color, size, setSize) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(RETURNS_SHEET);
  if (!sheet || sheet.getLastRow() <= 1) return { canRebuild: false, totalPieces: 0 };
  var data = sheet.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });
  var nameIdx = headers.indexOf("name");
  var colorIdx = headers.indexOf("color");
  var sizeIdx = headers.indexOf("size");
  var goodIdx = headers.indexOf("good_count");
  var spareIdx = headers.indexOf("spare_status");

  var totalPieces = 0;
  for (var i = 1; i < data.length; i++) {
    if (
      String(data[i][nameIdx]).trim() === name &&
      String(data[i][colorIdx]).trim() === color &&
      String(data[i][sizeIdx]).trim() === size &&
      String(data[i][spareIdx]).trim() === "Available"
    ) {
      totalPieces += parseInt(data[i][goodIdx], 10) || 0;
    }
  }
  return { canRebuild: totalPieces >= setSize, totalPieces: totalPieces, setSize: setSize };
}

function handleCheckRebuild(payload) {
  var result = checkRebuildInternal(
    String(payload.name || "").trim(),
    String(payload.color || "").trim(),
    String(payload.size || "").trim(),
    parseInt(payload.set_size, 10) || 12
  );
  return createJsonResponse({
    success: true,
    can_rebuild: result.canRebuild,
    available_pieces: result.totalPieces,
    set_size: result.setSize,
  });
}

function handleExecuteRebuild(payload) {
  var name = String(payload.name || "").trim();
  var color = String(payload.color || "").trim();
  var size = String(payload.size || "").trim();
  var setSize = parseInt(payload.set_size, 10) || 12;

  var check = checkRebuildInternal(name, color, size, setSize);
  if (!check.canRebuild) {
    return createJsonResponse({ error: "Not enough pieces to rebuild (" + check.totalPieces + "/" + setSize + ")" });
  }

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(RETURNS_SHEET);
  var data = sheet.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });
  var nameIdx = headers.indexOf("name");
  var colorIdx = headers.indexOf("color");
  var sizeIdx = headers.indexOf("size");
  var goodIdx = headers.indexOf("good_count");
  var spareIdx = headers.indexOf("spare_status");
  var actionIdx = headers.indexOf("action_taken");

  var remaining = setSize;
  for (var i = 1; i < data.length && remaining > 0; i++) {
    if (
      String(data[i][nameIdx]).trim() === name &&
      String(data[i][colorIdx]).trim() === color &&
      String(data[i][sizeIdx]).trim() === size &&
      String(data[i][spareIdx]).trim() === "Available"
    ) {
      var piecesHere = parseInt(data[i][goodIdx], 10) || 0;
      if (piecesHere <= remaining) {
        sheet.getRange(i + 1, spareIdx + 1).setValue("Used in Rebuild");
        sheet.getRange(i + 1, actionIdx + 1).setValue("Rebuilt");
        remaining -= piecesHere;
      } else {
        sheet.getRange(i + 1, goodIdx + 1).setValue(piecesHere - remaining);
        remaining = 0;
      }
    }
  }

  var invSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(INVENTORY_SHEET);
  var invData = invSheet.getDataRange().getValues();
  var invHeaders = invData[0].map(function (h) { return String(h).trim(); });
  var invNameIdx = invHeaders.indexOf("NAME");
  var invColorIdx = invHeaders.indexOf("COLOR");
  var invSizeIdx = invHeaders.indexOf("SIZE");
  var invQtyIdx = invHeaders.indexOf("SET QUANTITY");
  var invTotalIdx = invHeaders.indexOf("TOTAL UNIT");

  for (var j = 1; j < invData.length; j++) {
    if (
      String(invData[j][invNameIdx]).trim() === name &&
      String(invData[j][invColorIdx]).trim() === color &&
      String(invData[j][invSizeIdx]).trim() === size
    ) {
      invSheet.getRange(j + 1, invQtyIdx + 1).setValue((parseInt(invData[j][invQtyIdx], 10) || 0) + 1);
      if (invTotalIdx > -1) {
        invSheet.getRange(j + 1, invTotalIdx + 1).setValue((parseInt(invData[j][invTotalIdx], 10) || 0) + setSize);
      }
      break;
    }
  }

  return createJsonResponse({ success: true, message: "Rebuilt 1 set of " + name + " " + color + " Size " + size });
}

// ─── One-Time Safe Sheet Cleanup (Run from Apps Script Editor) ──
function previewDataCleanup() {
  return runDataCleanup(true);
}

function applyDataCleanup() {
  return runDataCleanup(false);
}

function runDataCleanup(dryRun) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var report = {
    dryRun: dryRun,
    ordersPhoneFixed: 0,
    ordersQtyRecovered: 0,
    ordersQtyNeedsReview: [],
    ordersInvalidDeliveryStatus: [],
    customersPhoneFixed: 0,
    customersDuplicatesMerged: 0,
    backupSheets: [],
  };

  var orderSheet = ss.getSheetByName(ORDERS_SHEET);
  var custSheet = ss.getSheetByName(CUSTOMERS_SHEET);

  if (!dryRun) {
    var stamp = Utilities.formatDate(new Date(), "Asia/Dhaka", "yyyyMMdd_HHmm");
    if (orderSheet) {
      var ob = orderSheet.copyTo(ss).setName("ORDERS_BACKUP_" + stamp);
      report.backupSheets.push(ob.getName());
    }
    if (custSheet) {
      var cb = custSheet.copyTo(ss).setName("CUSTOMERS_BACKUP_" + stamp);
      report.backupSheets.push(cb.getName());
    }
    ensureColumns(orderSheet, ["payment_method", "delivery_fee", "items_json", "updated_by", "total_quantity"]);
    ensureReturnsSheet(ss);
  }

  // 1. Clean ORDERS & compute authoritative customer aggregates
  var custAgg = {};
  if (orderSheet && orderSheet.getLastRow() > 1) {
    var oData = orderSheet.getDataRange().getValues();
    var oHeaders = oData[0].map(function (h) { return String(h).trim(); });
    var oidIdx = oHeaders.indexOf("order_id");
    var phoneIdx = oHeaders.indexOf("customer_phone");
    var cidIdx = oHeaders.indexOf("customer_id");
    var qtyIdx = oHeaders.indexOf("quantity");
    var delIdx = oHeaders.indexOf("delivery_status");
    var payIdx = oHeaders.indexOf("payment_status");
    var paidIdx = oHeaders.indexOf("paid_amount");
    var totalAmtIdx = oHeaders.indexOf("total_amount");
    var totalPriceIdx = oHeaders.indexOf("total_price");
    var itemsJsonIdx = oHeaders.indexOf("items_json");

    var validDelStatuses = { Pending: 1, Packed: 1, Dispatched: 1, Delivered: 1, Returned: 1, Cancelled: 1 };

    for (var i = 1; i < oData.length; i++) {
      var rowObj = rowToObject(oHeaders, oData[i]);
      var oid = String(rowObj.order_id || "").trim();
      if (!oid) continue;

      // Phone leading-zero fix
      var rawPhone = String(rowObj.customer_phone || rowObj.customer_id || "");
      var normPhone = normalizePhone(rawPhone);
      if (normPhone && rawPhone !== normPhone) {
        report.ordersPhoneFixed++;
        if (!dryRun) {
          if (phoneIdx > -1) orderSheet.getRange(i + 1, phoneIdx + 1).setNumberFormat("@").setValue(normPhone);
          if (cidIdx > -1) orderSheet.getRange(i + 1, cidIdx + 1).setNumberFormat("@").setValue(normPhone);
        }
      }

      // Corrupted ISO-date / Date-object quantity recovery
      var qtyCell = oData[i][qtyIdx];
      var isDateCorrupt = (qtyCell instanceof Date) || /^\d{4}-\d{2}-\d{2}T/.test(String(qtyCell || ""));
      if (isDateCorrupt) {
        var rec = parseOrderItemsServer(rowObj, true);
        if (rec.exact) {
          report.ordersQtyRecovered++;
          if (!dryRun) {
            var qStr = rec.items.map(function (it) { return it.qty; }).join(", ");
            orderSheet.getRange(i + 1, qtyIdx + 1).setNumberFormat("@").setValue(qStr);
            if (itemsJsonIdx > -1) {
              orderSheet.getRange(i + 1, itemsJsonIdx + 1).setNumberFormat("@").setValue(JSON.stringify(rec.items));
            }
          }
        } else {
          report.ordersQtyNeedsReview.push(oid);
        }
      } else if (!dryRun && itemsJsonIdx > -1 && !rowObj.items_json) {
        var stdItems = parseOrderItemsServer(rowObj);
        if (stdItems.length > 0) {
          orderSheet.getRange(i + 1, itemsJsonIdx + 1).setNumberFormat("@").setValue(JSON.stringify(stdItems));
        }
      }

      // Track invalid delivery_status rows (e.g. "Paid")
      var delStatus = String(rowObj.delivery_status || "").trim();
      if (delStatus && !validDelStatuses[delStatus]) {
        report.ordersInvalidDeliveryStatus.push({ order_id: oid, delivery_status: delStatus });
      }

      // Aggregate customer totals from non-cancelled/non-returned orders
      if (normPhone && delStatus !== "Cancelled" && delStatus !== "Returned") {
        if (!custAgg[normPhone]) custAgg[normPhone] = { orders: 0, spent: 0 };
        custAgg[normPhone].orders += 1;
        custAgg[normPhone].spent += parseFloat(rowObj.total_amount) || parseFloat(rowObj.total_price) || 0;
      }
    }
  }

  // 2. Clean CUSTOMERS & merge duplicate phones
  if (custSheet && custSheet.getLastRow() > 1) {
    var cData = custSheet.getDataRange().getValues();
    var cHeaders = cData[0].map(function (h) { return String(h).trim(); });
    var cPhoneIdx = cHeaders.indexOf("Phone");
    var cNameIdx = cHeaders.indexOf("Name");
    var cAddrIdx = cHeaders.indexOf("Address");
    var cJoinIdx = cHeaders.indexOf("JoinDate");
    var cOrdIdx = cHeaders.indexOf("TotalOrders");
    var cSpentIdx = cHeaders.indexOf("TotalSpent");

    var merged = {};
    var orderKeys = [];
    for (var j = 1; j < cData.length; j++) {
      var rawP = String(cData[j][cPhoneIdx] || "");
      var p = normalizePhone(rawP);
      if (!p) continue;
      if (rawP !== p) report.customersPhoneFixed++;

      if (!merged[p]) {
        merged[p] = {
          Phone: p,
          Name: cNameIdx > -1 ? String(cData[j][cNameIdx] || "").trim() : "",
          Address: cAddrIdx > -1 ? String(cData[j][cAddrIdx] || "").trim() : "",
          JoinDate: cJoinIdx > -1 ? cData[j][cJoinIdx] : "",
          TotalOrders: custAgg[p] ? custAgg[p].orders : 0,
          TotalSpent: custAgg[p] ? Math.round(custAgg[p].spent) : 0,
        };
        orderKeys.push(p);
      } else {
        report.customersDuplicatesMerged++;
        if (!merged[p].Name && cNameIdx > -1 && cData[j][cNameIdx]) merged[p].Name = String(cData[j][cNameIdx]).trim();
        if (!merged[p].Address && cAddrIdx > -1 && cData[j][cAddrIdx]) merged[p].Address = String(cData[j][cAddrIdx]).trim();
      }
    }

    if (!dryRun && orderKeys.length > 0) {
      // Rewrite clean deduplicated rows keeping Phone as Plain Text
      var outRows = orderKeys.map(function (k) {
        return cHeaders.map(function (h) {
          return merged[k][h] !== undefined ? merged[k][h] : "";
        });
      });
      custSheet.getRange(2, 1, cData.length - 1, cHeaders.length).clearContent();
      if (cPhoneIdx > -1) {
        custSheet.getRange(2, cPhoneIdx + 1, outRows.length, 1).setNumberFormat("@");
      }
      custSheet.getRange(2, 1, outRows.length, cHeaders.length).setValues(outRows);
    }
  }

  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

// ─── Shared Server Utilities ────────────────────────────
function normalizePhone(phone) {
  if (phone === null || phone === undefined) return "";
  var digits = String(phone).replace(/[^\d]/g, "");
  if (!digits) return "";
  if (digits.indexOf("8801") === 0 && digits.length === 13) digits = digits.slice(2);
  else if (digits.indexOf("1") === 0 && digits.length === 10) digits = "0" + digits;
  return digits;
}

function getTrimmedHeaders(sheet) {
  if (sheet.getLastColumn() === 0) return [];
  return sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(function (h) {
    return String(h).trim();
  });
}

function ensureColumns(sheet, names) {
  var headers = getTrimmedHeaders(sheet);
  names.forEach(function (name) {
    if (headers.indexOf(name) === -1) {
      var col = headers.length + 1;
      sheet.getRange(1, col).setValue(name);
      headers.push(name);
    }
  });
}

function ensureReturnsSheet(ss) {
  var retSheet = ss.getSheetByName(RETURNS_SHEET);
  if (!retSheet) retSheet = ss.insertSheet(RETURNS_SHEET);
  if (retSheet.getLastRow() === 0) {
    retSheet.getRange(1, 1, 1, RETURNS_HEADERS.length).setValues([RETURNS_HEADERS]);
  }
  return retSheet;
}

function rowToObject(headers, row) {
  var obj = {};
  for (var j = 0; j < headers.length; j++) obj[headers[j]] = row[j];
  return obj;
}

function parseOrderItemsServer(rowObj, withMeta) {
  // 1. Structured items_json takes priority
  if (rowObj.items_json) {
    try {
      var parsed = typeof rowObj.items_json === "string" ? JSON.parse(rowObj.items_json) : rowObj.items_json;
      if (Array.isArray(parsed) && parsed.length > 0) {
        var norm = parsed.map(function (it) {
          return {
            serial: String(it.serial || "").trim(),
            name: String(it.name || it.category || "").trim(),
            color: String(it.color || "").trim(),
            size: String(it.size || "").trim(),
            qty: Math.max(0, parseInt(it.qty !== undefined ? it.qty : it.quantity, 10) || 0),
            unit_price: parseFloat(it.unit_price) || 0,
            set_size: parseInt(it.set_size, 10) || 12,
          };
        });
        return withMeta ? { items: norm, exact: true } : norm;
      }
    } catch (e) {}
  }

  // 2. Fallback to CSV fields + ISO-date quantity recovery
  var serials = String(rowObj.serial || "").split(",").map(function (s) { return s.trim(); });
  var names = String(rowObj.category || "").split(",").map(function (s) { return s.trim(); });
  var colors = String(rowObj.color || "").split(",").map(function (s) { return s.trim(); });
  var sizes = String(rowObj.size || "").split(",").map(function (s) { return s.trim(); });
  var prices = String(rowObj.unit_price || "").split(",").map(function (s) { return parseFloat(s.trim()) || 0; });

  var count = Math.max(
    serials.filter(Boolean).length,
    names.filter(Boolean).length,
    prices.length,
    0
  );
  if (count === 0) return withMeta ? { items: [], exact: false } : [];

  var qtyRaw = rowObj.quantity;
  var qtys = [];
  var exact = true;

  var isDate = (qtyRaw instanceof Date) || /^\d{4}-\d{2}-\d{2}T/.test(String(qtyRaw || "").trim());
  if (isDate) {
    exact = false;
    var dt = qtyRaw instanceof Date ? qtyRaw : new Date(String(qtyRaw).trim());
    var local = new Date(dt.getTime() + BD_TZ_OFFSET_MS);
    var yf = local.getUTCFullYear();
    var y2 = yf % 100;
    var m = local.getUTCMonth() + 1;
    var d = local.getUTCDate();
    var candidates = [];
    if (count === 2) candidates.push([m, d], [d, m]);
    else if (count === 3) {
      candidates.push([m, d, y2], [d, m, y2], [y2, m, d], [m, d, yf], [d, m, yf], [yf, m, d]);
    }
    var sub = parseFloat(rowObj.total_price) || 0;
    for (var c = 0; c < candidates.length; c++) {
      var cand = candidates[c];
      var sum = 0;
      for (var x = 0; x < count; x++) sum += cand[x] * (prices[x] || 0);
      if (sub > 0 && Math.abs(sum - sub) <= 2) {
        qtys = cand;
        exact = true;
        break;
      }
    }
    if (qtys.length === 0) {
      qtys = count === 2 ? [m, d] : (count === 3 ? [m, d, y2] : []);
    }
  } else {
    qtys = String(qtyRaw || "").split(",").map(function (q) { return parseInt(q.trim(), 10) || 0; });
  }

  var items = [];
  for (var idx = 0; idx < count; idx++) {
    items.push({
      serial: serials[idx] || "",
      name: names[idx] || names[0] || "",
      color: colors[idx] || colors[0] || "",
      size: sizes[idx] || sizes[0] || "",
      qty: qtys[idx] !== undefined ? qtys[idx] : 0,
      unit_price: prices[idx] !== undefined ? prices[idx] : (prices[0] || 0),
      set_size: 12,
    });
  }
  return withMeta ? { items: items, exact: exact } : items;
}

function getSheetDataAsJson(sheetName) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sheet) return [];

  var data = sheet.getDataRange().getValues();
  if (data.length <= 1) return [];

  var headers = data[0].map(function (h) { return String(h).trim(); });
  var result = [];

  for (var i = 1; i < data.length; i++) {
    var row = data[i];
    var isEmpty = row.every(function (cell) {
      return cell === "" || cell === null || cell === undefined;
    });
    if (isEmpty) continue;
    result.push(rowToObject(headers, row));
  }
  return result;
}

function createJsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(
    ContentService.MimeType.JSON
  );
}
