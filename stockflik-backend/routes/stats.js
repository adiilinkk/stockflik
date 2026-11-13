const express = require('express');
const { getPublicStats } = require('../services/db');

const router = express.Router();

// GET /api/stats/public — no auth required.
// Returns aggregate platform stats safe for public display.

router.get('/public', async (req, res) => {
  try {
    const stats = await getPublicStats();
    return res.json({
      success:    true,
      ...stats,
      updated_at: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[stats] /public error:', err.message);
    return res.status(500).json({ success: false, error: 'Internal error' });
  }
});

module.exports = router;
