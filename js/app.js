import * as store from './store.js';
import { parseCSV, rowsToItems, rowsToOrders, rowsToVendors, toCSV } from './csv.js';
import * as images from './images.js';
import { makeZip } from './zip.js';
import { scanBarcode } from './scanner.js';

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtQty = (n) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 3 });
const fmtDate = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const plural = (n, word) => `${fmtQty(n)} ${word}${n === 1 ? '' : 's'}`;
const joinDot = (parts) => parts.filter(Boolean).map(esc).join(' · ');
const uniqueSorted = (values) => [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b));
const datalist = (values) => values.map((v) => `<option value="${esc(v)}">`).join('');

const TITLES = { inventory: 'Inventory', selected: 'Selected', history: 'Order History', vendors: 'Vendors' };

// Vendor pane keys besides real vendor names.
const ALL = '\uE000all';
const NONE = '\uE000none';
const view = { inventoryVendor: ALL, historyVendor: ALL, vendorKey: null }; // which vendor each pane shows

const itemVendors = (i) => (i.vendor ? [i.vendor] : []);
const inVendor = (vendors, key) =>
  key === ALL || (key === NONE ? !vendors.length : vendors.includes(key));
const vendorLabel = (key) => (key === ALL ? 'All' : key === NONE ? 'No vendor' : key);
// Every vendor name in use: on items, plus those with saved details.
const knownVendors = () => {
  const { items, vendors } = store.getState();
  return uniqueSorted([...items.map((i) => i.vendor), ...vendors.map((v) => v.name)]);
};

// ---------- Tabs ----------

let currentTab = 'inventory';

