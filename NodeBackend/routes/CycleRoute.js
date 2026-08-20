const express = require('express');
const router = express.Router();
const {
  onboardUser,
  getUserProfile,
  getAllUsers,
  logCycle,
  getCurrentCycle,
  getCycleHistory,
  getCycleCalendar,
  directPredict,
  deleteCycle,
} = require('../controller/CycleController');

// 1. User Onboarding (Unique user + historical/current date prediction)
router.post('/onboard', onboardUser);

// 2. User profile query endpoints
router.get('/users', getAllUsers);
router.get('/user/:userId', getUserProfile);

// 3. Log subsequent new cycle / period start
router.post('/log', logCycle);

// 4. Direct ML Prediction test
router.post('/predict', directPredict);

// 5. Get current active cycle for user
router.get('/current/:userId', getCurrentCycle);

// 6. Get cycle history for user
router.get('/history/:userId', getCycleHistory);

// 7. Get multi-month calendar forecast for user
router.get('/calendar/:userId', getCycleCalendar);

// 8. Delete a cycle record by ID
router.delete('/:id', deleteCycle);

module.exports = router;
