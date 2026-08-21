const mongoose = require('mongoose');

const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Connect to MongoDB instance using Mongoose, with retry and exponential backoff.
 * Exits only after MAX_ATTEMPTS consecutive failures rather than on the first
 * transient error.
 */
const connectDB = async () => {
  const mongoURI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/fena_db';

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const conn = await mongoose.connect(mongoURI, {
        serverSelectionTimeoutMS: 5000,
      });

      console.log(`[Database] MongoDB Connected: ${conn.connection.host}/${conn.connection.name}`);
      return;
    } catch (error) {
      const backoff = BASE_DELAY_MS * 2 ** (attempt - 1);
      console.error(
        `[Database Error] MongoDB connection failed (attempt ${attempt}/${MAX_ATTEMPTS}): ${error.message}`
      );
      if (attempt === MAX_ATTEMPTS) {
        console.error('[Database] Giving up after retries. Exiting.');
        process.exit(1);
      }
      console.log(`[Database] Retrying in ${backoff}ms...`);
      await sleep(backoff);
    }
  }
};

// Monitor connection events
mongoose.connection.on('disconnected', () => {
  console.warn('[Database] MongoDB disconnected');
});

mongoose.connection.on('reconnected', () => {
  console.log('[Database] MongoDB reconnected');
});

module.exports = connectDB;