const CycleDB = require('../models/CycleDB');
const UserDB = require('../models/UserDB');
const PythonBridge = require('../Services/PythonBridge');
const {
  buildCycleSchedule,
  getDayDifference,
  toValidDate,
  startOfDay,
} = require('../utils/cycleSchedule');

const MAX_CYCLE_LEN = 60;
const MAX_HISTORY = 30;
const MAX_SYMPTOMS = 50;

const isFiniteNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

const clamp = (v, fallback, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const normalizeHistory = (arr, fallbackValue) => {
  const nums = Array.isArray(arr) ? arr.filter(isFiniteNum).map(Number) : [];
  return (nums.length > 0 ? nums : [fallbackValue]).slice(0, MAX_HISTORY);
};

const cleanSymptoms = (s) => (Array.isArray(s) ? s.slice(0, MAX_SYMPTOMS) : []);
const cleanNotes = (s) => (typeof s === 'string' ? s : '');

/**
 * Onboard Unique User & Project Cycle from Any Date
 * POST /api/cycles/onboard
 */
const onboardUser = async (req, res) => {
  try {
    const userId = typeof req.body.userId === 'string' ? req.body.userId.trim() : req.body.userId;
    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required for onboarding.' });
    }

    const name = typeof req.body.name === 'string' && req.body.name.trim() ? req.body.name.trim() : 'Anonymous User';
    const email = typeof req.body.email === 'string' && req.body.email.trim() ? req.body.email.trim().toLowerCase() : null;
    const avgCycleLen = clamp(req.body.averageMenstrualCycleLength, 28, 20, 50);
    const avgDuration = clamp(req.body.averagePeriodDuration, 5, 1, 20);
    const symptoms = cleanSymptoms(req.body.symptoms);
    const notes = cleanNotes(req.body.notes);

    const anchorStartDate = toValidDate(req.body.lastPeriodStartDate);
    const currentCycleDate = toValidDate(req.body.currentCycleDate);
    const currentCycleDay = clamp(req.body.currentCycleDay, 1, 1, MAX_CYCLE_LEN);

    // Check unique email constraint across different userIds
    if (email) {
      const existingEmailUser = await UserDB.findOne({ email, userId: { $ne: userId } });
      if (existingEmailUser) {
        return res.status(409).json({
          success: false,
          message: `Email '${email}' is already associated with another user.`,
        });
      }
    }

    // Determine anchor start date (accepts any custom date)
    let anchorDate;
    if (anchorStartDate) {
      anchorDate = anchorStartDate;
    } else if (currentCycleDate && Number.isFinite(currentCycleDay)) {
      anchorDate = new Date(currentCycleDate);
      anchorDate.setDate(anchorDate.getDate() - (currentCycleDay - 1));
    } else if (currentCycleDate) {
      anchorDate = currentCycleDate;
    } else {
      anchorDate = startOfDay(new Date());
    }
    anchorDate = startOfDay(anchorDate);

    // Aggregate sequence history for ML prediction
    const previousCycles = Array.isArray(req.body.previousCycles) ? req.body.previousCycles : [];
    const prevLengths = previousCycles.map((c) => Number(c && c.cycleLength)).filter(Number.isFinite);
    const prevDurations = previousCycles.map((c) => Number(c && c.periodDuration)).filter(Number.isFinite);

    const combinedCycleHistory = normalizeHistory(
      [...prevLengths, ...(Array.isArray(req.body.cycleLengthHistory) ? req.body.cycleLengthHistory : [])],
      avgCycleLen
    );
    const combinedDurationHistory = normalizeHistory(
      [...prevDurations, ...(Array.isArray(req.body.periodDurationHistory) ? req.body.periodDurationHistory : [])],
      avgDuration
    );

    // Trigger ML model for cycle length prediction
    const today = startOfDay(new Date());
    const dayDiffFromAnchor = Math.max(1, getDayDifference(anchorDate, today) + 1);

    const prediction = await PythonBridge.predictCycle({
      userId,
      lastPeriodStartDate: anchorDate,
      averageMenstrualCycleLength: avgCycleLen,
      averagePeriodDuration: avgDuration,
      currentCycleDay: dayDiffFromAnchor,
      cycleLengthHistory: combinedCycleHistory,
      periodDurationHistory: combinedDurationHistory,
      symptoms,
    });

    const predictedCycleLength = clamp(prediction.predicted_cycle_length, avgCycleLen, 20, 50);

    // Advance from historical anchor date forward through cycles up to today
    let plan = [];
    let cycleCursor = new Date(anchorDate);
    let cycleCounter = 1;
    let activeIndex = -1;

    while (cycleCursor <= today) {
      const schedule = buildCycleSchedule(cycleCursor, avgDuration, predictedCycleLength, prediction);
      const isCurrentActive = today >= cycleCursor && today < schedule.nextPeriodStartDate;
      const isPastCompleted = today >= schedule.nextPeriodStartDate;
      const status = isCurrentActive ? 'active' : isPastCompleted ? 'completed' : 'predicted';
      const currentPhase = isCurrentActive ? schedule.currentPhase : isPastCompleted ? 'Completed' : 'Upcoming';

      plan.push({
        userId,
        cycleNumber: cycleCounter,
        lastPeriodStartDate: cycleCursor,
        averagePeriodDuration: avgDuration,
        averageMenstrualCycleLength: avgCycleLen,
        predictedCycleLength,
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

      if (isCurrentActive) activeIndex = plan.length - 1;

      cycleCursor = schedule.nextPeriodStartDate;
      cycleCounter++;

      if (cycleCounter > MAX_CYCLE_LEN) break;
    }

    // Save 3 Future Predicted Cycles
    for (let i = 1; i <= 3; i++) {
      const fSchedule = buildCycleSchedule(cycleCursor, avgDuration, predictedCycleLength, {
        ovulation_day: predictedCycleLength - 14,
        fertile_window_start_day: predictedCycleLength - 14 - 5,
        fertile_window_end_day: predictedCycleLength - 14,
      });

      plan.push({
        userId,
        cycleNumber: cycleCounter,
        lastPeriodStartDate: cycleCursor,
        averagePeriodDuration: avgDuration,
        averageMenstrualCycleLength: predictedCycleLength,
        predictedCycleLength,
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

      cycleCursor = fSchedule.nextPeriodStartDate;
      cycleCounter++;
    }

    // Reconcile instead of wiping: upsert every planned cycle, and delete only
    // the rows that are no longer part of the plan AND are re-generated state
    // (predicted/active). Completed historical rows are never deleted.
    const planDates = plan.map((p) => p.lastPeriodStartDate);
    await Promise.all([
      CycleDB.bulkWrite(
        plan.map((doc) => ({
          updateOne: {
            filter: { userId, lastPeriodStartDate: doc.lastPeriodStartDate },
            update: { $set: doc },
            upsert: true,
          },
        }))
      ),
      CycleDB.deleteMany({
        userId,
        status: { $in: ['predicted', 'active'] },
        lastPeriodStartDate: { $nin: planDates },
      }),
    ]);

    const savedCycles = await CycleDB.find({ userId }).sort({ lastPeriodStartDate: 1 });

    const resolvedActiveIndex =
      activeIndex >= 0
        ? activeIndex
        : savedCycles.length
          ? savedCycles.length - 1
          : -1;
    const activeCycle = resolvedActiveIndex >= 0 ? savedCycles[resolvedActiveIndex] : null;

    // Ensure Unique User in UserDB (upsert ensures one single unique user document)
    const userUpdate = {
      $set: {
        name,
        averageMenstrualCycleLength: avgCycleLen,
        averagePeriodDuration: avgDuration,
        lastPeriodStartDate: anchorDate,
        activeCycleId: activeCycle ? activeCycle._id : null,
      },
    };
    if (email) userUpdate.$set.email = email;
    else userUpdate.$unset = { email: '' };

    const userProfile = await UserDB.findOneAndUpdate({ userId }, userUpdate, {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
    });

    // Calculate today's exact state
    const activeStart = activeCycle ? activeCycle.lastPeriodStartDate : anchorDate;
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
        totalCyclesSaved: savedCycles.length,
        completedHistoryCount: savedCycles.filter((c) => c.status === 'completed').length,
        activeCycle,
        predictedFutureCycles: savedCycles.filter((c) => c.status === 'predicted'),
      },
      predictionMeta: {
        modelUsed: prediction.model_used,
        predictedCycleLength,
        confidence: prediction.confidence_score,
        anomalyDetected: prediction.anomaly_detected,
        source: prediction.source,
      },
    });
  } catch (error) {
    console.error('[CycleController.onboardUser Error]:', error);
    if (error && error.code === 11000) {
      return res.status(409).json({ success: false, message: 'Duplicate email or user identifier.' });
    }
    return res.status(500).json({ success: false, message: 'Failed to onboard user.' });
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
    console.error('[CycleController.getUserProfile Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve user profile.' });
  }
};

