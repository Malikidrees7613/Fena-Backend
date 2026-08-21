const axios = require('axios');
const { toValidDate, getDayDifference, classifyDayPhase, addDays, startOfDay } = require('../utils/cycleSchedule');

const PYTHON_SERVICE_URL = process.env.PYTHON_SERVICE_URL || 'http://127.0.0.1:8000';

const pythonClient = axios.create({
  baseURL: PYTHON_SERVICE_URL,
  timeout: 8000, // 8 second timeout
  headers: {
    'Content-Type': 'application/json',
  },
});

const MAX_HISTORY = 100;
const MAX_SYMPTOMS = 50;

const capArray = (arr, max) => (Array.isArray(arr) ? arr.slice(0, max) : []);

/**
 * Fallback heuristic calculation if Python ML microservice is unreachable.
 * Mirrors the ML service phase math exactly (via classifyDayPhase) so both
 * paths agree on every cycle day.
 */
const getFallbackPrediction = ({
  lastPeriodStartDate,
  cycleLength = 28,
  periodDuration = 5,
  currentCycleDay = 1,
}) => {
  const startDate = toValidDate(lastPeriodStartDate);
  const cycleLen = Number(cycleLength) || 28;
  const duration = Number(periodDuration) || 5;

  // Ovulation typically occurs 14 days before next period
  const ovulationDay = Math.max(1, cycleLen - 14);
  const fertileStartDay = Math.max(1, ovulationDay - 5);
  const fertileEndDay = ovulationDay;

  const predictedPhase = classifyDayPhase(currentCycleDay, cycleLen, duration);

  return {
    predicted_cycle_length: cycleLen,
    predicted_phase: predictedPhase,
    ovulation_day: ovulationDay,
    fertile_window_start_day: fertileStartDay,
    fertile_window_end_day: fertileEndDay,
    anomaly_detected: false,
    confidence_score: 0.75,
    source: 'fallback_heuristic',
  };
};

/**
 * Sends cycle details to Python FastAPI ML service to predict cycle metrics & phases
 */
const predictCycle = async (cycleData) => {
  const startDate = toValidDate(cycleData.lastPeriodStartDate);
  const cycleHistory = capArray(cycleData.cycleLengthHistory, MAX_HISTORY);
  const durationHistory = capArray(cycleData.periodDurationHistory, MAX_HISTORY);

  if (!startDate) {
    // No usable anchor date: still produce a deterministic projection rather
    // than prompting an Invalid Date that the ML service could not parse.
    return getFallbackPrediction({
      lastPeriodStartDate: new Date().toISOString(),
      cycleLength: cycleData.averageMenstrualCycleLength || 28,
      periodDuration: cycleData.averagePeriodDuration || 5,
      currentCycleDay: cycleData.currentCycleDay || 1,
    });
  }

  const today = startOfDay(new Date());
  const currentCycleDay = cycleData.currentCycleDay || Math.max(1, getDayDifference(startDate, today) + 1);

  const toNumberArray = (arr, fallback) => {
    const nums = arr.filter((v) => v !== null && v !== undefined && v !== '').map(Number);
    return nums.length > 0 ? nums : [fallback];
  };

  const payload = {
    user_id: cycleData.userId || 'anonymous',
    last_period_start_date: startDate.toISOString().split('T')[0],
    cycle_length_history: toNumberArray(cycleHistory, cycleData.averageMenstrualCycleLength || 28),
    period_duration_history: toNumberArray(durationHistory, cycleData.averagePeriodDuration || 5),
    current_cycle_day: Math.max(1, Number(currentCycleDay) || 1),
    symptoms: capArray(cycleData.symptoms, MAX_SYMPTOMS),
  };

  try {
    const response = await pythonClient.post('/predict-cycle', payload);
    return {
      ...response.data,
      source: 'ml_microservice',
    };
  } catch (error) {
    console.warn(
      `[PythonBridge Warning] FastAPI microservice call failed: ${error.message}. Using fallback heuristic algorithm.`
    );

    return getFallbackPrediction({
      lastPeriodStartDate: startDate.toISOString(),
      cycleLength: cycleData.averageMenstrualCycleLength || 28,
      periodDuration: cycleData.averagePeriodDuration || 5,
      currentCycleDay: payload.current_cycle_day,
    });
  }
};

/**
 * Health check for Python microservice
 */
const checkPythonServiceHealth = async () => {
  try {
    const response = await pythonClient.get('/health');
    return response.data;
  } catch (error) {
    return { status: 'offline', error: error.message };
  }
};

module.exports = {
  predictCycle,
  checkPythonServiceHealth,
  getFallbackPrediction,
};