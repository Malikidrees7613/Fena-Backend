/**
 * Shared cycle date/phase utilities.
 *
 * Single source of truth for phase classification so the controller, the
 * fallback heuristic, and (by contract) the ML service all agree on boundary
 * days. All dates are normalized to local midnight.
 */

const addDays = (date, days) => {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  result.setDate(result.getDate() + days);
  return result;
};

const startOfDay = (date) => {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  return result;
};

const getDayDifference = (dateA, dateB) => {
  const d1 = startOfDay(dateA);
  const d2 = startOfDay(dateB);
  return Math.floor((d2.getTime() - d1.getTime()) / (1000 * 60 * 60 * 24));
};

/**
 * Validates a date input. Returns a normalized Date on success, or null when
 * the input is missing/invalid (never a silent `Invalid Date`).
 */
const toValidDate = (value) => {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return startOfDay(d);
};

/**
 * Classifies a 1-based cycle day into a phase string, given the cycle length
 * and period duration. Centers on ovulation day = cycleLen - 14 and the
 * 5.5-day fertile window surrounding it (5 days before through ovulation day).
 *
 * Boundary rules (deliberate, test-covered):
 *  - Days [1, duration]            -> Menstrual
 *  - Days in [ov-5, ov]            -> Ovulation (fertile)
 *  - Days (ov, cycleLen]           -> Luteal
 *  - Days after cycleLen           -> Late / Next Cycle Pending
 *  - Day 0 or negative             -> Pre-Cycle
 */
const classifyDayPhase = (currentCycleDay, cycleLength, periodDuration) => {
  const day = Number(currentCycleDay);
  const len = Number(cycleLength) || 28;
  const dur = Number(periodDuration) || 5;

  if (!Number.isFinite(day)) return 'Unknown';
  if (day <= 0) return 'Pre-Cycle';

  const ovulationDay = Math.max(1, len - 14);
  const fertileStart = Math.max(1, ovulationDay - 5);
  const fertileEnd = ovulationDay;

  if (day <= dur) return 'Menstrual';
  if (day >= fertileStart && day <= fertileEnd) return 'Ovulation';
  if (day <= len) return 'Luteal';
  return 'Late / Next Cycle Pending';
};

/**
 * Builds a full schedule (phase date ranges + tracking fields) for a single
 * cycle anchored at `startDateInput`. Used by the controller for persisted
 * cycles and aligns its `currentPhase` with `classifyDayPhase`.
 */
const buildCycleSchedule = (startDateInput, periodDuration, predictedCycleLength, prediction = {}) => {
  const startDate = toValidDate(startDateInput) || startOfDay(new Date());

  const duration = Number(periodDuration) || 5;
  const cycleLen = Number(predictedCycleLength) || 28;

  const ovulationDay = prediction.ovulation_day || Math.max(1, cycleLen - 14);
  const fertileStartDay = prediction.fertile_window_start_day || Math.max(1, ovulationDay - 5);
  const fertileEndDay = prediction.fertile_window_end_day || ovulationDay;

  const menstrualPhase = {
    startDate: new Date(startDate),
    endDate: addDays(startDate, Math.max(0, duration - 1)),
  };

  const follicularPhase = {
    startDate: addDays(startDate, duration),
    endDate: addDays(startDate, Math.max(duration, ovulationDay - 1)),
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
  const today = startOfDay(new Date());

  const currentCycleDay = Math.max(1, getDayDifference(startDate, today) + 1);
  const daysRemainingInCycle = Math.max(0, cycleLen - currentCycleDay);
  const nextPeriodIn = Math.max(0, getDayDifference(today, nextPeriodStartDate));

  let currentPhase;
  if (today < startDate) {
    currentPhase = 'Upcoming';
  } else if (today > lutealPhase.endDate) {
    currentPhase = 'Late / Next Cycle Pending';
  } else {
    currentPhase = classifyDayPhase(currentCycleDay, cycleLen, duration);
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

module.exports = {
  addDays,
  startOfDay,
  getDayDifference,
  toValidDate,
  classifyDayPhase,
  buildCycleSchedule,
};