const CycleDB = require('../models/CycleDB');
const UserDB = require('../models/UserDB');
const PythonBridge = require('../Services/PythonBridge');

// Helper to add/subtract days to a date
const addDays = (date, days) => {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
};

// Helper to calculate difference in calendar days
const getDayDifference = (dateA, dateB) => {
  const d1 = new Date(dateA);
  const d2 = new Date(dateB);
  d1.setHours(0, 0, 0, 0);
  d2.setHours(0, 0, 0, 0);
  const diffTime = d2.getTime() - d1.getTime();
  return Math.floor(diffTime / (1000 * 60 * 60 * 24));
};

/**
 * Calculates phase date windows and calendar details for a cycle
 */
const buildCycleSchedule = (startDateInput, periodDuration, predictedCycleLength, prediction = {}) => {
  const startDate = new Date(startDateInput);
  startDate.setHours(0, 0, 0, 0);

  const duration = Number(periodDuration) || 5;
  const cycleLen = Number(predictedCycleLength) || 28;

  const ovulationDay = prediction.ovulation_day || Math.max(1, cycleLen - 14);
  const fertileStartDay = prediction.fertile_window_start_day || Math.max(1, ovulationDay - 5);
  const fertileEndDay = prediction.fertile_window_end_day || Math.min(cycleLen, ovulationDay + 1);

  const menstrualPhase = {
    startDate: new Date(startDate),
    endDate: addDays(startDate, Math.max(0, duration - 1)),
  };

  const follicularPhase = {
    startDate: addDays(startDate, duration),
    endDate: addDays(startDate, Math.max(duration, ovulationDay - 2)),
  };

  const ovulationDate = addDays(startDate, ovulationDay - 1);

  const fertileWindow = {
    startDate: addDays(startDate, fertileStartDay - 1),
    endDate: addDays(startDate, fertileEndDay - 1),
  };

  const lutealPhase = {
    startDate: addDays(startDate, ovulationDay),
    endDate: addDays(startDate, cycleLen - 1),
  };

  const nextPeriodStartDate = addDays(startDate, cycleLen);

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const currentCycleDay = Math.max(1, getDayDifference(startDate, today) + 1);
  const daysRemainingInCycle = Math.max(0, cycleLen - currentCycleDay);
  const nextPeriodIn = Math.max(0, getDayDifference(today, nextPeriodStartDate));

  let currentPhase = 'Unknown';
  if (today < startDate) {
    currentPhase = 'Upcoming';
  } else if (today <= menstrualPhase.endDate) {
    currentPhase = 'Menstrual';
  } else if (today.getTime() === ovulationDate.getTime()) {
    currentPhase = 'Ovulation';
  } else if (today >= fertileWindow.startDate && today <= fertileWindow.endDate) {
    currentPhase = 'Follicular (Fertile Window)';
  } else if (today <= follicularPhase.endDate) {
    currentPhase = 'Follicular';
  } else if (today <= lutealPhase.endDate) {
    currentPhase = 'Luteal';
  } else {
    currentPhase = 'Late / Next Cycle Pending';
  }

  return {
    menstrualPhase,
    follicularPhase,
    ovulationDate,
    fertileWindow,
    lutealPhase,
    nextPeriodStartDate,
    currentCycleDay,
    daysRemainingInCycle,
    nextPeriodIn,
    currentPhase,
    predictedCycleLength: cycleLen,
  };
};

/**
 * Onboard Unique User & Project Cycle from Any Date
 * POST /api/cycles/onboard
 */
