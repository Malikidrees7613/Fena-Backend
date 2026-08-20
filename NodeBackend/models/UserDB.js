const mongoose = require('mongoose');

const UserDBSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: [true, 'User ID is required'],
      unique: true,
      index: true,
      trim: true,
    },
    name: {
      type: String,
      default: 'Anonymous User',
      trim: true,
    },
    email: {
      type: String,
      unique: true,
      sparse: true, // Allows nulls while ensuring non-null emails are unique
      trim: true,
      lowercase: true,
    },
    averageMenstrualCycleLength: {
      type: Number,
      default: 28,
    },
    averagePeriodDuration: {
      type: Number,
      default: 5,
    },
    lastPeriodStartDate: {
      type: Date,
      required: false,
    },
    activeCycleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CycleDB',
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('UserDB', UserDBSchema);
