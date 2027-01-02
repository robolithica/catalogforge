// pipeline.js — Browser-native supplier CSV cleaner & multi-platform exporter

// --- 1. NORMALIZATION HELPERS ---
function cleanPrice(val) {
  const cleaned = String(val || '').replace(/[^\d.]/g, '');
  return cleaned ? parseFloat(cleaned).toFixed(2) : '0.00';
}

function cleanStock(val) {
  const upper = String(val || '').trim().toUpperCase();
  if (['Y', 'YES', 'AVAILABLE'].includes(upper)) return 1;
  if (['OUT', 'ETA', 'BACKORDER', 'N', 'NO'].some(k => upper.includes(k))) return 0;
  const match = upper.match(/\d+/);
  return match ? parseInt(match[0], 10) : 0;
}

function toGrams(val) {
  const match = String(val || '').toLowerCase().match(/([\d.]+)\s*(lbs?|oz|g|kg)/);
  if (!match) return 0;
  const num = parseFloat(match[1]);
  const unit = match[2];
  const factors = { g: 1, kg: 1000, oz: 28.3495, lb: 453.592, lbs: 453.592 };
  return Math.round(num * (factors[unit] || 1));
}

function validateImage(val, cdnBase = 'https://example.com') {
  const str = String(val || '').trim();
  if (!str) return { url: '', warning: null };
  if (/\.(jpg|jpeg|png|webp)$/i.test(str) && !str.startsWith('http')) {
    return { url: `${cdnBase.replace(/\/$/, '')}/${str}`, warning: null };
  }
  if (str.includes('dropbox.com') && !/(raw=1|dl=1)$/.test(str)) {
    return { url: '', warning: `Quarantined non-direct Dropbox link: ${str}` };
  }
  return str.startsWith('http')
    ? { url: str, warning: null }
    : { url: '', warning: `Invalid image URL skipped: ${str}` };
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'untitled-product';
}

// --- 2. CSV PARSER (Handles quoted commas & skips supplier letterhead rows) ---
function parseRawCSV(csvText) {
  const rows = [];
  let row = [], cell = '', inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const char = csvText[i];
    const next = csvText[i + 1];
    if (char === '"' && inQuotes && next === '"') {
      cell += '"'; i++;
    } else if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === ',' && !inQuotes) {
      row.push(cell.trim()); cell = '';
    } else if ((char === '\n' || (char === '\r' && next === '\n')) && !inQuotes) {
      if (char === '\r') i++;
      row.push(cell.trim());
      if (row.some(c => c !== '')) rows.push(row);
      row = []; cell = '';
    } else {
      cell += char;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell.trim());
    if (row.some(c => c !== '')) rows.push(row);
  }

  // Find actual header row (skip top letterhead/banner rows with < 3 populated cells)
  const headerIdx = rows.findIndex(r => r.filter(c => c !== '').length >= 3);
  if (headerIdx === -1) throw new Error('Could not detect a valid header row.');

  const headers = rows[headerIdx].map(h => h.toLowerCase());
  const dataRows = rows.slice(headerIdx + 1);

  return { headers, dataRows, skippedTopRows: headerIdx };
}

// --- 3. OPTION EXTRACTOR & PRODUCT GROUPER ---
function extractTitleAndOptions(rawTitle) {
  // Splits "Trailblazer Rain Jacket - Men's, Black, Small (100% Nylon)"
  const specMatch = rawTitle.match(/\(([^)]+)\)/);
  const specs = specMatch ? specMatch[1] : '';
  const cleanMain = rawTitle.replace(/\([^)]+\)/g, '').trim();

  const colors = ['Black', 'Navy', 'Red', 'Blue', 'Green', 'Gray', 'Grey', 'White', 'Olive', 'Tan'];
  const sizeMap = { S: 'Small', M: 'Medium', L: 'Large', XL: 'XL', XXL: 'XXL', SMALL: 'Small', MEDIUM: 'Medium', LARGE: 'Large' };

  let foundColor = '';
  let foundSize = '';

  const tokens = cleanMain.split(/[-,]/).map(t => t.trim()).filter(Boolean);
  const baseParts = [];

  for (const token of tokens) {
    const colorHit = colors.find(c => c.toLowerCase() === token.toLowerCase());
    const sizeHit = sizeMap[token.toUpperCase()];
    if (colorHit && !foundColor) {
      foundColor = colorHit;
    } else if (sizeHit && !foundSize) {
      foundSize = sizeHit;
    } else {
      baseParts.push(token);
    }
  }

  // Normalize "Mens" -> "Men's" and keep core title
  const baseTitle = baseParts.join(' - ').replace(/\bMens\b/gi, "Men's");
  const options = {};
  if (foundColor) options.Color = foundColor;
  if (foundSize) options.Size = foundSize;

  return { baseTitle: baseTitle || cleanMain, specs, options };
}