const onboardUser = async (req, res) => {
  try {
    const {
      userId,
      name = 'Anonymous User',
      email,
      currentCycleDate,
      currentCycleDay,
      lastPeriodStartDate,
      averageMenstrualCycleLength = 28,
      averagePeriodDuration = 5,
      cycleLengthHistory = [],
      periodDurationHistory = [],
      previousCycles = [],
      symptoms = [],
      notes = '',
    } = req.body;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: 'userId is required for onboarding.',
      });
    }

    // Check unique email constraint across different userIds
    if (email) {
      const existingEmailUser = await UserDB.findOne({ email: email.toLowerCase(), userId: { $ne: userId } });
      if (existingEmailUser) {
        return res.status(409).json({
          success: false,
          message: `Email '${email}' is already associated with another user.`,
        });
      }
    }

    const avgCycleLen = Number(averageMenstrualCycleLength) || 28;
    const avgDuration = Number(averagePeriodDuration) || 5;

    // 1. Determine anchor start date (accepts any custom date)
    let anchorStartDate;
    if (lastPeriodStartDate) {
      anchorStartDate = new Date(lastPeriodStartDate);
    } else if (currentCycleDate && currentCycleDay) {
      const cDay = Math.max(1, Number(currentCycleDay) || 1);
      const refDate = new Date(currentCycleDate);
      refDate.setHours(0, 0, 0, 0);
      anchorStartDate = addDays(refDate, -(cDay - 1));
    } else if (currentCycleDate) {
      anchorStartDate = new Date(currentCycleDate);
    } else {
      anchorStartDate = new Date();
    }
    anchorStartDate.setHours(0, 0, 0, 0);

    // 2. Aggregate sequence history for ML prediction
    let combinedCycleHistory = [...cycleLengthHistory];
    let combinedDurationHistory = [...periodDurationHistory];

    if (previousCycles.length > 0) {
      previousCycles.forEach((c) => {
        if (c.cycleLength) combinedCycleHistory.push(Number(c.cycleLength));
        if (c.periodDuration) combinedDurationHistory.push(Number(c.periodDuration));
      });
    }

    if (combinedCycleHistory.length === 0) combinedCycleHistory = [avgCycleLen];
    if (combinedDurationHistory.length === 0) combinedDurationHistory = [avgDuration];

    // Clear previous cycle records for this unique user to maintain clean state
    await CycleDB.deleteMany({ userId });

    // 3. Trigger ML Model for cycle length prediction
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const dayDiffFromAnchor = Math.max(1, getDayDifference(anchorStartDate, today) + 1);

    const prediction = await PythonBridge.predictCycle({
      userId,
      lastPeriodStartDate: anchorStartDate,
      averageMenstrualCycleLength: avgCycleLen,
      averagePeriodDuration: avgDuration,
      currentCycleDay: dayDiffFromAnchor,
      cycleLengthHistory: combinedCycleHistory,
      periodDurationHistory: combinedDurationHistory,
      symptoms,
    });

    const predictedCycleLength = prediction.predicted_cycle_length || avgCycleLen;

    // 4. Advance from historical anchor date forward through cycles up to today
    const allCyclesToSave = [];
    let cycleCursor = new Date(anchorStartDate);
    let cycleCounter = 1;
    let activeCycle = null;

    while (cycleCursor <= today) {
      const schedule = buildCycleSchedule(cycleCursor, avgDuration, predictedCycleLength, prediction);
      const isCurrentActive = today >= cycleCursor && today < schedule.nextPeriodStartDate;
      const isPastCompleted = today >= schedule.nextPeriodStartDate;

      const status = isCurrentActive ? 'active' : (isPastCompleted ? 'completed' : 'predicted');
      const currentPhase = isCurrentActive ? schedule.currentPhase : (isPastCompleted ? 'Completed' : 'Upcoming');

      const cycleDoc = new CycleDB({
        userId,
        cycleNumber: cycleCounter,
        lastPeriodStartDate: cycleCursor,
        averagePeriodDuration: avgDuration,
        averageMenstrualCycleLength: avgCycleLen,
        predictedCycleLength: predictedCycleLength,
        menstrualPhase: schedule.menstrualPhase,
        follicularPhase: schedule.follicularPhase,
        ovulationDate: schedule.ovulationDate,
        fertileWindow: schedule.fertileWindow,
        lutealPhase: schedule.lutealPhase,
        nextPeriodStartDate: schedule.nextPeriodStartDate,
        status,
        currentPhase,
        daysRemainingInCycle: isCurrentActive ? schedule.daysRemainingInCycle : 0,
        nextPeriodIn: isCurrentActive ? schedule.nextPeriodIn : 0,
        anomalyDetected: prediction.anomaly_detected || false,
        symptoms,
        notes: isCurrentActive ? 'Current Active Cycle' : `Historical Cycle #${cycleCounter}`,
      });

      const savedCycle = await cycleDoc.save();
      allCyclesToSave.push(savedCycle);

      if (isCurrentActive) {
        activeCycle = savedCycle;
      }

      cycleCursor = schedule.nextPeriodStartDate;
      cycleCounter++;

      if (cycleCounter > 60) break;
    }

    if (!activeCycle && allCyclesToSave.length > 0) {
      activeCycle = allCyclesToSave[allCyclesToSave.length - 1];
    }

    // 5. Save 3 Future Predicted Cycles in DB
    const savedPredictedCycles = [];
    for (let i = 1; i <= 3; i++) {
      const fSchedule = buildCycleSchedule(cycleCursor, avgDuration, predictedCycleLength, {
        ovulation_day: predictedCycleLength - 14,
        fertile_window_start_day: predictedCycleLength - 14 - 5,
        fertile_window_end_day: predictedCycleLength - 14 + 1,
      });

      const futureDoc = new CycleDB({
        userId,
        cycleNumber: cycleCounter,
        lastPeriodStartDate: cycleCursor,
        averagePeriodDuration: avgDuration,
        averageMenstrualCycleLength: predictedCycleLength,
        predictedCycleLength: predictedCycleLength,
        menstrualPhase: fSchedule.menstrualPhase,
        follicularPhase: fSchedule.follicularPhase,
        ovulationDate: fSchedule.ovulationDate,
        fertileWindow: fSchedule.fertileWindow,
        lutealPhase: fSchedule.lutealPhase,
        nextPeriodStartDate: fSchedule.nextPeriodStartDate,
        status: 'predicted',
        currentPhase: 'Upcoming',
        daysRemainingInCycle: null,
        nextPeriodIn: null,
        notes: `Predicted Future Cycle #${i}`,
      });

      const savedFuture = await futureDoc.save();
      savedPredictedCycles.push(savedFuture);

      cycleCursor = fSchedule.nextPeriodStartDate;
      cycleCounter++;
    }

    // 6. Ensure Unique User in UserDB (Upsert ensures one single unique user document)
    const userProfile = await UserDB.findOneAndUpdate(
      { userId },
      {
        userId,
        name,
        email: email ? email.toLowerCase() : undefined,
        averageMenstrualCycleLength: avgCycleLen,
        averagePeriodDuration: avgDuration,
        lastPeriodStartDate: anchorStartDate,
        activeCycleId: activeCycle ? activeCycle._id : null,
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // 7. Calculate today's exact state
    const activeStart = activeCycle ? activeCycle.lastPeriodStartDate : anchorStartDate;
    const todayCycleDay = Math.max(1, getDayDifference(activeStart, today) + 1);

    return res.status(201).json({
      success: true,
      message: 'Unique user onboarded successfully with all cycles persisted!',
      user: {
        _id: userProfile._id,
        userId: userProfile.userId,
        name: userProfile.name,
        email: userProfile.email,
        averageMenstrualCycleLength: userProfile.averageMenstrualCycleLength,
        averagePeriodDuration: userProfile.averagePeriodDuration,
      },
      currentLiveStateToday: {
        currentCycleNumber: activeCycle ? activeCycle.cycleNumber : 1,
        todayCycleDay,
        currentPhase: activeCycle ? activeCycle.currentPhase : 'Unknown',
        daysRemainingInCurrentCycle: activeCycle ? activeCycle.daysRemainingInCycle : 0,
        nextPeriodInDays: activeCycle ? activeCycle.nextPeriodIn : 0,
        nextPeriodStartDate: activeCycle ? activeCycle.nextPeriodStartDate : null,
        activeCycleStartDate: activeStart,
      },
      databaseSavedCycles: {
        totalCyclesSaved: allCyclesToSave.length + savedPredictedCycles.length,
        completedHistoryCount: allCyclesToSave.filter((c) => c.status === 'completed').length,
        activeCycle: activeCycle,
        predictedFutureCycles: savedPredictedCycles,
      },
      predictionMeta: {
        modelUsed: prediction.model_used,
        predictedCycleLength: predictedCycleLength,
        confidence: prediction.confidence_score,
        anomalyDetected: prediction.anomaly_detected,
        source: prediction.source,
      },
    });
  } catch (error) {
    console.error('[CycleController.onboardUser Error]:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to onboard user.',
      error: error.message,
    });
  }
};