function showTab(tab) {
  currentTab = tab;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab}`));
  document.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.tab === tab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on);
  });
  $('#title').textContent = TITLES[tab];
  $('#btn-add').hidden = tab !== 'inventory' && tab !== 'vendors';
  $('#btn-add').setAttribute('aria-label', tab === 'vendors' ? 'Add vendor' : 'Add item');
  window.scrollTo(0, 0);
}

// ---------- Rendering ----------

const emptyState = (title, text) => `<li class="empty"><strong>${esc(title)}</strong>${esc(text)}</li>`;

function stepper(qty) {
  return qty > 0
    ? `<div class="stepper">
         <button data-action="dec" aria-label="Decrease">−</button>
         <button class="qty-value" data-action="set-qty" aria-label="Set quantity">${fmtQty(qty)}</button>
         <button data-action="inc" aria-label="Increase">+</button>
       </div>`
    : `<button class="btn small" data-action="inc">Add</button>`;
}

const BOX_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z"/><path d="M3 7.5 12 12l9-4.5M12 12v9"/></svg>';

// Photo thumbnail; the src is filled in by loadThumbs() unless already cached.
function thumb(item) {
  if (!item.img) return `<span class="thumb">${BOX_ICON}</span>`;
  const url = images.cachedUrl(item.id, item.img);
  return `<button class="thumb" data-action="view-image" aria-label="View photo">
    <img data-img="${esc(item.id)}"${url ? ` src="${url}"` : ''} alt=""></button>`;
}

function loadThumbs() {
  document.querySelectorAll('img[data-img]:not([src])').forEach(async (el) => {
    const item = store.getItem(el.dataset.img);
    const url = item?.img && await images.imageUrl(item.id, item.img);
    if (url) el.src = url;
  });
}

// ID tag + Name1 as the title, Name2 below it, then a meta line.
function itemText(code, name1, name2, meta) {
  return `<span class="row-title">${code ? `<span class="row-id">${esc(code)}</span>` : ''}${esc(name1)}</span>
    ${name2 ? `<span class="row-sub">${esc(name2)}</span>` : ''}
    ${meta ? `<span class="row-sub2">${meta}</span>` : ''}`;
}

// Vendor dropdown. groups: [{ key, count }]. Returns the key that is actually shown
// (falls back to All when the remembered vendor no longer exists).
function renderVendorPane(el, groups, current) {
  const key = groups.some((g) => g.key === current) ? current : ALL;
  el.innerHTML = groups.map((g) =>
    `<option value="${esc(g.key)}">${esc(g.key === ALL ? 'All vendors' : vendorLabel(g.key))} (${fmtQty(g.count)})</option>`).join('');
  el.value = key;
  return key;
}

function vendorGroups(entries, all) {
  const vendors = uniqueSorted(entries.flatMap((e) => e.vendors));
  const count = (key) => entries.filter((e) => inVendor(e.vendors, key)).length;
  const groups = [{ key: ALL, count: count(ALL) }, ...vendors.map((v) => ({ key: v, count: count(v) }))];
  if (all.some((e) => !e.vendors.length)) groups.push({ key: NONE, count: count(NONE) });
  return groups;
}

// Empty values sort last; ties fall back to Name1, then ID.
const sortItems = (field) => (a, b) =>
  (!a[field] - !b[field]) || a[field].localeCompare(b[field]) ||
  a.name1.localeCompare(b.name1) || a.code.localeCompare(b.code, undefined, { numeric: true });

const DETAIL_FIELDS = [['brand', 'Brand'], ['category', 'Category'], ['size', 'Size'], ['orderUnit', 'Order Unit'], ['barcode', 'Barcode']];

// Labelled item fields shown in full in Inventory rows (Remarks on its own wrapping line).
function itemDetails(i, withVendor) {
  const fields = [...DETAIL_FIELDS, ...(withVendor ? [['vendor', 'Vendor']] : [])]
    .filter(([f]) => i[f])
    .map(([f, label]) => `<span class="detail"><span class="detail-label">${label}</span>${esc(i[f])}</span>`).join('');
  return (fields ? `<span class="details">${fields}</span>` : '') +
    (i.remarks ? `<span class="remarks"><span class="detail-label">Remarks</span>${esc(i.remarks)}</span>` : '');
}

function renderInventory() {
  const { items, selected } = store.getState();

  const cats = uniqueSorted(items.map((i) => i.category));
  const filter = $('#category-filter');
  const cat = cats.includes(filter.value) ? filter.value : '';
  filter.innerHTML = `<option value="">All categories</option>` +
    cats.map((c) => `<option${c === cat ? ' selected' : ''}>${esc(c)}</option>`).join('');

  const q = $('#search').value.trim().toLowerCase();
  const matches = (i) => [i.name1, i.name2, i.remarks, i.vendor, i.code, i.brand, i.barcode]
    .some((v) => v.toLowerCase().includes(q));
  const withVendors = (list) => list.map((i) => ({ item: i, vendors: itemVendors(i) }));
  // Vendor counts follow the search/category filter, so it's clear where the matches are.
  const filtered = withVendors(items.filter((i) => (!cat || i.category === cat) && (!q || matches(i))));
  const vendor = view.inventoryVendor =
    renderVendorPane($('#inventory-vendors'), vendorGroups(filtered, withVendors(items)), view.inventoryVendor);
  const shown = filtered
    .filter((e) => inVendor(e.vendors, vendor))
    .map((e) => e.item)
    .sort(sortItems($('#sort-by').value));

  $('#inventory-heading').textContent = items.length ? `${vendorLabel(vendor)} · ${plural(shown.length, 'item')}` : '';
  const list = $('#inventory-list');
  if (!items.length) {
    list.innerHTML = emptyState('No inventory yet', 'Tap + to add an item, or ⋯ → Import inventory from CSV.');
  } else if (!shown.length) {
    list.innerHTML = emptyState('No matches', 'Try a different vendor, search or category.');
  } else {
    // Name1 wraps in full; the ID tag sits at the bottom, with Add / the stepper below it.
    list.innerHTML = shown.map((i) => `
      <li class="row inv-row${i.noMore ? ' no-more' : ''}" data-id="${esc(i.id)}">
        ${thumb(i)}
        <div class="row-body">
          <button class="row-main" data-action="edit">
            ${itemText('', i.name1, i.name2, '')}
            ${itemDetails(i, vendor === ALL)}
            ${i.code ? `<span class="row-code"><span class="row-id">${esc(i.code)}</span></span>` : ''}
          </button>
          <div class="row-foot">${stepper(selected[i.id] || 0)}</div>
        </div>
      </li>`).join('');
  }
}

function selectedRows() {
  return Object.entries(store.getState().selected)
    .map(([id, qty]) => ({ item: store.getItem(id), qty }))
    .filter((r) => r.item)
    .sort((a, b) => a.item.name1.localeCompare(b.item.name1));
}

const selectionSummary = (rows) =>
  `${plural(rows.length, 'item')} · ${plural(rows.reduce((s, r) => s + r.qty, 0), 'unit')}`;

function renderSelected() {
  const rows = selectedRows();
  const list = $('#selected-list');
  const badge = $('#selected-badge');

  badge.hidden = rows.length === 0;
  badge.textContent = rows.length;
  $('#selected-footer').hidden = rows.length === 0;

  if (!rows.length) {
    list.innerHTML = emptyState('Nothing selected', 'Tap “Add” on items in the Inventory tab.');
    return;
  }
  list.innerHTML = rows.map(({ item, qty }) => `
    <li class="row${item.noMore ? ' no-more' : ''}" data-id="${esc(item.id)}">
      ${thumb(item)}
      <div class="row-main">
        ${itemText(item.code, item.name1, [item.name2, item.size].filter(Boolean).join(' · '),
          joinDot([item.brand, item.orderUnit && `per ${item.orderUnit}`, item.vendor]))}
      </div>
      ${stepper(qty)}
    </li>`).join('');
  $('#selected-summary').textContent = selectionSummary(rows);
}

// Orders expanded in History; kept across re-renders (e.g. ticking Out of stock).
const openOrders = new Set();
$('#history-list').addEventListener('toggle', (e) => {
  const id = e.target.closest?.('[data-id]')?.dataset.id;
  if (!id || e.target.tagName !== 'DETAILS') return;
  if (e.target.open) openOrders.add(id); else openOrders.delete(id);
}, true);

function renderHistory() {
  const { orders } = store.getState();
  const list = $('#history-list');
  const entries = orders.map((o) => ({ order: o, vendors: o.vendor ? [o.vendor] : [] }));
  const vendor = view.historyVendor =
    renderVendorPane($('#history-vendors'), vendorGroups(entries, entries), view.historyVendor);
  const shown = entries.filter((e) => inVendor(e.vendors, vendor)).map((e) => e.order);
  $('#history-heading').textContent = orders.length ? `${vendorLabel(vendor)} · ${plural(shown.length, 'order')}` : '';
  if (!orders.length) {
    list.innerHTML = emptyState('No orders yet', 'Orders you place from the Selected tab show up here.');
    return;
  }
  list.innerHTML = shown.map((o) => {
    const units = o.lines.reduce((s, l) => s + l.qty, 0);
    const oos = o.lines.filter((l) => l.outOfStock).length;
    return `<li class="order" data-id="${esc(o.id)}">
      <details${openOrders.has(o.id) ? ' open' : ''}>
        <summary>
          <span class="row-title">${esc(o.orderNo)}</span>
          <span class="row-sub">${esc(fmtDate(o.createdAt))} · ${plural(o.lines.length, 'item')} · ${plural(units, 'unit')}${oos ? ` · ${fmtQty(oos)} out of stock` : ''}</span>
        </summary>
        <ul class="order-lines">
          ${o.lines.map((l, n) => `<li data-line="${n}"${l.outOfStock ? ' class="out-of-stock"' : ''}>
            <span>${esc(l.name1)}${l.name2 || l.size ? ` <small>${joinDot([l.name2, l.size])}</small>` : ''}
              ${l.code || l.brand ? `<br><small>${joinDot([l.code, l.brand])}</small>` : ''}</span>
            <span class="line-end">
              <span class="line-qty">${fmtQty(l.qty)}${l.orderUnit ? ' × ' + esc(l.orderUnit) : ''}</span>
              <label class="oos"><input type="checkbox" data-action="line-oos"${l.outOfStock ? ' checked' : ''}>Out of stock</label>
            </span>
          </li>`).join('')}
        </ul>
        <div class="order-actions">
          <button class="btn danger" data-action="delete-order">Delete</button>
          <span class="spacer"></span>
          <button class="btn" data-action="copy-order">Copy</button>
          <button class="btn" data-action="export-order">Export</button>
          <button class="btn" data-action="reorder">Reorder</button>
        </div>
      </details>
    </li>`;
  }).join('');
}

// ---------- Vendors tab ----------

// Left: every vendor (with saved details, or only named on items/orders). Right: the chosen
// vendor's details as an editable form. view.vendorKey is the lower-cased name, or NEW_KEY.
const NEW_KEY = '\uE000new';
const vendorForm = $('#vendor-form');
let vendorFormKey = null; // which vendor the form holds
let vendorDirty = false;  // unsaved edits in the form

// [{ key, name, record, count }] sorted by name; count = items under that vendor.
function vendorEntries() {
  const { items, orders, vendors } = store.getState();
  const byKey = new Map();
  const add = (name, record) => {
    const key = name.toLowerCase();
    if (!byKey.has(key)) byKey.set(key, { key, name, record: null, count: 0 });
    if (record) Object.assign(byKey.get(key), { name, record });
  };
  vendors.forEach((v) => add(v.name, v));
  items.forEach((i) => i.vendor && add(i.vendor));
  orders.forEach((o) => o.vendor && add(o.vendor));
  items.forEach((i) => { if (i.vendor) byKey.get(i.vendor.toLowerCase()).count++; });
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function fillVendorForm(entry) {
  for (const f of store.VENDOR_FIELDS) vendorForm.elements[f].value = entry?.record?.[f] ?? '';
  if (entry && !entry.record) vendorForm.elements.name.value = entry.name;
  vendorFormKey = view.vendorKey;
  vendorDirty = false;
  loadVendorPhotos(entry?.record);
}

// ---------- Vendor photos (VENDOR_PHOTO_COUNT slots in the form; applied on Save) ----------

const vendorPhotoEls = [...document.querySelectorAll('#vendor-photos .vendor-photo')];
const emptySlot = () => ({ blob: null, removed: false, tempUrl: null, url: null });
let vendorPhotos = vendorPhotoEls.map(emptySlot); // staged changes + what each slot shows
let vendorPhotoLoad = 0; // ignores loads finishing after the form moved on
let vendorPhotoSlot = 0; // slot the file picker is for

function showVendorPhoto(n, url) {
  const el = vendorPhotoEls[n];
  const img = el.querySelector('img');
  vendorPhotos[n].url = url;
  img.hidden = !url;
  if (url) img.src = url; else img.removeAttribute('src');
  el.querySelector('span').hidden = !!url;
  el.querySelector('[data-photo="remove"]').hidden = !url;
}

function resetVendorPhoto(n) {
  if (vendorPhotos[n].tempUrl) URL.revokeObjectURL(vendorPhotos[n].tempUrl);
  vendorPhotos[n] = emptySlot();
  showVendorPhoto(n, null);
}

function loadVendorPhotos(record) {
  const token = ++vendorPhotoLoad;
  vendorPhotos.forEach((_, n) => {
    resetVendorPhoto(n);
    const stamp = record?.imgs[n];
    if (!stamp) return;
    const key = store.vendorImageKey(record.id, n);
    const hit = images.cachedUrl(key, stamp);
    if (hit) return showVendorPhoto(n, hit);
    images.imageUrl(key, stamp).then((url) => {
      if (url && token === vendorPhotoLoad) showVendorPhoto(n, url);
    });
  });
}

const vendorPhotoInput = $('#vendor-photo-input');
const vendorCameraInput = $('#vendor-camera-input');

$('#vendor-photos').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-photo]');
  if (!btn) return;
  const n = vendorPhotoEls.indexOf(btn.closest('.vendor-photo'));
  const action = btn.dataset.photo;
  if (action === 'view' && vendorPhotos[n].url) {
    const name = vendorForm.elements.name.value.trim() || 'vendor';
    return showLightbox(vendorPhotos[n].url, `${safeFileName(name)}-${n + 1}.jpg`);
  }
  if (action === 'remove') {
    resetVendorPhoto(n);
    vendorPhotos[n].removed = true;
    vendorDirty = true;
    return;
  }
  vendorPhotoSlot = n;
  (action === 'camera' ? vendorCameraInput : vendorPhotoInput).click();
});

async function onVendorPhotoPicked(input) {
  const n = vendorPhotoSlot;
  const blob = await readPickedImage(input);
  if (!blob) return;
  resetVendorPhoto(n);
  vendorPhotos[n].blob = blob;
  vendorPhotos[n].tempUrl = URL.createObjectURL(blob);
  showVendorPhoto(n, vendorPhotos[n].tempUrl);
  vendorDirty = true;
}
vendorPhotoInput.addEventListener('change', () => onVendorPhotoPicked(vendorPhotoInput));
vendorCameraInput.addEventListener('change', () => onVendorPhotoPicked(vendorCameraInput));

// Stores/deletes the staged blobs of a saved vendor, then records the new stamps.
async function saveVendorPhotos(vendor, staged) {
  const imgs = [...vendor.imgs];
  try {
    for (const [n, p] of staged.entries()) {
      const key = store.vendorImageKey(vendor.id, n);
      if (p.blob) {
        await images.putImage(key, p.blob);
        imgs[n] = images.newStamp();
      } else if (p.removed && imgs[n]) {
        await images.deleteImage(key);
        imgs[n] = '';
      }
    }
  } catch (err) {
    alert(`Could not save the photos (${err?.message || err}). Storage may be full.`);
  }
  if (imgs.some((v, n) => v !== vendor.imgs[n])) store.setVendorImages(vendor.id, imgs);
}

function renderVendors() {
  const entries = vendorEntries();
  if (!entries.some((e) => e.key === view.vendorKey) && view.vendorKey !== NEW_KEY) {
    view.vendorKey = entries[0]?.key ?? NEW_KEY;
  }
  const entry = entries.find((e) => e.key === view.vendorKey);
  const pane = $('#vendor-pane');
  pane.innerHTML = (entry ? '' : '<option value="">New vendor</option>') + entries.map((e) =>
    `<option value="${esc(e.key)}">${esc(e.name)} (${fmtQty(e.count)})${e.record ? '' : ' – no details'}</option>`).join('');
  pane.value = entry ? entry.key : '';

  $('#vendor-heading').textContent = !entry ? 'New vendor'
    : `${entry.name} · ${plural(entry.count, 'item')}${entry.record ? '' : ' · no details saved yet'}`;
  $('#btn-delete-vendor').hidden = !entry;
  $('#btn-vendor-items').hidden = !entry?.count;
  // Keep what's being typed; otherwise show the latest saved details (e.g. after an import).
  if (vendorFormKey !== view.vendorKey || !vendorDirty) fillVendorForm(entry);
}

const confirmDiscardVendor = () =>
  !vendorDirty || confirm('Discard unsaved changes to this vendor?');

function selectVendor(key) {
  if (key === view.vendorKey) return true;
  if (!confirmDiscardVendor()) return false;
  view.vendorKey = key;
  vendorDirty = false;
  renderVendors();
  return true;
}

vendorForm.addEventListener('input', () => { vendorDirty = true; });

$('#vendor-pane').addEventListener('change', (e) => {
  const key = e.target.value;
  if (key && selectVendor(key)) window.scrollTo(0, 0);
  else renderVendors(); // refused (unsaved edits): show the current vendor again
});

vendorForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const entry = vendorEntries().find((x) => x.key === vendorFormKey);
  const values = { id: entry?.record?.id, imgs: entry?.record?.imgs ?? [] };
  for (const f of store.VENDOR_FIELDS) values[f] = vendorForm.elements[f].value;
  const renamed = entry && entry.name !== values.name.trim() && entry.count;
  if (renamed && !confirm(`Rename “${entry.name}” to “${values.name.trim()}” on its ${plural(entry.count, 'item')} and orders too?`)) return;
  // Taken first: saving re-renders, which may refill the form and reset the staged photos.
  const staged = vendorPhotos.map(({ blob, removed }) => ({ blob, removed }));
  const result = store.saveVendor(values, entry?.name);
  if (result.error) {
    alert(result.error);
    return vendorForm.elements.name.focus();
  }
  vendorDirty = false;
  view.vendorKey = result.vendor.name.toLowerCase();
  vendorFormKey = null; // refill from the saved record
  render();
  toast(`Saved ${result.vendor.name}`);
  await saveVendorPhotos(result.vendor, staged);
});

$('#btn-revert-vendor').addEventListener('click', () => {
  vendorDirty = false;
  vendorFormKey = null;
  renderVendors();
});

// ---------- Delete a vendor (Vendor tab only) ----------

const vendorDeleteDialog = $('#vendor-delete-dialog');
const vendorDeleteForm = $('#vendor-delete-form');
let deletingVendor = ''; // name of the vendor the dialog is for

// Ticks every part the vendor has; parts it doesn't have are hidden.
$('#btn-delete-vendor').addEventListener('click', () => {
  const entry = vendorEntries().find((x) => x.key === view.vendorKey);
  if (!entry) return;
  const { orders } = store.getState();
  const orderCount = orders.filter((o) => o.vendor.toLowerCase() === entry.key).length;
  const f = vendorDeleteForm.elements;
  deletingVendor = entry.name;
  $('#vendor-delete-name').textContent = entry.name;
  $('#vendor-delete-items').textContent = `Inventory items (${entry.count})`;
  $('#vendor-delete-orders').textContent = `Order history (${plural(orderCount, 'order')})`;
  for (const [name, has] of [['details', !!entry.record], ['items', entry.count > 0], ['orders', orderCount > 0]]) {
    f[name].checked = has;
    f[name].closest('label').hidden = !has;
  }
  vendorDeleteDialog.showModal();
});

$('#btn-cancel-vendor-delete').addEventListener('click', () => vendorDeleteDialog.close());

vendorDeleteForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = vendorDeleteForm.elements;
  const opts = { details: f.details.checked, items: f.items.checked, orders: f.orders.checked };
  if (!opts.details && !opts.items && !opts.orders) return alert('Tick what to delete.');
  const what = [opts.details && 'details', opts.items && 'inventory items', opts.orders && 'order history']
    .filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1');
  if (!confirm(`Delete the ${what} of “${deletingVendor}”? This cannot be undone.`)) return;
  vendorDirty = false;
  const gone = store.deleteVendorData(deletingVendor, opts);
  gone.forEach((id) => images.deleteImage(id).catch(() => {}));
  vendorDeleteDialog.close();
  toast(`Deleted ${deletingVendor}'s ${what}`);
});

