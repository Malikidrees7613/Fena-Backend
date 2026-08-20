const axios = require('axios');

const PYTHON_SERVICE_URL = process.env.PYTHON_SERVICE_URL || 'http://127.0.0.1:8000';

const pythonClient = axios.create({
  baseURL: PYTHON_SERVICE_URL,
  timeout: 8000, // 8 second timeout
  headers: {
    'Content-Type': 'application/json',
  },
});

/**
 * Fallback heuristic calculation if Python ML microservice is unreachable
 */
const getFallbackPrediction = ({
  lastPeriodStartDate,
  cycleLength = 28,
  periodDuration = 5,
  currentCycleDay = 1,
}) => {
  const startDate = new Date(lastPeriodStartDate);
  const cycleLen = Number(cycleLength) || 28;
  const duration = Number(periodDuration) || 5;

  // Ovulation typically occurs 14 days before next period
  const ovulationDay = Math.max(1, cycleLen - 14);
  const fertileStartDay = Math.max(1, ovulationDay - 5);
  const fertileEndDay = Math.min(cycleLen, ovulationDay + 1);

  // Determine current phase based on day
  let predictedPhase = 'Follicular';
  if (currentCycleDay <= duration) {
    predictedPhase = 'Menstrual';
  } else if (currentCycleDay >= fertileStartDay && currentCycleDay <= fertileEndDay) {
    predictedPhase = currentCycleDay === ovulationDay ? 'Ovulation' : 'Follicular';
  } else if (currentCycleDay > ovulationDay) {
    predictedPhase = 'Luteal';
  }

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
  try {
    const payload = {
      user_id: cycleData.userId || 'anonymous',
      last_period_start_date: new Date(cycleData.lastPeriodStartDate).toISOString().split('T')[0],
      cycle_length_history: cycleData.cycleLengthHistory || [cycleData.averageMenstrualCycleLength || 28],
      period_duration_history: cycleData.periodDurationHistory || [cycleData.averagePeriodDuration || 5],
      current_cycle_day: cycleData.currentCycleDay || 1,
      symptoms: cycleData.symptoms || [],
    };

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
      lastPeriodStartDate: cycleData.lastPeriodStartDate,
      cycleLength: cycleData.averageMenstrualCycleLength || 28,
      periodDuration: cycleData.averagePeriodDuration || 5,
      currentCycleDay: cycleData.currentCycleDay || 1,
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