/**
 * Get Unique User Profile
 * GET /api/cycles/user/:userId
 */
const getUserProfile = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await UserDB.findOne({ userId }).populate('activeCycleId');
    if (!user) {
      return res.status(404).json({ success: false, message: `User '${userId}' not found.` });
    }
    return res.status(200).json({ success: true, data: user });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Get All Unique Users
 * GET /api/cycles/users
 */
const getAllUsers = async (req, res) => {
  try {
    const users = await UserDB.find().sort({ createdAt: -1 });
    return res.status(200).json({ success: true, count: users.length, data: users });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * Log a new period / cycle start
 * POST /api/cycles/log
 */
const logCycle = async (req, res) => {
  try {
    const {
      userId,
      lastPeriodStartDate,
      averagePeriodDuration = 5,
      averageMenstrualCycleLength = 28,
      symptoms = [],
      notes = '',
    } = req.body;

    if (!userId || !lastPeriodStartDate) {
      return res.status(400).json({
        success: false,
        message: 'userId and lastPeriodStartDate are required fields.',
      });
    }

    const startDate = new Date(lastPeriodStartDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const currentCycleDay = Math.max(1, getDayDifference(startDate, today) + 1);

    const pastCycles = await CycleDB.find({ userId, status: { $in: ['completed', 'active'] } })
      .sort({ lastPeriodStartDate: -1 })
      .limit(6)
      .lean();

    const cycleLengthHistory = pastCycles.length
      ? pastCycles.map((c) => c.predictedCycleLength || c.averageMenstrualCycleLength || 28)
      : [Number(averageMenstrualCycleLength)];

    const periodDurationHistory = pastCycles.length
      ? pastCycles.map((c) => c.averagePeriodDuration || 5)
      : [Number(averagePeriodDuration)];

    const prediction = await PythonBridge.predictCycle({
      userId,
      lastPeriodStartDate: startDate,
      averageMenstrualCycleLength,
      averagePeriodDuration,
      currentCycleDay,
      cycleLengthHistory,
      periodDurationHistory,
      symptoms,
    });

    const predictedCycleLength = prediction.predicted_cycle_length || averageMenstrualCycleLength;

    const schedule = buildCycleSchedule(
      startDate,
      averagePeriodDuration,
      predictedCycleLength,
      prediction
    );

    await CycleDB.updateMany(
      { userId, status: 'active' },
      { $set: { status: 'completed' } }
    );

    const cycleRecord = new CycleDB({
      userId,
      cycleNumber: pastCycles.length + 1,
      lastPeriodStartDate: startDate,
      averagePeriodDuration,
      averageMenstrualCycleLength,
      predictedCycleLength,
      menstrualPhase: schedule.menstrualPhase,
      follicularPhase: schedule.follicularPhase,
      ovulationDate: schedule.ovulationDate,
      fertileWindow: schedule.fertileWindow,
      lutealPhase: schedule.lutealPhase,
      nextPeriodStartDate: schedule.nextPeriodStartDate,
      status: 'active',
      currentPhase: schedule.currentPhase,
      daysRemainingInCycle: schedule.daysRemainingInCycle,
      nextPeriodIn: schedule.nextPeriodIn,
      anomalyDetected: prediction.anomaly_detected || false,
      symptoms,
      notes,
    });

    const savedCycle = await cycleRecord.save();

    return res.status(201).json({
      success: true,
      message: 'Cycle logged successfully',
      data: savedCycle,
      predictionMeta: {
        source: prediction.source,
        confidence: prediction.confidence_score,
      },
    });
  } catch (error) {
    console.error('[CycleController.logCycle Error]:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to log cycle record.',
      error: error.message,
    });
  }
};

/**
 * Get active/current cycle details for a user
 * GET /api/cycles/current/:userId
 */
const getCurrentCycle = async (req, res) => {
  try {
    const { userId } = req.params;

    const currentCycle = await CycleDB.findOne({ userId, status: 'active' })
      .sort({ lastPeriodStartDate: -1 });

    if (!currentCycle) {
      return res.status(404).json({
        success: false,
        message: `No active cycle found for user: ${userId}`,
      });
    }

    return res.status(200).json({
      success: true,
      data: currentCycle,
    });
  } catch (error) {
    console.error('[CycleController.getCurrentCycle Error]:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve current cycle.',
      error: error.message,
    });
  }
};

/**
 * Get cycle history
 * GET /api/cycles/history/:userId
 */
const getCycleHistory = async (req, res) => {
  try {
    const { userId } = req.params;
    const { limit = 20, status } = req.query;

    const query = { userId };
    if (status) query.status = status;

    const history = await CycleDB.find(query)
      .sort({ lastPeriodStartDate: -1 })
      .limit(Number(limit));

    return res.status(200).json({
      success: true,
      count: history.length,
      data: history,
    });
  } catch (error) {
    console.error('[CycleController.getCycleHistory Error]:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve cycle records.',
      error: error.message,
    });
  }
};