$('#btn-vendor-items').addEventListener('click', () => {
  const entry = vendorEntries().find((x) => x.key === view.vendorKey);
  const vendor = entry && store.getState().items.find((i) => i.vendor.toLowerCase() === entry.key)?.vendor;
  if (!vendor) return;
  view.inventoryVendor = vendor;
  render();
  showTab('inventory');
});

function render() {
  renderInventory();
  renderSelected();
  renderHistory();
  renderVendors();
  renderOptions();
  loadThumbs();
}

// ---------- Toast ----------

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2500);
}

// ---------- Clipboard ----------

// navigator.clipboard needs a secure context (HTTPS/localhost); fall back to execCommand on LAN HTTP.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = Object.assign(document.createElement('textarea'), { value: text, readOnly: true });
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, text.length); // iOS
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* unsupported */ }
    ta.remove();
    return ok;
  }
}

// ---------- Item add/edit dialog ----------

const itemDialog = $('#item-dialog');
const itemForm = $('#item-form');
let editingId = null;

// Photo changes in the dialog are only applied on Save.
const photoInput = $('#photo-input');
const photoImg = $('#photo-preview img');
let photo = { blob: null, removed: false, tempUrl: null };

function showPhoto(url) {
  photoImg.hidden = !url;
  if (url) photoImg.src = url; else photoImg.removeAttribute('src');
  $('#photo-preview span').hidden = !!url;
  $('#btn-photo-remove').hidden = !url;
}