/**
 * Get All Unique Users
 * GET /api/cycles/users
 * Returns only a safe, non-sensitive projection of user documents.
 */
const getAllUsers = async (req, res) => {
  try {
    const users = await UserDB.find()
      .sort({ createdAt: -1 })
      .select('userId name createdAt averageMenstrualCycleLength averagePeriodDuration');
    return res.status(200).json({ success: true, count: users.length, data: users });
  } catch (error) {
    console.error('[CycleController.getAllUsers Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve users.' });
  }
};

/**
 * Log a new period / cycle start
 * POST /api/cycles/log
 */
const logCycle = async (req, res) => {
  try {
    const userId = typeof req.body.userId === 'string' ? req.body.userId.trim() : req.body.userId;
    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required.' });
    }

    const startDate = toValidDate(req.body.lastPeriodStartDate);
    if (!startDate) {
      return res.status(400).json({ success: false, message: 'lastPeriodStartDate must be a valid date.' });
    }

    const today = startOfDay(new Date());
    if (startDate > today) {
      return res.status(400).json({ success: false, message: 'lastPeriodStartDate cannot be in the future.' });
    }

    const avgDuration = clamp(req.body.averagePeriodDuration, 5, 1, 20);
    const avgCycleLen = clamp(req.body.averageMenstrualCycleLength, 28, 20, 50);
    const symptoms = cleanSymptoms(req.body.symptoms);
    const notes = cleanNotes(req.body.notes);
    const currentCycleDay = Math.max(1, getDayDifference(startDate, today) + 1);

    const pastCycles = await CycleDB.find({ userId, status: { $in: ['completed', 'active'] } })
      .sort({ lastPeriodStartDate: -1 })
      .limit(MAX_HISTORY)
      .lean();

    const cycleLengthHistory =
      pastCycles.length > 0
        ? pastCycles.map((c) => c.predictedCycleLength || c.averageMenstrualCycleLength || 28)
        : [avgCycleLen];

    const periodDurationHistory =
      pastCycles.length > 0 ? pastCycles.map((c) => c.averagePeriodDuration || 5) : [avgDuration];

    const prediction = await PythonBridge.predictCycle({
      userId,
      lastPeriodStartDate: startDate,
      averageMenstrualCycleLength: avgCycleLen,
      averagePeriodDuration: avgDuration,
      currentCycleDay,
      cycleLengthHistory,
      periodDurationHistory,
      symptoms,
    });

    const predictedCycleLength = clamp(prediction.predicted_cycle_length, avgCycleLen, 20, 50);
    const schedule = buildCycleSchedule(startDate, avgDuration, predictedCycleLength, prediction);

    // cycleNumber = max existing + 1 (avoids collisions beyond the first 5)
    const maxCycleNum =
      pastCycles.length > 0 ? Math.max(...pastCycles.map((c) => c.cycleNumber || 0)) : 0;

    const cycleRecord = new CycleDB({
      userId,
      cycleNumber: maxCycleNum + 1,
      lastPeriodStartDate: startDate,
      averagePeriodDuration: avgDuration,
      averageMenstrualCycleLength: avgCycleLen,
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

    // Reconcile state: flip any other 'active' row to completed, then drop stale
    // predicted rows whose nextPeriodStartDate is at/before the new start date.
    const saveStartDate = startDate;
    await Promise.all([
      CycleDB.updateMany(
        { userId, status: 'active', _id: { $ne: savedCycle._id } },
        { $set: { status: 'completed' } }
      ),
      CycleDB.deleteMany({ userId, status: 'predicted', nextPeriodStartDate: { $lte: saveStartDate } }),
      UserDB.updateOne(
        { userId },
        {
          $set: {
            lastPeriodStartDate: saveStartDate,
            averageMenstrualCycleLength: avgCycleLen,
            averagePeriodDuration: avgDuration,
            activeCycleId: savedCycle._id,
          },
        },
        { upsert: true, setDefaultsOnInsert: true }
      ),
    ]);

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
    return res.status(500).json({ success: false, message: 'Failed to log cycle record.' });
  }
};

/**
 * Get active/current cycle details for a user
 * GET /api/cycles/current/:userId
 */
const getCurrentCycle = async (req, res) => {
  try {
    const { userId } = req.params;
    const currentCycle = await CycleDB.findOne({ userId, status: 'active' }).sort({
      lastPeriodStartDate: -1,
    });

    if (!currentCycle) {
      return res.status(404).json({
        success: false,
        message: `No active cycle found for user: ${userId}`,
      });
    }

    return res.status(200).json({ success: true, data: currentCycle });
  } catch (error) {
    console.error('[CycleController.getCurrentCycle Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve current cycle.' });
  }
};