/**
 * Get calendar view
 * GET /api/cycles/calendar/:userId
 */
const getCycleCalendar = async (req, res) => {
  try {
    const { userId } = req.params;

    const allCycles = await CycleDB.find({ userId })
      .sort({ lastPeriodStartDate: 1 });

    if (!allCycles || allCycles.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No cycle records found for user.',
      });
    }

    return res.status(200).json({
      success: true,
      userId,
      totalCycles: allCycles.length,
      calendarSchedule: allCycles,
    });
  } catch (error) {
    console.error('[CycleController.getCycleCalendar Error]:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate calendar schedule.',
      error: error.message,
    });
  }
};

/**
 * Direct ML Prediction without saving
 * POST /api/cycles/predict
 */
const directPredict = async (req, res) => {
  try {
    const prediction = await PythonBridge.predictCycle(req.body);
    return res.status(200).json({
      success: true,
      prediction,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Direct prediction failed.',
      error: error.message,
    });
  }
};

/**
 * Delete a cycle record
 * DELETE /api/cycles/:id
 */
const deleteCycle = async (req, res) => {
  try {
    const { id } = req.params;
    const deleted = await CycleDB.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Cycle record not found' });
    }
    return res.status(200).json({ success: true, message: 'Cycle record deleted successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

module.exports = {
  onboardUser,
  getUserProfile,
  getAllUsers,
  logCycle,
  getCurrentCycle,
  getCycleHistory,
  getCycleCalendar,
  directPredict,
  deleteCycle,
};