function resetPhoto() {
  if (photo.tempUrl) URL.revokeObjectURL(photo.tempUrl);
  photo = { blob: null, removed: false, tempUrl: null };
}

// Brand, Category, Order Unit and Vendor are picked from lists: the first three from the
// editable lists (⋯ → Edit lists), Vendor from the Vendor tab. "Add new…" extends the list.
const ADD_NEW = '\uE000add';
const CHOICE_LABELS = { brand: 'Brand', category: 'Category', orderUnit: 'Order Unit', vendor: 'vendor name' };
const choices = (field) => (field === 'vendor' ? vendorEntries().map((e) => e.name) : store.getState().options[field]);

// Selects value (matched case-insensitively). A value not in the list is kept as an extra
// option, so saving the item doesn't lose it.
function fillChoice(sel, field, value) {
  const list = choices(field);
  const match = list.find((v) => v.toLowerCase() === value.toLowerCase());
  const opt = (v, label = v) => `<option value="${esc(v)}">${esc(label)}</option>`;
  sel.innerHTML = opt('', field === 'vendor' ? 'No vendor' : '—') +
    list.map((v) => opt(v)).join('') +
    (value && !match ? opt(value, `${value} (${field === 'vendor' ? 'new' : 'not in list'})`) : '') +
    opt(ADD_NEW, field === 'vendor' ? 'New vendor…' : 'Add new…');
  sel.value = match ?? value;
  sel.dataset.prev = sel.value;
}

itemForm.addEventListener('change', (e) => {
  const sel = e.target;
  if (sel.tagName !== 'SELECT') return;
  if (sel.value !== ADD_NEW) return void (sel.dataset.prev = sel.value);
  const name = prompt(`New ${CHOICE_LABELS[sel.name]}`)?.trim();
  // A new vendor shows up in the Vendor tab once an item uses it.
  const value = !name ? sel.dataset.prev : sel.name === 'vendor' ? name : store.addOption(sel.name, name);
  fillChoice(sel, sel.name, value);
});

async function openItemDialog(id) {
  const item = id ? store.getItem(id) : null;
  editingId = item?.id ?? null;
  $('#item-dialog-title').textContent = item ? 'Edit Item' : 'Add Item';
  $('#btn-delete-item').hidden = !item;
  $('#btn-copy-item').hidden = !item;
  $('#btn-copy-new').hidden = !item;
  const v = view.inventoryVendor;
  const defaults = { orderUnit: store.DEFAULT_ORDER_UNIT, vendor: v !== ALL && v !== NONE ? v : '' };
  for (const field of store.ITEM_FIELDS) {
    const el = itemForm.elements[field];
    const value = item ? item[field] : defaults[field] ?? '';
    if (el.tagName === 'SELECT') fillChoice(el, field, value); else el.value = value;
  }
  itemForm.elements.noMore.checked = !!item?.noMore;
  itemForm.elements.code.placeholder = item ? '' : `Auto: ${store.peekNextCode()}`;
  resetPhoto();
  showPhoto(null);
  itemDialog.showModal();
  if (item?.img) showPhoto(await images.imageUrl(item.id, item.img));
}

$('#btn-scan-barcode').addEventListener('click', async () => {
  const code = await scanBarcode();
  if (code) itemForm.elements.barcode.value = code;
});

// Inventory search by barcode: shows the matching items, or offers to add a new one.
$('#btn-scan').addEventListener('click', async () => {
  const code = await scanBarcode();
  if (!code) return;
  const known = store.getState().items.some((i) => i.barcode.toLowerCase() === code.toLowerCase());
  if (known) {
    $('#search').value = code;
    view.inventoryVendor = ALL;
    renderInventory();
    loadThumbs();
  } else if (confirm(`No item has barcode ${code}.\nAdd a new item with it?`)) {
    await openItemDialog(null);
    itemForm.elements.barcode.value = code;
  }
});

// "Take photo" uses an input with capture="environment", which opens the camera directly on
// phones/iPads; "Choose photo" (and tapping the preview) opens the photo library/files.
const cameraInput = $('#camera-input');
$('#photo-preview').addEventListener('click', () => photoInput.click());
$('#btn-photo-library').addEventListener('click', () => photoInput.click());
$('#btn-photo-camera').addEventListener('click', () => cameraInput.click());

// The picked file, downscaled; null if none was picked or it isn't an image.
async function readPickedImage(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return null;
  try {
    return await images.resizeImage(file);
  } catch {
    alert('That file could not be read as an image.');
    return null;
  }
}