/**
 * Get cycle history
 * GET /api/cycles/history/:userId
 */
const getCycleHistory = async (req, res) => {
  try {
    const { userId } = req.params;
    const { status } = req.query;

    if (req.query.limit !== undefined && req.query.limit !== '') {
      const rawLimit = Number(req.query.limit);
      if (!Number.isInteger(rawLimit) || rawLimit < 1) {
        return res.status(400).json({ success: false, message: 'limit must be a positive integer.' });
      }
      var limit = Math.min(rawLimit, 100);
    } else {
      var limit = 20;
    }

    const query = { userId };
    if (status) query.status = status;

    const history = await CycleDB.find(query).sort({ lastPeriodStartDate: -1 }).limit(limit);

    return res.status(200).json({ success: true, count: history.length, data: history });
  } catch (error) {
    console.error('[CycleController.getCycleHistory Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve cycle records.' });
  }
};

/**
 * Get calendar view
 * GET /api/cycles/calendar/:userId
 */
const getCycleCalendar = async (req, res) => {
  try {
    const { userId } = req.params;
    const allCycles = await CycleDB.find({ userId }).sort({ lastPeriodStartDate: 1 });

    if (!allCycles || allCycles.length === 0) {
      return res.status(404).json({ success: false, message: 'No cycle records found for user.' });
    }

    return res.status(200).json({
      success: true,
      userId,
      totalCycles: allCycles.length,
      calendarSchedule: allCycles,
    });
  } catch (error) {
    console.error('[CycleController.getCycleCalendar Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate calendar schedule.' });
  }
};

/**
 * Direct ML Prediction without saving
 * POST /api/cycles/predict
 */
const directPredict = async (req, res) => {
  try {
    // PythonBridge validates/normalizes the date, history, and symptom arrays.
    const prediction = await PythonBridge.predictCycle(req.body);
    return res.status(200).json({ success: true, prediction });
  } catch (error) {
    console.error('[CycleController.directPredict Error]:', error);
    return res.status(500).json({ success: false, message: 'Direct prediction failed.' });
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
    console.error('[CycleController.deleteCycle Error]:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete cycle record.' });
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