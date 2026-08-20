const mongoose = require('mongoose');

const PhaseDateRangeSchema = new mongoose.Schema(
  {
    startDate: { type: Date },
    endDate: { type: Date },
  },
  { _id: false }
);

const CycleDBSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      index: true,
      trim: true,
    },
    cycleNumber: {
      type: Number,
      default: 1,
    },
    lastPeriodStartDate: {
      type: Date,
      required: true,
    },
    averagePeriodDuration: {
      type: Number,
      default: 5,
    },
    averageMenstrualCycleLength: {
      type: Number,
      default: 28,
    },
    predictedCycleLength: {
      type: Number,
      default: 28,
    },
    // Menstrual Cycle Phases
    menstrualPhase: {
      type: PhaseDateRangeSchema,
    },
    follicularPhase: {
      type: PhaseDateRangeSchema,
    },
    ovulationDate: {
      type: Date,
    },
    fertileWindow: {
      type: PhaseDateRangeSchema,
    },
    lutealPhase: {
      type: PhaseDateRangeSchema,
    },
    // Dynamic Status and Tracking fields
    status: {
      type: String,
      default: 'active',
      index: true,
    },
    currentPhase: {
      type: String,
      default: 'Menstrual',
    },
    daysRemainingInCycle: {
      type: Number,
      default: null,
    },
    nextPeriodIn: {
      type: Number,
      default: null,
    },
    nextPeriodStartDate: {
      type: Date,
    },
    anomalyDetected: {
      type: Boolean,
      default: false,
    },
    symptoms: {
      type: [String],
      default: [],
    },
    notes: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

CycleDBSchema.index({ userId: 1, lastPeriodStartDate: -1 });

module.exports = mongoose.model('CycleDB', CycleDBSchema);
