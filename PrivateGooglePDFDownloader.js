(async function exportAllPages() {
  const JSPDF_URL =
    'https://cdnjs.cloudflare.com/ajax/libs/jspdf/1.5.3/jspdf.debug.js';

  /* ---------- 1. Trusted-Types-safe jsPDF loader ---------- */
  function trustScriptUrl(url) {
    if (typeof trustedTypes === 'undefined') return url;
    try {
      if (trustedTypes.defaultPolicy) {
        return trustedTypes.defaultPolicy.createScriptURL(url);
      }
    } catch (_) {}
    for (const name of ['default', 'jspdf', 'export-pdf']) {
      try {
        const p = trustedTypes.createPolicy(name, {
          createScriptURL(u) {
            const parsed = new URL(u, document.baseURI);
            if (parsed.protocol !== 'https:' ||
                parsed.hostname !== 'cdnjs.cloudflare.com') {
              throw new TypeError('Blocked URL: ' + u);
            }
            return u;
          },
        });
        return p.createScriptURL(url);
      } catch (_) {}
    }
    throw new Error('Trusted Types blocked the script URL.');
  }

  function getJsPDF() {
    if (window.jspdf && window.jspdf.jsPDF) return window.jspdf.jsPDF; // 2.x UMD
    if (window.jsPDF) return window.jsPDF;                             // 1.x
    return null;
  }

  async function loadJsPDF() {
    let JsPDF = getJsPDF();
    if (JsPDF) return JsPDF;
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = trustScriptUrl(JSPDF_URL);
      s.async = true;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Failed to load jsPDF'));
      document.head.appendChild(s);
    });
    JsPDF = getJsPDF();
    if (!JsPDF) throw new Error('jsPDF global not found');
    return JsPDF;
  }

  const JsPDF = await loadJsPDF();

  /* ---------- 2. Helpers ---------- */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Collect <img> from the document, shadow roots and same-origin iframes.
  function walk(root, out) {
    if (!root || !root.querySelectorAll) return;
    for (const el of root.querySelectorAll('*')) {
      if (el.tagName === 'IMG') out.push(el);
      if (el.shadowRoot) walk(el.shadowRoot, out);
      if (el.tagName === 'IFRAME') {
        try { if (el.contentDocument) walk(el.contentDocument, out); } catch (_) {}
      }
    }
  }
  const allImgs = () => { const out = []; walk(document, out); return out; };

  const blobUrlOf = (img) => {
    const s = img.currentSrc || img.src || '';
    return /^blob:/i.test(s) ? s : null;
  };

  // Position of the image inside its nearest scroll container,
  // so we can sort the captured pages back into order.
  const scrollerIndex = new Map();
  function locate(img) {
    let el = img.parentElement;
    while (el && el !== document.documentElement) {
      const cs = getComputedStyle(el);
      if (el.scrollHeight > el.clientHeight + 10 &&
          /(auto|scroll|overlay)/.test(cs.overflowY)) {
        if (!scrollerIndex.has(el)) scrollerIndex.set(el, scrollerIndex.size);
        const r = img.getBoundingClientRect();
        const cr = el.getBoundingClientRect();
        return { key: scrollerIndex.get(el), top: el.scrollTop + (r.top - cr.top) };
      }
      el = el.parentElement;
    }
    const se = document.scrollingElement || document.documentElement;
    if (!scrollerIndex.has(se)) scrollerIndex.set(se, scrollerIndex.size);
    const r = img.getBoundingClientRect();
    return { key: scrollerIndex.get(se), top: r.top + window.scrollY };
  }

  /* ---------- 3. Capture each page image while it is mounted ---------- */
  const MAX_EDGE = 2000; // px on the long edge; 0 = keep original (huge RAM)
  const captured = new Map(); // blob URL -> page record

  async function capture(img) {
    const url = blobUrlOf(img);
    if (!url || captured.has(url)) return;

    if (img.loading === 'lazy') img.loading = 'eager'; // force it to load

    if (!img.complete || !img.naturalWidth) {
      await new Promise((res) => {
        let done = false;
        const finish = () => { if (!done) { done = true; res(); } };
        img.addEventListener('load', finish, { once: true });
        img.addEventListener('error', finish, { once: true });
        setTimeout(finish, 2000); // don't hang forever
      });
    }
    try { await img.decode(); } catch (_) {}

    // If the element was recycled for a different page, skip it.
    if (blobUrlOf(img) !== url) return;
    if (!img.naturalWidth || !img.naturalHeight || captured.has(url)) return;

    const nw = img.naturalWidth, nh = img.naturalHeight;
    const scale = MAX_EDGE ? Math.min(1, MAX_EDGE / Math.max(nw, nh)) : 1;

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(nw * scale);
    canvas.height = Math.round(nh * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);

    let dataUrl;
    try {
      dataUrl = canvas.toDataURL('image/jpeg', 0.9);
    } catch (err) {
      console.warn('Skipping tainted image:', img, err);
      return;
    }

    const loc = locate(img);
    captured.set(url, {
      dataUrl,
      w: canvas.width,
      h: canvas.height,
      key: loc.key,
      top: loc.top,
      order: captured.size,
    });
  }

  async function captureMounted() {
    for (const img of allImgs()) {
      const url = blobUrlOf(img);
      if (url && !captured.has(url)) await capture(img);
    }
  }

  /* ---------- 4. Scroll every scrollable area, capturing as we go ---------- */
  function getScrollers() {
    const se = document.scrollingElement || document.documentElement;
    const list = [];
    if (se.scrollHeight > se.clientHeight + 10) list.push(se);
    for (const el of document.querySelectorAll('*')) {
      if (el === se) continue;
      const cs = getComputedStyle(el);
      if (el.scrollHeight > el.clientHeight + 50 &&
          /(auto|scroll|overlay)/.test(cs.overflowY)) {
        list.push(el);
      }
    }
    return list.sort((a, b) => b.scrollHeight - a.scrollHeight);
  }

  async function scrollThrough(scroller, pause = 250) {
    const isDoc =
      scroller === document.scrollingElement || scroller === document.documentElement;
    const viewH = isDoc ? window.innerHeight : scroller.clientHeight;
    const max = Math.max(0, scroller.scrollHeight - viewH);
    const step = Math.max(200, Math.floor(viewH * 0.8)); // ≤ one screen per step

    for (let y = 0; y <= max + step; y += step) {
      const pos = Math.min(y, max);
      if (isDoc) window.scrollTo(0, pos);
      else scroller.scrollTop = pos;
      await sleep(pause);
      await captureMounted();
    }

    // extra sweep at the bottom, then back to the top
    if (isDoc) window.scrollTo(0, max); else scroller.scrollTop = max;
    await sleep(pause);
    await captureMounted();
    if (isDoc) window.scrollTo(0, 0); else scroller.scrollTop = 0;
  }

  console.log('Scanning page…');
  await captureMounted(); // whatever is already there
  for (const s of getScrollers()) {
    await scrollThrough(s);
  }
  await captureMounted();

  console.log(`Captured ${captured.size} page images.`);

  /* ---------- 5. Build the PDF in document order ---------- */
  const pages = [...captured.values()].sort(
    (a, b) => a.key - b.key || a.top - b.top || a.order - b.order
  );

  const pdf = new JsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  const margin = 8;

  pages.forEach((p, i) => {
    if (i > 0) pdf.addPage();
    const ratio = Math.min((pageW - margin * 2) / p.w, (pageH - margin * 2) / p.h);
    const w = p.w * ratio;
    const h = p.h * ratio;
    pdf.addImage(p.dataUrl, 'JPEG', (pageW - w) / 2, (pageH - h) / 2, w, h);
  });

  console.log(`Exporting ${pages.length} pages…`);
  pdf.save('Exported_File.pdf');
})().catch((e) => console.error(e));