async function onPhotoPicked(input) {
  const blob = await readPickedImage(input);
  if (!blob) return;
  resetPhoto();
  photo.blob = blob;
  photo.tempUrl = URL.createObjectURL(blob);
  showPhoto(photo.tempUrl);
}
photoInput.addEventListener('change', () => onPhotoPicked(photoInput));
cameraInput.addEventListener('change', () => onPhotoPicked(cameraInput));

$('#btn-photo-remove').addEventListener('click', () => {
  resetPhoto();
  photo.removed = true;
  showPhoto(null);
});

itemDialog.addEventListener('close', resetPhoto);

itemForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = itemForm.elements;
  const id = editingId ?? store.uid();
  const values = { id, img: store.getItem(id)?.img ?? '' };
  for (const field of store.ITEM_FIELDS) values[field] = f[field].value;
  values.noMore = f.noMore.checked;
  const dup = values.code && store.findDuplicate(values.code, values.vendor, id);
  if (dup) {
    alert(`${dup.vendor ? `Vendor “${dup.vendor}”` : 'The “No vendor” list'} already has an item with ID ${dup.code} (“${dup.name1}”).`);
    return f.vendor.focus();
  }
  try {
    if (photo.blob) {
      await images.putImage(id, photo.blob);
      values.img = images.newStamp();
    } else if (photo.removed && values.img) {
      await images.deleteImage(id);
      values.img = '';
    }
  } catch (err) {
    alert(`Could not save the photo (${err?.message || err}). Storage may be full.`);
    return;
  }
  const saved = store.saveItem(values);
  itemDialog.close();
  toast(`${editingId ? 'Updated' : 'Added'} ${saved.code} “${saved.name1}”`);
});

$('#btn-cancel-item').addEventListener('click', () => itemDialog.close());

$('#btn-delete-item').addEventListener('click', () => {
  const item = store.getItem(editingId);
  if (item && confirm(`Delete “${item.name1}”? Past orders keep their copy of it.`)) {
    store.deleteItem(item.id);
    images.deleteImage(item.id).catch(() => {});
    itemDialog.close();
    toast('Item deleted');
  }
});

// "Copy as new": turns the open dialog into an unsaved new item with the same fields and
// photo, but a fresh ID (assigned on Save) and no barcode.
$('#btn-copy-new').addEventListener('click', async () => {
  const item = store.getItem(editingId);
  if (!item) return;
  if (!photo.blob && !photo.removed && item.img) {
    try {
      const blob = await images.getImage(item.id);
      if (blob) {
        photo.blob = blob;
        photo.tempUrl = URL.createObjectURL(blob);
      }
    } catch { /* the copy just starts without a photo */ }
  }
  editingId = null;
  const f = itemForm.elements;
  f.code.value = '';
  f.code.placeholder = `Auto: ${store.peekNextCode()}`;
  f.barcode.value = '';
  $('#item-dialog-title').textContent = 'New Item (copy)';
  for (const sel of ['#btn-delete-item', '#btn-copy-item', '#btn-copy-new']) $(sel).hidden = true;
  showPhoto(photo.tempUrl);
  itemForm.scrollIntoView({ block: 'start' });
  toast('Copied as a new item. Tap Save to keep it.');
});

// ---------- Copy item to another vendor ----------

const copyDialog = $('#copy-dialog');
const copyForm = $('#copy-form');

async function copyPhoto(fromId, toId) {
  const blob = await images.getImage(fromId);
  if (!blob) return;
  await images.putImage(toId, blob);
  store.setImageStamps({ [toId]: images.newStamp() });
}

$('#btn-copy-item').addEventListener('click', () => {
  const item = store.getItem(editingId);
  if (!item) return;
  const { items } = store.getState();
  const taken = new Set(items.filter((i) => i.code === item.code).map((i) => i.vendor.toLowerCase()));
  $('#copy-vendor-list').innerHTML = datalist(knownVendors().filter((v) => !taken.has(v.toLowerCase())));
  $('#copy-summary').innerHTML = `<span class="row-id">${esc(item.code)}</span>${esc(item.name1)}` +
    (item.vendor ? ` — now under ${esc(item.vendor)}` : '');
  copyForm.elements.vendor.value = '';
  copyDialog.showModal();
});

$('#btn-cancel-copy').addEventListener('click', () => copyDialog.close());

copyForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const vendor = copyForm.elements.vendor.value.trim();
  const item = store.getItem(editingId);
  if (!vendor || !item) return;
  const copy = store.copyItemToVendor(item.id, vendor);
  if (!copy) return alert(`“${vendor}” already has an item with ID ${item.code}.`);
  copyDialog.close();
  itemDialog.close();
  if (item.img) await copyPhoto(item.id, copy.id).catch(() => toast('Copied, but the photo could not be copied'));
  view.inventoryVendor = copy.vendor;
  render();
  toast(`Copied ${copy.code} “${copy.name1}” to ${copy.vendor}`);
});

// ---------- Edit lists (Brand, Category, Order Unit) ----------

const optionsDialog = $('#options-dialog');
const optionsField = $('#options-field');
const optionInput = $('#option-new');

function renderOptions() {
  if (!optionsDialog.open) return;
  const field = optionsField.value;
  $('#options-list').innerHTML = store.getState().options[field].map((v) => `
    <li data-value="${esc(v)}">
      <span class="option-name">${esc(v)}</span>
      <small>${plural(store.optionUsage(field, v), 'item')}</small>
      <button type="button" class="btn small" data-option="rename">Rename</button>
      <button type="button" class="btn small danger" data-option="delete">Delete</button>
    </li>`).join('') || '<li class="empty">No entries yet</li>';
}

optionsField.addEventListener('change', renderOptions);
$('#btn-close-options').addEventListener('click', () => optionsDialog.close());

$('#options-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const field = optionsField.value;
  const value = optionInput.value.trim();
  if (!value) return optionInput.focus();
  const exists = store.getState().options[field].some((o) => o.toLowerCase() === value.toLowerCase());
  store.addOption(field, value);
  if (exists) toast(`“${value}” is already in the list`);
  optionInput.value = '';
  renderOptions();
});

$('#options-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-option]');
  if (!btn) return;
  const field = optionsField.value;
  const list = optionsField.selectedOptions[0].text;
  const value = btn.closest('[data-value]').dataset.value;
  const n = store.optionUsage(field, value);
  if (btn.dataset.option === 'delete') {
    const note = n ? `\nThe ${plural(n, 'item')} using it keep it.` : '';
    if (confirm(`Delete “${value}” from the ${list} list?${note}`)) store.deleteOption(field, value);
    return;
  }
  const name = prompt(`Rename “${value}”${n ? ` (also on its ${plural(n, 'item')})` : ''}`, value)?.trim();
  if (!name || name === value) return;
  const other = store.getState().options[field].find((o) =>
    o.toLowerCase() === name.toLowerCase() && o.toLowerCase() !== value.toLowerCase());
  if (other && !confirm(`“${other}” is already in the list. Merge “${value}” into it?`)) return;
  const result = store.renameOption(field, value, name);
  if (result.error) alert(result.error);
});

