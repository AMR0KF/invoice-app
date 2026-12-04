const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 5050;
const PUBLIC_DIR = __dirname;
const DATA_DIR = path.join(PUBLIC_DIR, 'data');
const OUT_DIR = path.join(DATA_DIR, 'output');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf'
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache'
  });
  res.end(JSON.stringify(data));
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 5 * 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function computeNextNumber(invoicesList) {
  let maxSeq = 0;
  let lastPrefix = 'INV';
  for (const inv of invoicesList || []) {
    const num = String((inv && (inv.number || (inv.payload && inv.payload.invoice_number))) || '').trim();
    const m = num.match(/^(.*?)(?:-(\d{4}))?-?(\d+)$/);
    if (!m) continue;
    lastPrefix = (m[1] || 'INV').replace(/-+$/, '') || 'INV';
    const seq = parseInt(m[3], 10) || 0;
    if (seq > maxSeq) maxSeq = seq;
  }
  return `${lastPrefix}-${String(maxSeq + 1).padStart(3, '0')}`;
}

async function handleApi(req, res, parsedUrl) {
  const method = (req.method || 'GET').toUpperCase();

  if (parsedUrl === '/api/supabase-config') {
    let url = process.env.SUPABASE_URL || '';
    let anon_key = process.env.SUPABASE_ANON_KEY || '';
    try {
      const fileCfg = readJson(path.join(DATA_DIR, 'supabase_config.json'), {});
      url = url || fileCfg.url || '';
      anon_key = anon_key || fileCfg.anon_key || '';
    } catch {}
    return sendJson(res, 200, { enabled: Boolean(url && anon_key), url, anon_key });
  }

  if (parsedUrl === '/api/generate-pdf' || parsedUrl === '/api/generate') {
    if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
    try {
      req.body = await readRequestBody(req);
      const pdfHandler = require('./api/generate-pdf.js');
      await pdfHandler(req, res);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 503, { ok: false, error: err && err.message ? err.message : 'PDF generation unavailable' });
      }
    }
    return;
  }

  if (parsedUrl.startsWith('/api/download/') && method === 'GET') {
    const fname = path.basename(decodeURIComponent(parsedUrl.slice('/api/download/'.length)));
    const filePath = path.join(OUT_DIR, fname);
    if (!fname || !filePath.startsWith(OUT_DIR) || !fs.existsSync(filePath)) {
      return sendJson(res, 404, { error: 'PDF not found' });
    }
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-cache' });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  const FILES = {
    companies: path.join(DATA_DIR, 'companies.json'),
    customers: path.join(DATA_DIR, 'customers.json'),
    invoices: path.join(DATA_DIR, 'invoices.json'),
    jobs: path.join(DATA_DIR, 'jobs.json'),
    trucks: path.join(DATA_DIR, 'trucks.json'),
  };

  if (parsedUrl === '/api/invoice-number' && method === 'GET') {
    const list = readJson(FILES.invoices, []);
    return sendJson(res, 200, { invoice_number: computeNextNumber(Array.isArray(list) ? list : []) });
  }

  if (parsedUrl === '/api/trucks' && method === 'GET') {
    let list = readJson(FILES.trucks, []);
    if (!Array.isArray(list) || !list.length) {
      list = [
        { id: 'tr1', label: 'Truck 1', plate: '', notes: '' },
        { id: 'tr2', label: 'Truck 2', plate: '', notes: '' }
      ];
      writeJson(FILES.trucks, list);
    }
    return sendJson(res, 200, list);
  }

  for (const [kind, prefix, defaultFile] of [
    ['companies', '/api/companies', FILES.companies],
    ['customers', '/api/customers', FILES.customers],
    ['invoices', '/api/invoices', FILES.invoices],
    ['jobs', '/api/jobs', FILES.jobs],
  ]) {
    if (parsedUrl === prefix) {
      const list = readJson(defaultFile, []);
      if (method === 'GET') return sendJson(res, 200, Array.isArray(list) ? list : []);
      if (method === 'POST') {
        try {
          const item = await readRequestBody(req);
          const arr = Array.isArray(list) ? list : [];
          const id = item.id || `${kind.slice(0, 2)}${Date.now()}`;
          const nowIso = new Date().toISOString();
          const saved = { ...item, id, created_at: item.created_at || nowIso };
          const idx = arr.findIndex(x => x.id === id);
          if (idx >= 0) arr[idx] = { ...arr[idx], ...saved };
          else arr.unshift(saved);
          writeJson(defaultFile, arr);
          return sendJson(res, 200, { ok: true, id, [kind === 'invoices' ? 'invoice' : (kind === 'jobs' ? 'job' : 'item')]: saved });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }
    }
    if (kind === 'invoices' && method === 'POST' && /^\/api\/invoices\/[^/]+\/payments$/.test(parsedUrl)) {
      const itemId = decodeURIComponent(parsedUrl.split('/')[3]);
      const list = readJson(defaultFile, []);
      const arr = Array.isArray(list) ? list : [];
      const idx = arr.findIndex(x => x.id === itemId);
      if (idx < 0) return sendJson(res, 404, { error: 'Invoice not found' });
      try {
        const body = await readRequestBody(req);
        const inv = arr[idx];
        const payments = Array.isArray(inv.payments) ? inv.payments.slice() : [];
        payments.push({ id: 'pm' + Date.now(), ...body });
        const paid = payments.reduce((s, p) => s + Number(p.amount || 0), 0);
        const total = Number(inv.total) || 0;
        const balance = Math.max(0, total - paid);
        const nextStatus = paid >= total && total > 0 ? 'paid' : (paid > 0 ? 'partially_paid' : (inv.status || 'issued'));
        arr[idx] = { ...inv, payments, amount_paid: paid, balance_due: balance, status: nextStatus, paid_at: nextStatus === 'paid' ? body.at : inv.paid_at };
        writeJson(defaultFile, arr);
        return sendJson(res, 200, { ok: true, invoice: arr[idx] });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }
    if (parsedUrl.startsWith(prefix + '/')) {
      const itemId = decodeURIComponent(parsedUrl.slice(prefix.length + 1));
      const list = readJson(defaultFile, []);
      const arr = Array.isArray(list) ? list : [];
      if (method === 'PATCH' || method === 'PUT') {
        try {
          const patch = await readRequestBody(req);
          const idx = arr.findIndex(x => x.id === itemId);
          if (idx < 0) return sendJson(res, 404, { error: 'Not found' });
          arr[idx] = { ...arr[idx], ...patch };
          writeJson(defaultFile, arr);
          return sendJson(res, 200, { ok: true, item: arr[idx] });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }
      if (method === 'DELETE') {
        const next = arr.filter(x => x.id !== itemId);
        writeJson(defaultFile, next);
        return sendJson(res, 200, { ok: true });
      }
    }
  }

  return sendJson(res, 404, { error: 'API endpoint not found' });
}

const server = http.createServer((req, res) => {
  const parsedUrl = (req.url || '/').split('?')[0];

  if (parsedUrl.startsWith('/api/')) {
    handleApi(req, res, parsedUrl).catch(err => {
      if (!res.headersSent) sendJson(res, 500, { error: err.message || 'Server error' });
    });
    return;
  }

  let reqPath = decodeURI(parsedUrl);
  if (reqPath === '/' || reqPath === '') reqPath = '/index.html';

  const fullPath = path.join(PUBLIC_DIR, reqPath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('403 Forbidden');
    return;
  }

  fs.stat(fullPath, (err, stats) => {
    if (err || !stats.isFile()) {
      const indexPath = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(indexPath, (readErr, content) => {
        if (readErr) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('404 Not Found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(content);
      });
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache'
    });
    fs.createReadStream(fullPath).pipe(res);
  });
});

server.listen(PORT, () => {
  console.log(`\n========================================`);
  console.log(`  Invoice Maker Web App`);
  console.log(`  Local: http://localhost:${PORT}/`);
  console.log(`========================================\n`);
});
