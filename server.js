require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const db = require('./db');
const { sign, authMiddleware } = require('./auth');
const { assessRisk } = require('./risk');

const app = express();
app.use(cors());
app.use(express.json());

app.get('/api/health', (_, res) => res.json({ ok: true, name: 'BetWise API' }));

// ---- AUTH ----
app.post('/api/auth/register', (req, res) => {
  const { fullName, email, password } = req.body || {};
  if (!fullName || !email || !password) return res.status(400).json({ error: 'Missing fields' });
  try {
    const hash = bcrypt.hashSync(password, 10);
    const info = db.prepare(`INSERT INTO Users (fullName, email, password) VALUES (?,?,?)`)
      .run(fullName, email.toLowerCase(), hash);
    const user = db.prepare(`SELECT id, fullName, email, riskLevel FROM Users WHERE id = ?`).get(info.lastInsertRowid);
    db.prepare(`INSERT INTO Budgets (userId, daily, weekly, monthly) VALUES (?,0,0,0)`).run(user.id);
    res.json({ token: sign(user), user });
  } catch (e) {
    if (String(e).includes('UNIQUE')) return res.status(400).json({ error: 'Email already exists' });
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = db.prepare(`SELECT * FROM Users WHERE email = ?`).get((email || '').toLowerCase());
  if (!user || !bcrypt.compareSync(password || '', user.password)) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  const safe = { id: user.id, fullName: user.fullName, email: user.email, riskLevel: user.riskLevel };
  res.json({ token: sign(safe), user: safe });
});

app.get('/api/me', authMiddleware, (req, res) => {
  const user = db.prepare(`SELECT id, fullName, email, riskLevel, preferences FROM Users WHERE id = ?`).get(req.user.id);
  res.json(user);
});

// ---- BUDGETS ----
app.get('/api/budget', authMiddleware, (req, res) => {
  const b = db.prepare(`SELECT * FROM Budgets WHERE userId = ?`).get(req.user.id) || { daily: 0, weekly: 0, monthly: 0 };
  res.json(b);
});

app.post('/api/budget', authMiddleware, (req, res) => {
  const { daily = 0, weekly = 0, monthly = 0 } = req.body || {};
  const existing = db.prepare(`SELECT id FROM Budgets WHERE userId = ?`).get(req.user.id);
  if (existing) {
    db.prepare(`UPDATE Budgets SET daily=?, weekly=?, monthly=?, updatedAt=CURRENT_TIMESTAMP WHERE userId=?`)
      .run(daily, weekly, monthly, req.user.id);
  } else {
    db.prepare(`INSERT INTO Budgets (userId, daily, weekly, monthly) VALUES (?,?,?,?)`)
      .run(req.user.id, daily, weekly, monthly);
  }
  res.json({ ok: true });
});

// ---- RECORDS ----
app.get('/api/records', authMiddleware, (req, res) => {
  const rows = db.prepare(`SELECT * FROM GamblingRecords WHERE userId = ? ORDER BY createdAt DESC`).all(req.user.id);
  res.json(rows);
});

app.post('/api/records', authMiddleware, (req, res) => {
  const { category, platform = '', amountSpent = 0, amountWon = 0, sessionDuration = 0, notes = '' } = req.body || {};
  if (!category) return res.status(400).json({ error: 'Category required' });
  const net = Number(amountWon) - Number(amountSpent);
  db.prepare(
    `INSERT INTO GamblingRecords (userId, category, platform, amountSpent, amountWon, netResult, sessionDuration, notes)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(req.user.id, category, platform, Number(amountSpent), Number(amountWon), net, Number(sessionDuration), notes);
  const assessment = assessRisk(req.user.id);
  res.json({ ok: true, assessment });
});

app.delete('/api/records/:id', authMiddleware, (req, res) => {
  db.prepare(`DELETE FROM GamblingRecords WHERE id = ? AND userId = ?`).run(req.params.id, req.user.id);
  assessRisk(req.user.id);
  res.json({ ok: true });
});

// ---- ANALYTICS / RISK ----
app.get('/api/analytics', authMiddleware, (req, res) => {
  const records = db.prepare(`SELECT * FROM GamblingRecords WHERE userId = ?`).all(req.user.id);
  const totalSpent = records.reduce((s, r) => s + r.amountSpent, 0);
  const totalWon = records.reduce((s, r) => s + r.amountWon, 0);
  const net = totalWon - totalSpent;
  const byCategory = {};
  for (const r of records) {
    byCategory[r.category] = (byCategory[r.category] || 0) + r.amountSpent;
  }
  res.json({
    totalRecords: records.length,
    totalSpent, totalWon, net, byCategory
  });
});

app.get('/api/spending-trend', authMiddleware, (req, res) => {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const start = new Date(today.getTime() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const rows = db.prepare(
    `SELECT substr(createdAt, 1, 10) AS date, SUM(amountSpent) AS spent
     FROM GamblingRecords WHERE userId = ? AND createdAt >= ?
     GROUP BY substr(createdAt, 1, 10)`
  ).all(req.user.id, start);
  const totalsByDate = new Map(rows.map(row => [row.date, Number(row.spent) || 0]));
  const days = [];
  for (let offset = 0; offset < 7; offset++) {
    const date = new Date(today.getTime() - (6 - offset) * 24 * 60 * 60 * 1000);
    const key = date.toISOString().slice(0, 10);
    days.push({ date: key, spent: Number((totalsByDate.get(key) || 0).toFixed(2)) });
  }
  res.json({ days });
});

app.get('/api/risk', authMiddleware, (req, res) => {
  res.json(assessRisk(req.user.id));
});

// ---- PERSONALIZED RESPONSIBLE GAMBLING INSIGHTS ----
app.post('/api/insights', authMiddleware, (req, res) => {
  const risk = assessRisk(req.user.id);
  const suggestions = [];

  if (risk.level === 'Critical' || risk.level === 'High') {
    suggestions.push(`Your current activity is marked ${risk.level.toLowerCase()} risk${risk.reasons.length ? ` (${risk.reasons.join(', ')})` : ''}. Consider pausing gambling and talking with someone you trust.`);
  } else if (risk.level === 'Moderate') {
    suggestions.push(`Your current activity is marked moderate risk${risk.reasons.length ? ` (${risk.reasons.join(', ')})` : ''}. A break and a review of your limits may help.`);
  } else {
    suggestions.push('Your current activity is within the low-risk range of BetWise’s tracking rules. Keep checking your limits and take breaks.');
  }

  const exceeded = [];
  if (risk.budget.daily > 0 && risk.dailySpend > risk.budget.daily) exceeded.push('daily');
  if (risk.budget.weekly > 0 && risk.weeklySpend > risk.budget.weekly) exceeded.push('weekly');
  if (risk.budget.monthly > 0 && risk.monthlySpend > risk.budget.monthly) exceeded.push('monthly');
  if (exceeded.length) {
    suggestions.push(`You have exceeded your ${exceeded.join(', ')} limit. Consider stopping for now and adjusting your budget before your next session.`);
  } else if (![risk.budget.daily, risk.budget.weekly, risk.budget.monthly].some(limit => limit > 0)) {
    suggestions.push('You have not set spending limits yet. Consider setting daily, weekly, and monthly limits in the Budget page.');
  }

  if (risk.consecutiveLosses >= 3) {
    suggestions.push(`You have ${risk.consecutiveLosses} consecutive recorded losses. Avoid trying to win losses back; consider taking a cooldown.`);
  }
  if (risk.sessionsToday >= 5 || risk.durationToday >= 240) {
    suggestions.push('Your gambling activity today has been frequent or lengthy. Consider ending the session and doing something away from gambling.');
  }
  if (suggestions.length === 1 && risk.reasons.length === 0) {
    suggestions.push('BetWise only reflects the activity you record, so use this as a tracking aid rather than a full assessment.');
  }

  res.json({ insight: suggestions.slice(0, 3).join('\n\n') });
});

// ---- LOCAL PERSONAL PATTERN DETECTOR ----
app.get('/api/patterns', authMiddleware, (req, res) => {
  const dayMs = 24 * 60 * 60 * 1000;
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const recentStart = new Date(today.getTime() - 6 * dayMs);
  const historyStart = new Date(today.getTime() - 34 * dayMs);
  const toDateKey = date => date.toISOString().slice(0, 10);
  const records = db.prepare(
    `SELECT createdAt, amountSpent, sessionDuration
     FROM GamblingRecords WHERE userId = ? AND createdAt >= ? ORDER BY createdAt ASC`
  ).all(req.user.id, toDateKey(historyStart));

  const daily = new Map();
  for (let offset = 0; offset < 35; offset++) {
    const date = new Date(historyStart.getTime() + offset * dayMs);
    daily.set(toDateKey(date), { spend: 0, duration: 0, sessions: 0 });
  }
  for (const record of records) {
    const day = daily.get(String(record.createdAt).slice(0, 10));
    if (!day) continue;
    day.spend += Number(record.amountSpent) || 0;
    day.duration += Number(record.sessionDuration) || 0;
    day.sessions += 1;
  }

  const historyKeys = [...daily.keys()].filter(key => key < toDateKey(recentStart));
  const recentKeys = [...daily.keys()].filter(key => key >= toDateKey(recentStart));
  const activeHistoryDays = historyKeys.filter(key => daily.get(key).sessions > 0).length;
  const recentTotals = recentKeys.reduce((total, key) => {
    const day = daily.get(key);
    total.spend += day.spend;
    total.duration += day.duration;
    total.sessions += day.sessions;
    return total;
  }, { spend: 0, duration: 0, sessions: 0 });

  if (activeHistoryDays < 4) {
    return res.json({
      ready: false,
      message: 'Add activity over a few weeks to build a personal baseline. This detector needs at least four days with recorded sessions in the previous four weeks.',
      recent: {
        spend: Number(recentTotals.spend.toFixed(2)),
        duration: recentTotals.duration,
        sessions: recentTotals.sessions
      }
    });
  }

  const labels = [
    { key: 'spend', label: 'spending', format: value => `₱${value.toFixed(2)}` },
    { key: 'duration', label: 'total session time', format: value => `${Math.round(value)} minutes` },
    { key: 'sessions', label: 'session count', format: value => `${Math.round(value)} sessions` }
  ];
  const patterns = [];
  for (const metric of labels) {
    const samples = historyKeys.map(key => daily.get(key)[metric.key]);
    const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
    const variance = samples.reduce((sum, value) => sum + (value - mean) ** 2, 0) / samples.length;
    const weeklyAverage = mean * 7;
    const unusualThreshold = weeklyAverage + 2 * Math.sqrt(variance * 7);
    const recentValue = recentTotals[metric.key];
    if (recentValue > unusualThreshold && recentValue > weeklyAverage * 1.5) {
      patterns.push(`Your ${metric.label} over the last 7 days (${metric.format(recentValue)}) is higher than your recent personal baseline of about ${metric.format(weeklyAverage)} per week.`);
    }
  }

  res.json({
    ready: true,
    message: patterns.length
      ? patterns.join(' ')
      : 'No unusually high changes were detected compared with your recent personal baseline. Keep checking your limits and take breaks.',
    recent: {
      spend: Number(recentTotals.spend.toFixed(2)),
      duration: recentTotals.duration,
      sessions: recentTotals.sessions
    },
    baselineDays: activeHistoryDays
  });
});

// ---- NOTIFICATIONS ----
app.get('/api/notifications', authMiddleware, (req, res) => {
  res.json(db.prepare(`SELECT * FROM Notifications WHERE userId = ? ORDER BY createdAt DESC LIMIT 50`).all(req.user.id));
});

app.post('/api/notifications/read', authMiddleware, (req, res) => {
  db.prepare(`UPDATE Notifications SET read = 1 WHERE userId = ?`).run(req.user.id);
  res.json({ ok: true });
});

// ---- COOLDOWN ----
function getActiveCooldown(userId) {
  return db.prepare(`
    SELECT id, days, reason, createdAt,
      datetime(createdAt, '+' || days || ' days') AS endsAt
    FROM CooldownLogs
    WHERE userId = ?
      AND datetime(createdAt, '+' || days || ' days') > CURRENT_TIMESTAMP
    ORDER BY endsAt DESC
    LIMIT 1
  `).get(userId);
}

app.post('/api/cooldown', authMiddleware, (req, res) => {
  const body = req.body || {};
  const days = body.days === undefined ? 3 : Number(body.days);
  const reason = body.reason === undefined ? '' : body.reason;
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    return res.status(400).json({ error: 'Cooldown duration must be between 1 and 30 whole days.' });
  }
  if (typeof reason !== 'string' || reason.length > 200) {
    return res.status(400).json({ error: 'Cooldown reason must be 200 characters or fewer.' });
  }
  const activeCooldown = getActiveCooldown(req.user.id);
  if (activeCooldown) {
    return res.status(409).json({ error: `A cooldown is already active until ${activeCooldown.endsAt} UTC.` });
  }

  db.prepare(`INSERT INTO CooldownLogs (userId, days, reason) VALUES (?,?,?)`)
    .run(req.user.id, days, reason.trim());
  res.json({ ok: true });
});

app.get('/api/cooldown', authMiddleware, (req, res) => {
  res.json(db.prepare(`
    SELECT id, days, reason, createdAt,
      datetime(createdAt, '+' || days || ' days') AS endsAt
    FROM CooldownLogs
    WHERE userId = ?
    ORDER BY createdAt DESC
  `).all(req.user.id));
});

if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, () => console.log(`BetWise API running on http://localhost:${PORT}`));
}

module.exports = app;