// ---------- Full-size photo ----------

const imageDialog = $('#image-dialog');
let viewing = null; // { url, fileName } shown in the lightbox

function showLightbox(url, fileName) {
  viewing = { url, fileName };
  imageDialog.querySelector('img').src = url;
  imageDialog.showModal();
}

async function viewImage(id) {
  const item = store.getItem(id);
  const url = item?.img && await images.imageUrl(item.id, item.img);
  if (url) showLightbox(url, `${safeFileName(item.code || item.name1)}.jpg`);
}

imageDialog.addEventListener('click', (e) => {
  if (e.target === imageDialog || e.target.tagName === 'IMG') imageDialog.close();
});
$('#btn-close-photo').addEventListener('click', () => imageDialog.close());
$('#btn-save-photo').addEventListener('click', async () => {
  if (!viewing) return;
  const blob = await fetch(viewing.url).then((r) => r.blob()).catch(() => null);
  if (blob) saveFile(viewing.fileName, blob);
});

// ---------- Place order dialog ----------

// Each selected line gets a vendor (default: the item's own). Lines are grouped into one
// order per vendor.
const orderDialog = $('#order-dialog');
const orderForm = $('#order-form');
const vendorAll = $('#order-vendor-all');
const NEW_VENDOR = '\uE000new';
let orderVendors = []; // every known vendor, plus any typed in this dialog

const vendorOptions = (own, value) => {
  const opt = (v) => `<option value="${esc(v)}"${v === value ? ' selected' : ''}>${esc(v)}</option>`;
  const others = orderVendors.filter((v) => !own.includes(v));
  return (value ? '' : '<option value="" selected disabled>Choose vendor…</option>') +
    own.map(opt).join('') +
    (others.length ? `<optgroup label="${own.length ? 'Other vendors' : 'Vendors'}">${others.map(opt).join('')}</optgroup>` : '') +
    `<option value="${NEW_VENDOR}">New vendor…</option>`;
};

const lineSelects = () => [...orderDialog.querySelectorAll('#order-lines select')];

function setLineVendor(sel, vendor) {
  const item = store.getItem(sel.closest('[data-id]').dataset.id);
  sel.innerHTML = vendorOptions(itemVendors(item), vendor);
  sel.dataset.prev = vendor;
}

function askNewVendor() {
  const name = prompt('New vendor name')?.trim();
  if (name && !orderVendors.includes(name)) orderVendors = uniqueSorted([...orderVendors, name]);
  return name || '';
}

function updateOrderPreview() {
  vendorAll.innerHTML = '<option value="" selected>Choose…</option>' +
    orderVendors.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('') +
    `<option value="${NEW_VENDOR}">New vendor…</option>`;
  const counts = new Map();
  let unassigned = 0;
  for (const sel of lineSelects()) {
    if (sel.value) counts.set(sel.value, (counts.get(sel.value) || 0) + 1); else unassigned++;
  }
  const vendors = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  const nos = store.previewOrderNos(vendors);
  $('#order-preview').innerHTML = vendors.map((v, i) =>
    `<li><strong>${esc(nos[i])}</strong><span>${plural(counts.get(v), 'item')}</span></li>`).join('') +
    (unassigned ? `<li class="warn">${plural(unassigned, 'item')} without a vendor</li>` : '');
}

$('#btn-place-order').addEventListener('click', () => {
  const rows = selectedRows();
  if (!rows.length) return;
  orderVendors = knownVendors();
  $('#order-summary').textContent = selectionSummary(rows);
  $('#order-lines').innerHTML = rows.map(({ item, qty }) => `
    <li data-id="${esc(item.id)}">
      <span class="assign-item">${item.code ? `<span class="row-id">${esc(item.code)}</span>` : ''}${esc(item.name1)}
        <small>Qty ${fmtQty(qty)}${item.orderUnit ? ' × ' + esc(item.orderUnit) : ''}</small></span>
      <select aria-label="Vendor for ${esc(item.name1)}"></select>
    </li>`).join('');
  for (const sel of lineSelects()) setLineVendor(sel, store.getItem(sel.closest('[data-id]').dataset.id).vendor);
  updateOrderPreview();
  orderDialog.showModal();
});

orderForm.addEventListener('change', (e) => {
  const sel = e.target;
  if (sel === vendorAll) {
    const v = sel.value === NEW_VENDOR ? askNewVendor() : sel.value;
    if (v) lineSelects().forEach((s) => setLineVendor(s, v));
  } else if (sel.matches('#order-lines select')) {
    if (sel.value === NEW_VENDOR) {
      const v = askNewVendor();
      setLineVendor(sel, v || sel.dataset.prev);
    } else {
      sel.dataset.prev = sel.value;
    }
  }
  updateOrderPreview();
});

$('#btn-cancel-order').addEventListener('click', () => orderDialog.close());

orderForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const missing = lineSelects().find((s) => !s.value);
  if (missing) {
    toast('Choose a vendor for every item');
    return missing.focus();
  }
  const vendorByItem = Object.fromEntries(lineSelects().map((s) => [s.closest('[data-id]').dataset.id, s.value]));
  const orders = store.placeOrder(vendorByItem);
  orderDialog.close();
  if (orders.length) {
    view.historyVendor = orders.length === 1 ? orders[0].vendor : ALL;
    toast(orders.length === 1 ? `Order ${orders[0].orderNo} recorded` : `${orders.length} orders recorded`);
    render();
    showTab('history');
  }
});

// ---------- List interactions ----------

function onListClick(e) {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const id = btn.closest('[data-id]')?.dataset.id;
  const current = store.getState().selected[id] || 0;
  // Dropping a quantity to 0 removes the item from Selected, so ask first.
  const confirmZero = () => {
    const name = store.getItem(id)?.name1 || 'this item';
    return confirm(`Set the quantity of “${name}” to 0? It will be removed from Selected.`);
  };

  switch (btn.dataset.action) {
    case 'inc':
      store.setSelectedQty(id, current + 1);
      break;
    case 'dec':
      if (current - 1 <= 0 && !confirmZero()) break;
      store.setSelectedQty(id, current - 1);
      break;
    case 'set-qty': {
      const input = prompt('Quantity', current);
      if (input === null) break;
      const n = Number(input);
      if (Number.isFinite(n) && n >= 0) {
        if (n === 0 && current > 0 && !confirmZero()) break;
        store.setSelectedQty(id, n);
      } else alert('Please enter a number of 0 or more.');
      break;
    }
    case 'edit':
      openItemDialog(id);
      break;
    case 'view-image':
      viewImage(id);
      break;
    case 'reorder': {
      const missing = store.reorder(id);
      toast(missing ? `Added to Selected (${missing} item(s) no longer exist)` : 'Added to Selected');
      break;
    }
    case 'export-order': {
      const order = store.getState().orders.find((o) => o.id === id);
      if (order) saveFile(`${safeFileName(order.orderNo)}.csv`, ordersCsv([order]));
      break;
    }
    case 'copy-order': {
      const order = store.getState().orders.find((o) => o.id === id);
      if (order) copyText(order.lines.map((l) => [l.name1, fmtQty(l.qty), l.orderUnit].filter(Boolean).join(' ')).join('\n'))
        .then((ok) => toast(ok ? `Copied ${plural(order.lines.length, 'line')}` : 'Could not copy'));
      break;
    }
    case 'line-oos':
      store.setLineOutOfStock(id, Number(btn.closest('[data-line]').dataset.line), btn.checked);
      break;
    case 'delete-order':
      if (confirm('Delete this order from history?')) store.deleteOrder(id);
      break;
  }
}