function normalizeCatalog(csvText, vendorName = 'Supplier') {
  const { headers, dataRows, skippedTopRows } = parseRawCSV(csvText);
  const report = [];
  if (skippedTopRows > 0) {
    report.push(`Skipped ${skippedTopRows} supplier letterhead/blank row(s) at top of file.`);
  }

  // Flexible column finder
  const col = (...names) => headers.findIndex(h => names.some(n => h.includes(n)));
  const idxSku = col('item', 'sku', 'code');
  const idxTitle = col('title', 'product', 'name', 'desc');
  const idxCost = col('wholesale', 'cost');
  const idxPrice = col('msrp', 'retail', 'price');
  const idxAvail = col('avail', 'stock', 'qty', 'quantity');
  const idxWt = col('wt', 'weight');
  const idxImg = col('image', 'img', 'photo');

  const productMap = new Map();

  dataRows.forEach((r, i) => {
    const rawSku = r[idxSku] || `SKU-${i + 1}`;
    const rawTitle = r[idxTitle] || 'Untitled Item';
    const { baseTitle, specs, options } = extractTitleAndOptions(rawTitle);
    const handle = slugify(baseTitle);

    const imgCheck = validateImage(r[idxImg]);
    if (imgCheck.warning) report.push(`Row ${i + 1} (${rawSku}): ${imgCheck.warning}`);

    const variant = {
      sku: rawSku,
      price: cleanPrice(r[idxPrice]),
      cost: cleanPrice(r[idxCost]),
      qty: cleanStock(r[idxAvail]),
      grams: toGrams(r[idxWt]),
      options,
      imageUrl: imgCheck.url
    };

    if (!productMap.has(handle)) {
      productMap.set(handle, {
        handle,
        title: baseTitle,
        description: specs,
        vendor: vendorName,
        variants: []
      });
    }
    productMap.get(handle).variants.push(variant);
  });

  const products = Array.from(productMap.values());
  report.unshift(`Grouped ${dataRows.length} raw row(s) into ${products.length} clean product(s).`);
  return { products, report };
}

// --- 4. MULTI-PLATFORM CSV SERIALIZERS ---
function escapeCSV(val) {
  const str = String(val ?? '');
  return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

function toShopifyCSV(products) {
  const headers = [
    'Handle', 'Title', 'Body (HTML)', 'Vendor', 'Option1 Name', 'Option1 Value',
    'Option2 Name', 'Option2 Value', 'Variant SKU', 'Variant Grams',
    'Variant Inventory Tracker', 'Variant Inventory Qty', 'Variant Price',
    'Variant Cost', 'Variant Image', 'Status'
  ];
  const lines = [headers.join(',')];

  for (const p of products) {
    p.variants.forEach((v, idx) => {
      const optKeys = Object.keys(v.options);
      const row = [
        p.handle,
        idx === 0 ? p.title : '',
        idx === 0 && p.description ? `<p>${p.description}</p>` : '',
        idx === 0 ? p.vendor : '',
        optKeys[0] || 'Title',
        optKeys[0] ? v.options[optKeys[0]] : 'Default Title',
        optKeys[1] || '',
        optKeys[1] ? v.options[optKeys[1]] : '',
        v.sku,
        v.grams,
        'shopify',
        v.qty,
        v.price,
        v.cost,
        v.imageUrl,
        'active'
      ];
      lines.push(row.map(escapeCSV).join(','));
    });
  }
  return lines.join('\n');
}

function toSquareCSV(products, location = 'Main') {
  const headers = [
    'Reference Handle', 'Item Name', 'Variation Name', 'SKU', 'Description',
    'Price', 'Option Name 1', 'Option Value 1', 'Option Name 2', 'Option Value 2',
    `Current Quantity ${location}`
  ];
  const lines = [headers.join(',')];

  for (const p of products) {
    for (const v of p.variants) {
      const optKeys = Object.keys(v.options);
      const varName = optKeys.length ? Object.values(v.options).join(', ') : 'Regular';
      const row = [
        p.handle,
        p.title,
        varName,
        v.sku,
        p.description,
        v.price,
        optKeys[0] || '',
        optKeys[0] ? v.options[optKeys[0]] : '',
        optKeys[1] || '',
        optKeys[1] ? v.options[optKeys[1]] : '',
        v.qty
      ];
      lines.push(row.map(escapeCSV).join(','));
    }
  }
  return lines.join('\n');
}

// --- 5. BROWSER DOWNLOAD HELPER ---
function downloadCSV(csvContent, filename) {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
