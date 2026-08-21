const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const connectDB = require('./config/db');
const cycleRoutes = require('./routes/CycleRoute');
const { checkPythonServiceHealth } = require('./Services/PythonBridge');

// Load environment variables
dotenv.config();

// Connect to MongoDB
connectDB();

const app = express();

// Middlewares
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Request logging in development.
// Path is logged without userId path segments to avoid writing PII to stdout.
if (process.env.NODE_ENV !== 'production') {
  app.use((req, res, next) => {
    const safePath = req.path ? req.path.split('/').filter(Boolean).slice(0, 2).join('/') : req.path || req.url;
    console.log(`[HTTP ${req.method}] /${safePath}`);
    next();
  });
}

// Health check endpoints
app.get('/', (req, res) => {
  res.json({
    status: 'online',
    service: 'Fena Node.js Backend API',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  });
});

app.get('/health', async (req, res) => {
  const pythonStatus = await checkPythonServiceHealth();
  res.json({
    nodeBackend: 'healthy',
    pythonService: pythonStatus,
    timestamp: new Date().toISOString(),
  });
});

// Mount Routes
app.use('/api/cycles', cycleRoutes);
app.use('/api/cycle', cycleRoutes); // Alias for convenience

// 404 Handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Endpoint ${req.originalUrl} not found`,
  });
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error('[Unhandled Error]:', err.stack);
  res.status(err.status || 500).json({
    success: false,
    message: 'Internal Server Error',
  });
});

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`================================================`);
  console.log(`🚀 Fena Node Backend running on port ${PORT}`);
  console.log(`🔗 Health Check: http://localhost:${PORT}/health`);
  console.log(`================================================`);
});

module.exports = app;
