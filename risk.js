const db = require('./db');

// Compute the user's current risk based on recent activity and budgets.
function assessRisk(userId) {
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;

  const records = db.prepare(
    `SELECT * FROM GamblingRecords WHERE userId = ? ORDER BY createdAt DESC`
  ).all(userId);

  const budget = db.prepare(`SELECT * FROM Budgets WHERE userId = ?`).get(userId) || { daily: 0, weekly: 0, monthly: 0 };

  const within = (r, ms) => (now - new Date(r.createdAt + 'Z').getTime()) <= ms;

  const dailySpend = records.filter(r => within(r, dayMs)).reduce((s, r) => s + r.amountSpent, 0);
  const weeklySpend = records.filter(r => within(r, 7 * dayMs)).reduce((s, r) => s + r.amountSpent, 0);
  const monthlySpend = records.filter(r => within(r, 30 * dayMs)).reduce((s, r) => s + r.amountSpent, 0);

  let consecutiveLosses = 0;
  for (const r of records) {
    if (r.netResult < 0) consecutiveLosses++;
    else break;
  }

  const sessionsToday = records.filter(r => within(r, dayMs)).length;
  const durationToday = records.filter(r => within(r, dayMs)).reduce((s, r) => s + (r.sessionDuration || 0), 0);

  let score = 0;
  const reasons = [];

  if (budget.daily > 0 && dailySpend > budget.daily) { score += 25; reasons.push('Daily budget exceeded'); }
  if (budget.weekly > 0 && weeklySpend > budget.weekly) { score += 25; reasons.push('Weekly budget exceeded'); }
  if (budget.monthly > 0 && monthlySpend > budget.monthly) { score += 25; reasons.push('Monthly budget exceeded'); }
  if (consecutiveLosses >= 3) { score += 15; reasons.push(`${consecutiveLosses} consecutive losses`); }
  if (consecutiveLosses >= 6) { score += 10; }
  if (sessionsToday >= 5) { score += 10; reasons.push('High gambling frequency today'); }
  if (durationToday >= 240) { score += 10; reasons.push('Long gambling duration today'); }

  let level = 'Low';
  if (score >= 70) level = 'Critical';
  else if (score >= 45) level = 'High';
  else if (score >= 20) level = 'Moderate';

  db.prepare(`UPDATE Users SET riskLevel = ? WHERE id = ?`).run(level, userId);
  db.prepare(
    `INSERT INTO RiskAssessments (userId, riskLevel, score, reason) VALUES (?,?,?,?)`
  ).run(userId, level, score, reasons.join('; '));

  // Notifications
  if (budget.daily > 0 && dailySpend > budget.daily) {
    db.prepare(`INSERT INTO Notifications (userId, type, message) VALUES (?,?,?)`)
      .run(userId, 'warning', `You exceeded your daily budget (₱${budget.daily}). Spent: ₱${dailySpend.toFixed(2)}`);
  }
  if (budget.weekly > 0 && weeklySpend > budget.weekly) {
    db.prepare(`INSERT INTO Notifications (userId, type, message) VALUES (?,?,?)`)
      .run(userId, 'warning', `You exceeded your weekly gambling budget. Consider taking a 3-day cooldown period.`);
  }
  if (level === 'Critical') {
    db.prepare(`INSERT INTO Notifications (userId, type, message) VALUES (?,?,?)`)
      .run(userId, 'critical', `Critical risk behavior detected. A cooldown period is strongly recommended.`);
  }

  return {
    level, score, reasons,
    dailySpend, weeklySpend, monthlySpend,
    consecutiveLosses, sessionsToday, durationToday,
    budget
  };
}

module.exports = { assessRisk };