['#inventory-list', '#selected-list', '#history-list'].forEach((sel) =>
  $(sel).addEventListener('click', onListClick));

[['#inventory-vendors', 'inventoryVendor'], ['#history-vendors', 'historyVendor']].forEach(([sel, key]) =>
  $(sel).addEventListener('change', (e) => {
    view[key] = e.target.value;
    render();
    window.scrollTo(0, 0);
  }));

$('#btn-clear-selected').addEventListener('click', () => {
  if (confirm('Clear all selected items?')) store.clearSelected();
});

// ---------- Menu: CSV import/export, reset ----------

const menuDialog = $('#menu-dialog');
const csvInput = $('#csv-input');
const vendorCsvInput = $('#vendor-csv-input');
const ordersCsvInput = $('#orders-csv-input');
const photosBulkInput = $('#photos-bulk-input');


// Excel needs the BOM to read UTF-8 correctly.
const csvBlob = (text) => new Blob(['\uFEFF' + text], { type: 'text/csv' });

// Local time as "YYYY-MM-DD HH:MM", which Excel recognises as a date.
const pad2 = (n) => String(n).padStart(2, '0');
const localDay = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const csvDate = (iso) => {
  const d = new Date(iso);
  return `${localDay(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const today = () => localDay(new Date()); // for export file names

const ordersCsv = (orders) => csvBlob(toCSV(
  ['Order No', 'Vendor', 'Date', 'ID', 'Brand', 'Name1', 'Name2', 'Size', 'Qty', 'Order Unit', 'Out of Stock'],
  orders.flatMap((o) => o.lines.map((l) => [
    o.orderNo, o.vendor, csvDate(o.createdAt), l.code, l.brand, l.name1, l.name2, l.size,
    l.qty, l.orderUnit, l.outOfStock ? 'Yes' : '',
  ]))));

const safeFileName = (s) => s.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'photo';

async function saveFile(filename, blob) {
  const file = new File([blob], filename, { type: blob.type });
  // On phones the share sheet ("Save to Files", Drive, email...) is more reliable than a download.
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const menuActions = {
  import: () => csvInput.click(),
  'import-photos': () => {
    if (!store.getState().items.length && !vendorEntries().length) return toast('Add or import items first');
    photosBulkInput.click();
  },
  'export-inventory': () => {
    const { items } = store.getState();
    if (!items.length) return toast('No inventory to export');
    saveFile(`inventory-${today()}.csv`, csvBlob(toCSV(
      [...store.ITEM_FIELDS.map((f) => store.FIELD_LABELS[f]), store.NO_MORE_LABEL],
      items.map((i) => [...store.ITEM_FIELDS.map((f) => i[f]), i.noMore ? 'Yes' : 'No']))));
  },
  // One ZIP of all photos named <ID>.jpg, so it can be re-imported with "Import photos".
  // Copies of an item under other vendors share its ID, so only the first photo per ID is kept.
  'export-photos': async () => {
    const { items, vendors } = store.getState();
    const withPhotos = items.filter((i) => i.img);
    const vendorSlots = vendors.flatMap((v) => v.imgs.map((stamp, n) => ({ v, n, stamp }))).filter((s) => s.stamp);
    if (!withPhotos.length && !vendorSlots.length) return toast('No photos to export');
    toast(`Preparing ${withPhotos.length + vendorSlots.length} photo(s)…`);
    const used = new Set();
    const files = [];
    for (const item of withPhotos) {
      const blob = await images.getImage(item.id).catch(() => null);
      if (!blob) continue;
      const base = safeFileName(item.code || item.name1);
      if (item.code && used.has(`${base}.jpg`.toLowerCase())) continue;
      let name = `${base}.jpg`;
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}_${n}.jpg`;
      used.add(name.toLowerCase());
      files.push({ name, blob });
    }
    // Vendor photos go in a "vendors/" folder as <Vendor Name>-<slot>.jpg, so they don't get
    // mistaken for item photos by bulk import.
    for (const { v, n } of vendorSlots) {
      const blob = await images.getImage(store.vendorImageKey(v.id, n)).catch(() => null);
      if (!blob) continue;
      const base = `vendors/${safeFileName(v.name)}-${n + 1}`;
      let name = `${base}.jpg`;
      for (let k = 2; used.has(name.toLowerCase()); k++) name = `${base}_${k}.jpg`;
      used.add(name.toLowerCase());
      files.push({ name, blob });
    }
    if (!files.length) return toast('No photos to export');
    saveFile(`photos-${today()}.zip`, await makeZip(files));
  },
  'export-orders': () => {
    const { orders } = store.getState();
    if (!orders.length) return toast('No orders to export');
    saveFile(`orders-${today()}.csv`, ordersCsv(orders));
  },
  options: () => {
    optionInput.value = '';
    optionsDialog.showModal();
    renderOptions();
  },
  'import-vendors': () => vendorCsvInput.click(),
  'import-orders': () => ordersCsvInput.click(),
  'export-vendors': () => {
    // Every vendor in the Vendor tab, including those only named on items/orders (no details yet).
    const entries = vendorEntries();
    if (!entries.length) return toast('No vendors to export');
    saveFile(`vendors-${today()}.csv`, csvBlob(toCSV(
      store.VENDOR_FIELDS.map((f) => store.VENDOR_LABELS[f]),
      entries.map((e) => store.VENDOR_FIELDS.map((f) => (f === 'name' ? e.name : e.record?.[f] ?? ''))))));
  },
  storage: async () => {
    const persisted = await requestPersistentStorage();
    const est = await navigator.storage?.estimate?.().catch(() => null);
    const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
    const lines = [
      persisted
        ? '✓ Persistent storage is on: the browser will not clear this data to free up space.'
        : '✗ Persistent storage was not granted, so the browser may clear this data when space runs low or the app goes unused.',
      isInstalled()
        ? '✓ Running from the Home Screen.'
        : '✗ Not running from the Home Screen. In Safari, tap Share → Add to Home Screen and open it from there: Safari deletes data of websites that aren\'t used for 7 days, but not of Home Screen apps.',
    ];
    if (est?.usage != null) lines.push(`Using ${mb(est.usage)}${est.quota ? ` of ${mb(est.quota)}` : ''}.`);
    lines.push('Tip: export inventory, photos, order history and vendors now and then as a backup.');
    alert(lines.join('\n\n'));
  },
  reset: () => {
    if (confirm('Erase ALL inventory, selections, order history and vendors on this device? This cannot be undone.')) {
      store.resetAll();
      images.clearImages().catch(() => {});
      toast('All data erased');
    }
  },
  close: () => {},
};

