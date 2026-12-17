// =============================================================================
// PRINTFLOW PRODUCTION BACKEND STARTER (Node.js + Express + Socket.IO + Multer)
// Connects Customer QR Phone Portal <-> Shop Owner Windows .exe Silent Printer
// =============================================================================

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST', 'PATCH'] }
});

app.use(cors());
app.use(express.json());

// Ensure temporary uploads folder exists (auto-purged 2 hours after print)
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

// Configure Multer disk storage for customer PDF/DOCX/Image uploads
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${uuidv4().slice(0, 6)}-${safeName}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 } // 50 MB max per file
});

// In-memory store (Replace with PostgreSQL / MongoDB for full production)
const shopOrders = new Map(); // shopId -> Array of orders
const shopCounters = new Map(); // shopId -> latest token number

function getOrders(shopId) {
  if (!shopOrders.has(shopId)) shopOrders.set(shopId, []);
  return shopOrders.get(shopId);
}

// Helper: Build exact SumatraPDF silent CLI print settings for Windows .exe
function buildSumatraPrintSettings(fileMeta) {
  const settings = [];
  if (fileMeta.copies && fileMeta.copies > 1) settings.push(`${fileMeta.copies}x`);
  if (fileMeta.sides === 'DOUBLE') settings.push('duplexlong');
  else settings.push('simplex');
  if (fileMeta.mode === 'BW') settings.push('monochrome');
  else if (fileMeta.mode === 'COLOR') settings.push('color');
  if (fileMeta.pageRange && fileMeta.pageRange.trim()) settings.push(fileMeta.pageRange.trim());
  return settings.join(',');
}

// -----------------------------------------------------------------------------
// 1. HEALTH CHECK
// -----------------------------------------------------------------------------
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'PrintFlow Cloud Bridge', timestamp: new Date().toISOString() });
});

// -----------------------------------------------------------------------------
// 2. CUSTOMER UPLOAD ORDER (Called when customer scans shop QR & hits Send)
//    POST /api/shops/:shopId/orders
// -----------------------------------------------------------------------------
app.post('/api/shops/:shopId/orders', upload.array('files', 10), (req, res) => {
  try {
    const { shopId } = req.params;
    const { customerName, customerPhone, fulfillment = 'IN_STORE', amount = 0, fileConfigs } = req.body;

    if (!customerName || !customerPhone) {
      return res.status(400).json({ error: 'customerName and customerPhone are required.' });
    }
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'At least one document file is required.' });
    }

    let parsedConfigs = [];
    try {
      parsedConfigs = fileConfigs ? JSON.parse(fileConfigs) : [];
    } catch (_err) {
      parsedConfigs = [];
    }

    const nextToken = (shopCounters.get(shopId) || 0) + 1;
    shopCounters.set(shopId, nextToken);

    const pickupPin = fulfillment === 'TAKEAWAY'
      ? String(Math.floor(1000 + Math.random() * 9000))
      : null;

    const files = req.files.map((f, idx) => {
      const cfg = parsedConfigs[idx] || {};
      const fileMeta = {
        fileId: uuidv4(),
        originalName: f.originalname,
        storedFilename: f.filename,
        downloadUrl: `/api/files/${f.filename}`,
        sizeBytes: f.size,
        copies: Number(cfg.copies) || 1,
        mode: cfg.mode || 'BW', // BW | COLOR | MIXED
        sides: cfg.sides || 'SINGLE', // SINGLE | DOUBLE
        pagesPerSide: Number(cfg.pagesPerSide) || 1,
        pageRange: cfg.pageRange || '',
        colorPages: Array.isArray(cfg.colorPages) ? cfg.colorPages : []
      };
      fileMeta.sumatraPrintSettings = buildSumatraPrintSettings(fileMeta);
      return fileMeta;
    });

    const newOrder = {
      id: `job-${uuidv4().slice(0, 8)}`,
      shopId,
      token: nextToken,
      customerName: customerName.trim(),
      customerPhone: customerPhone.trim(),
      fulfillment,
      pickupPin,
      status: 'QUEUED',
      amount: Number(amount) || 0,
      createdAt: Date.now(),
      completedAt: null,
      filePurged: false,
      files
    };

    getOrders(shopId).push(newOrder);

    // Push instantly to the shop owner's Windows .exe console
    io.to(`shop:${shopId}`).emit('order:created', newOrder);

    res.status(201).json(newOrder);
  } catch (err) {
    console.error('Order creation error:', err);
    res.status(500).json({ error: 'Failed to create print order.' });
  }
});

// -----------------------------------------------------------------------------
// 3. GET SHOP QUEUE (Loaded when Shop Owner opens PrintFlow-Console.exe)
//    GET /api/shops/:shopId/orders
// -----------------------------------------------------------------------------
app.get('/api/shops/:shopId/orders', (req, res) => {
  res.json(getOrders(req.params.shopId));
});

// -----------------------------------------------------------------------------
// 4. DOWNLOAD FILE FOR SILENT PRINTING (Called by Windows .exe to temp folder)
//    GET /api/files/:filename
// -----------------------------------------------------------------------------
app.get('/api/files/:filename', (req, res) => {
  const safeFile = path.basename(req.params.filename);
  const fullPath = path.join(UPLOAD_DIR, safeFile);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'File not found or already purged for privacy.' });
  }
  res.download(fullPath);
});

// -----------------------------------------------------------------------------
// 5. UPDATE ORDER STATUS (PRINTING / HELD / COMPLETED)
//    PATCH /api/shops/:shopId/orders/:orderId/status
// -----------------------------------------------------------------------------
app.patch('/api/shops/:shopId/orders/:orderId/status', (req, res) => {
  const { shopId, orderId } = req.params;
  const { status } = req.body;
  const orders = getOrders(shopId);
  const order = orders.find(o => o.id === orderId);

  if (!order) return res.status(404).json({ error: 'Order not found.' });

  order.status = status;
  if (status === 'COMPLETED') {
    order.completedAt = Date.now();
    // Schedule 2-hour privacy auto-purge of physical PDF files from disk
    setTimeout(() => {
      order.files.forEach(f => {
        const p = path.join(UPLOAD_DIR, f.storedFilename);
        if (fs.existsSync(p)) {
          try { fs.unlinkSync(p); } catch (_e) {}
        }
      });
      order.filePurged = true;
      io.to(`shop:${shopId}`).emit('order:purged', { orderId: order.id });
    }, 2 * 60 * 60 * 1000);
  }

  // Broadcast live status update to both Shop .exe and Customer Phone tracker
  io.to(`shop:${shopId}`).emit('order:updated', order);
  io.to(`order:${order.id}`).emit('order:updated', order);

  res.json(order);
});

// -----------------------------------------------------------------------------
// 6. WEBSOCKET ROOMS (Shop PC joins shop:<id>, Customer joins order:<id>)
// -----------------------------------------------------------------------------
io.on('connection', (socket) => {
  socket.on('join:shop', (shopId) => {
    socket.join(`shop:${shopId}`);
  });

  socket.on('join:order', (orderId) => {
    socket.join(`order:${orderId}`);
  });
});

// Start server
const PORT = process.env.PORT || 4000;
server.listen(PORT, () => {
  console.log(`PrintFlow Cloud Bridge running on http://localhost:${PORT}`);
});