$('#btn-menu').addEventListener('click', () => menuDialog.showModal());
menuDialog.addEventListener('click', (e) => {
  if (e.target === menuDialog) return menuDialog.close(); // tap on backdrop
  const action = e.target.closest('[data-menu]')?.dataset.menu;
  if (!action) return;
  menuDialog.close();
  menuActions[action]();
});

csvInput.addEventListener('change', async () => {
  const file = csvInput.files[0];
  csvInput.value = '';
  if (!file) return;
  const result = rowsToItems(parseCSV(await file.text()));
  if (result.error) return alert(result.error);
  if (!result.items.length) return alert('No items found in the file.');
  const skippedNote = result.skipped ? `\n${result.skipped} row(s) without Name1 or ID will be skipped.` : '';
  if (!confirm(`Import ${result.items.length} item(s)?\nItems with a matching ID (or Name1, if no ID) are updated; others are added.${skippedNote}`)) return;
  const { added, updated } = store.importItems(result.items);
  toast(`Imported: ${added} added, ${updated} updated`);
});

vendorCsvInput.addEventListener('change', async () => {
  const file = vendorCsvInput.files[0];
  vendorCsvInput.value = '';
  if (!file) return;
  const result = rowsToVendors(parseCSV(await file.text()));
  if (result.error) return alert(result.error);
  if (!result.vendors.length) return alert('No vendors found in the file.');
  const skippedNote = result.skipped ? `\n${result.skipped} row(s) without a Vendor Name will be skipped.` : '';
  if (!confirm(`Import ${result.vendors.length} vendor(s)?\nVendors with a matching name are updated; others are added.${skippedNote}`)) return;
  vendorDirty = false;
  const { added, updated } = store.importVendors(result.vendors);
  toast(`Imported: ${added} added, ${updated} updated`);
});

ordersCsvInput.addEventListener('change', async () => {
  const file = ordersCsvInput.files[0];
  ordersCsvInput.value = '';
  if (!file) return;
  const result = rowsToOrders(parseCSV(await file.text()));
  if (result.error) return alert(result.error);
  if (!result.rows.length) return alert('No order lines found in the file.');
  const count = new Set(result.rows.map((r) => r.orderNo.toLowerCase())).size;
  const skippedNote = result.skipped ? `\n${result.skipped} row(s) without an Order No or Name1/ID will be skipped.` : '';
  if (!confirm(`Import ${plural(count, 'order')} (${plural(result.rows.length, 'line')})?\nOrders whose Order No already exists are replaced; others are added.${skippedNote}`)) return;
  const { added, replaced } = store.importOrders(result.rows);
  view.historyVendor = ALL;
  render();
  showTab('history');
  toast(`Imported: ${added} added, ${replaced} replaced`);
});

// Matches each photo to items by file name: "BOX-S.jpg" → every item with ID BOX-S (all
// vendors), or else Name1 "BOX-S".
photosBulkInput.addEventListener('change', async () => {
  const files = [...photosBulkInput.files];
  photosBulkInput.value = '';
  if (!files.length) return;
  const { items } = store.getState();
  const group = (key) => items.reduce((m, i) => m.set(key(i), [...(m.get(key(i)) || []), i]), new Map());
  const byCode = group((i) => i.code.toLowerCase());
  const byName = group((i) => i.name1.toLowerCase());
  // Vendor photos are exported as <Vendor Name>-<slot>.jpg (name passed through safeFileName).
  const vendorsByFileName = new Map(vendorEntries().map((e) => [safeFileName(e.name).toLowerCase(), e]));
  const vendorImgs = new Map(); // vendor id → imgs (updated slots)
  const stamps = {};
  const unmatched = [];
  toast(`Importing ${files.length} photo(s)…`);
  for (const file of files) {
    const base = file.name.replace(/\.[^.]+$/, '').trim().toLowerCase();
    const matched = byCode.get(base) || byName.get(base);
    if (!matched) {
      const m = base.match(/^(.+)-(\d+)$/);
      const slot = m ? Number(m[2]) - 1 : -1;
      const entry = m && vendorsByFileName.get(m[1].trim());
      if (!entry || slot < 0 || slot >= store.VENDOR_PHOTO_COUNT) { unmatched.push(file.name); continue; }
      try {
        const blob = await images.resizeImage(file);
        // A vendor only named on items/orders gets a details record to hold the photo.
        const record = entry.record || (entry.record = store.saveVendor({ name: entry.name }).vendor);
        if (!record) throw new Error('no record');
        await images.putImage(store.vendorImageKey(record.id, slot), blob);
        const imgs = vendorImgs.get(record.id) || [...record.imgs];
        imgs[slot] = images.newStamp();
        vendorImgs.set(record.id, imgs);
      } catch {
        unmatched.push(file.name);
      }
      continue;
    }
    try {
      const blob = await images.resizeImage(file);
      for (const item of matched) {
        await images.putImage(item.id, blob);
        stamps[item.id] = images.newStamp();
      }
    } catch {
      unmatched.push(file.name);
    }
  }
  store.setImageStamps(stamps);
  for (const [id, imgs] of vendorImgs) store.setVendorImages(id, imgs);
  const done = files.length - unmatched.length;
  if (unmatched.length) {
    const shown = unmatched.slice(0, 10).join('\n');
    const more = unmatched.length > 10 ? `\n…and ${unmatched.length - 10} more` : '';
    alert(`${done} photo(s) added.\n\nThese didn't match any item ID, Name1 or vendor photo name (or couldn't be read):\n${shown}${more}`);
  } else {
    toast(`${done} photo(s) added`);
  }
});

// ---------- Startup ----------

document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
$('#btn-add').addEventListener('click', () => {
  if (currentTab !== 'vendors') return openItemDialog(null);
  if (selectVendor(NEW_KEY)) vendorForm.elements.name.focus();
});
$('#search').addEventListener('input', () => { renderInventory(); loadThumbs(); });
$('#category-filter').addEventListener('change', () => { renderInventory(); loadThumbs(); });

const SORT_KEY = 'inventoryapp.sort'; // per-device convenience only
const sortBy = $('#sort-by');
try { sortBy.value = localStorage.getItem(SORT_KEY) || 'name1'; } catch {}
if (!sortBy.value) sortBy.value = 'name1';
sortBy.addEventListener('change', () => {
  try { localStorage.setItem(SORT_KEY, sortBy.value); } catch {}
  renderInventory();
  loadThumbs();
});

// Items split per vendor by migrate() still need their photo copied.
for (const { from, to } of store.takePendingPhotoCopies()) copyPhoto(from, to).catch(() => {});

store.onChange(render);
render();

// Ask the browser to keep our data (localStorage + IndexedDB photos) instead of evicting it
// under storage pressure. Some browsers only grant this after a user gesture or once the app
// is on the Home Screen, so ask again on the first tap of each launch if it was refused.
async function requestPersistentStorage() {
  if (!navigator.storage?.persist) return false;
  try {
    return (await navigator.storage.persisted()) || (await navigator.storage.persist());
  } catch {
    return false;
  }
}

const isInstalled = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

requestPersistentStorage().then((ok) => {
  if (!ok) document.addEventListener('pointerdown', requestPersistentStorage, { once: true });
});

// Service workers need HTTPS or localhost; on plain LAN HTTP this is skipped.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker not registered', e));
}
