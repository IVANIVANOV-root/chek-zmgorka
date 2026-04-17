const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const db = require('../db');
const nalogApi = require('../nalog-api');
const { requireAuth } = require('./auth');
const { getValidToken } = require('./nalog');

// Директория для PNG чеков
const RECEIPTS_DIR = path.join(__dirname, '..', 'data', 'receipts');

// Telegram relay (192.168.28.43:3036 — Python + Xray SOCKS5)
const TG_RELAY_URL = 'http://192.168.28.43:3036/notify';
// Телефон пользователя, для которого отправляем уведомления
const NOTIFY_PHONE = '79501907961';

async function sendTgNotify(text) {
  try {
    await require('node-fetch')(TG_RELAY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      timeout: 5000
    });
  } catch (e) {
    console.error('TG notify error:', e.message);
  }
}

function getReceiptPath(userId, saleId) {
  const userDir = path.join(RECEIPTS_DIR, String(userId));
  if (!fs.existsSync(userDir)) fs.mkdirSync(userDir, { recursive: true });
  return path.join(userDir, `${saleId}.png`);
}

// GET /api/receipts — список продаж пользователя
router.get('/', requireAuth, (req, res) => {
  const sales = db.prepare(`
    SELECT id, description, amount, client_type, client_inn, client_name,
           receipt_uuid, status, cancel_comment, cancelled_at, created_at,
           CASE WHEN receipt_png_path IS NOT NULL THEN 1 ELSE 0 END as has_png
    FROM sales
    WHERE user_id = ?
    ORDER BY created_at DESC
  `).all(req.session.userId);

  res.json(sales);
});

// GET /api/receipts/tax — налоговый отчёт за период
router.get('/tax', requireAuth, (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) {
    return res.status(400).json({ error: 'Укажите параметры from и to (YYYY-MM-DD)' });
  }

  const rows = db.prepare(`
    SELECT client_type, SUM(amount) as total, COUNT(*) as count
    FROM sales
    WHERE user_id = ?
      AND status = 'approved'
      AND date(created_at) >= date(?)
      AND date(created_at) <= date(?)
    GROUP BY client_type
  `).all(req.session.userId, from, to);

  let individual = { count: 0, total: 0, tax: 0 };
  let legal = { count: 0, total: 0, tax: 0 };

  for (const row of rows) {
    if (row.client_type === 'LEGAL_ENTITY') {
      legal = { count: row.count, total: row.total, tax: Math.round(row.total * 0.06 * 100) / 100 };
    } else {
      individual = { count: row.count, total: row.total, tax: Math.round(row.total * 0.04 * 100) / 100 };
    }
  }

  res.json({
    period: { from, to },
    individual,
    legal,
    total_sales: individual.total + legal.total,
    total_tax: Math.round((individual.tax + legal.tax) * 100) / 100
  });
});

// POST /api/receipts — создать продажу и выбить чек
router.post('/', requireAuth, async (req, res) => {
  const { description, amount, client_type, client_inn, client_name } = req.body;
  const clientType = client_type === 'LEGAL_ENTITY' ? 'LEGAL_ENTITY' : 'INDIVIDUAL';

  if (!description || !description.trim()) {
    return res.status(400).json({ error: 'Укажите описание' });
  }
  if (!amount || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
    return res.status(400).json({ error: 'Укажите корректную сумму' });
  }
  if (clientType === 'LEGAL_ENTITY') {
    const inn = String(client_inn || '').replace(/\D/g, '');
    if (!inn || (inn.length !== 10 && inn.length !== 12)) {
      return res.status(400).json({ error: 'ИНН юрлица должен содержать 10 или 12 цифр' });
    }
    if (!client_name || !client_name.trim()) {
      return res.status(400).json({ error: 'Укажите название организации' });
    }
  }

  const token = await getValidToken(req.session.userId);
  if (!token) {
    return res.status(403).json({ error: 'Необходимо подключить учётную запись ФНС' });
  }

  const nalogSession = db.prepare('SELECT inn FROM nalog_sessions WHERE user_id = ?').get(req.session.userId);

  const cleanInn = clientType === 'LEGAL_ENTITY' ? String(client_inn).replace(/\D/g, '') : null;
  const cleanName = clientType === 'LEGAL_ENTITY' ? client_name.trim() : null;

  const insertResult = db.prepare(`
    INSERT INTO sales (user_id, description, amount, client_type, client_inn, client_name, status)
    VALUES (?, ?, ?, ?, ?, ?, 'pending')
  `).run(req.session.userId, description.trim(), parseFloat(amount), clientType, cleanInn, cleanName);

  const saleId = insertResult.lastInsertRowid;

  try {
    const incomeData = await nalogApi.addIncome(
      token, description.trim(), parseFloat(amount), clientType, cleanInn, cleanName
    );

    if (!incomeData.approvedReceiptUuid) {
      db.prepare("UPDATE sales SET status = 'error' WHERE id = ?").run(saleId);
      return res.status(500).json({ error: 'ФНС не вернула UUID чека: ' + JSON.stringify(incomeData) });
    }

    const receiptUuid = incomeData.approvedReceiptUuid;

    // Скачиваем PNG чека
    let pngPath = null;
    try {
      const pngBuffer = await nalogApi.getReceiptPng(token, nalogSession?.inn || '', receiptUuid);
      pngPath = getReceiptPath(req.session.userId, saleId);
      fs.writeFileSync(pngPath, pngBuffer);
    } catch (pngErr) {
      console.error('PNG download error:', pngErr.message);
      // Чек выбит, но PNG не скачался — не критично
    }

    // Обновляем запись
    db.prepare(`
      UPDATE sales SET
        receipt_uuid = ?,
        receipt_png_path = ?,
        status = 'approved'
      WHERE id = ?
    `).run(receiptUuid, pngPath, saleId);

    // Telegram уведомление для нужного пользователя
    const nalogInfo = db.prepare('SELECT phone FROM nalog_sessions WHERE user_id = ?').get(req.session.userId);
    if (nalogInfo && nalogInfo.phone.replace(/\D/g,'') === NOTIFY_PHONE) {
      const clientTypeLabel = clientType === 'LEGAL_ENTITY' ? 'Юрлицо' : 'Физлицо';
      const amountFmt = parseFloat(amount).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const taxRate = clientType === 'LEGAL_ENTITY' ? 0.06 : 0.04;
      const taxAmt = Math.round(parseFloat(amount) * taxRate * 100) / 100;
      const taxFmt = taxAmt.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      let msg = `<b>Новая продажа — ЧЕК</b>\n\n`;
      msg += `<b>Описание:</b> ${description.trim()}\n`;
      msg += `<b>Сумма:</b> ${amountFmt} ₽\n`;
      msg += `<b>Покупатель:</b> ${clientTypeLabel}`;
      if (clientType === 'LEGAL_ENTITY' && cleanName) msg += ` — ${cleanName}`;
      msg += `\n<b>Налог (${taxRate*100}%):</b> ${taxFmt} ₽`;
      sendTgNotify(msg); // fire-and-forget
    }

    res.json({
      ok: true,
      saleId,
      receiptUuid,
      hasPng: !!pngPath
    });
  } catch (err) {
    console.error('addIncome error:', err.message);
    db.prepare("UPDATE sales SET status = 'error' WHERE id = ?").run(saleId);
    res.status(500).json({ error: 'Ошибка при формировании чека: ' + err.message });
  }
});

// GET /api/receipts/:id/png — скачать PNG чека
router.get('/:id/png', requireAuth, (req, res) => {
  const sale = db.prepare('SELECT * FROM sales WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);

  if (!sale) return res.status(404).json({ error: 'Продажа не найдена' });
  if (!sale.receipt_png_path || !fs.existsSync(sale.receipt_png_path)) {
    return res.status(404).json({ error: 'PNG чека недоступен' });
  }

  const nalogSess = db.prepare('SELECT last_name FROM nalog_sessions WHERE user_id = ?').get(sale.user_id);
  const lastName = nalogSess?.last_name || '';
  const d = new Date(sale.created_at);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const namePart = lastName ? `_${lastName}` : `_${sale.user_id}`;
  const filename = `Чек${namePart}_${dd}_${mm}_${yyyy}.png`;
  const filenameAscii = `Chek${lastName ? '_' + lastName.replace(/[^a-zA-Zа-яёА-ЯЁ0-9_-]/g, '') : '_' + sale.user_id}_${dd}_${mm}_${yyyy}.png`;
  res.setHeader('Content-Disposition', `attachment; filename="${filenameAscii}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('Content-Type', 'image/png');
  res.sendFile(sale.receipt_png_path);
});

// POST /api/receipts/:id/cancel — отменить чек
router.post('/:id/cancel', requireAuth, async (req, res) => {
  const sale = db.prepare('SELECT * FROM sales WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);

  if (!sale) return res.status(404).json({ error: 'Продажа не найдена' });
  if (sale.status !== 'approved') {
    return res.status(400).json({ error: 'Можно отменить только одобренный чек' });
  }

  const token = await getValidToken(req.session.userId);
  if (!token) {
    return res.status(403).json({ error: 'Необходимо подключить учётную запись ФНС' });
  }

  const reason = req.body.reason || 'ERROR'; // 'ERROR' | 'REFUND'
  const { CANCEL_REASONS } = nalogApi;
  const comment = CANCEL_REASONS[reason] || CANCEL_REASONS.ERROR;

  try {
    await nalogApi.cancelIncome(token, sale.receipt_uuid, reason);

    db.prepare(`
      UPDATE sales SET
        status = 'cancelled',
        cancel_comment = ?,
        cancelled_at = datetime('now')
      WHERE id = ?
    `).run(comment, sale.id);

    res.json({ ok: true });
  } catch (err) {
    console.error('cancelIncome error:', err.message);
    res.status(500).json({ error: 'Ошибка при отмене чека: ' + err.message });
  }
});

// GET /api/receipts/:id/status — проверить статус чека в ФНС
router.get('/:id/status', requireAuth, async (req, res) => {
  const sale = db.prepare('SELECT * FROM sales WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);
  if (!sale) return res.status(404).json({ error: 'Продажа не найдена' });
  if (!sale.receipt_uuid) return res.status(400).json({ error: 'UUID чека отсутствует' });

  const token = await getValidToken(req.session.userId);
  if (!token) return res.status(403).json({ error: 'Нет подключения к ФНС' });

  const nalogSession = db.prepare('SELECT inn FROM nalog_sessions WHERE user_id = ?').get(req.session.userId);

  try {
    const info = await nalogApi.getReceiptInfo(token, nalogSession?.inn || '', sale.receipt_uuid);
    // Синхронизируем статус в локальной БД если изменился
    const fnsStatus = info?.status;
    if (fnsStatus === 'CANCEL' && sale.status !== 'cancelled') {
      db.prepare("UPDATE sales SET status = 'cancelled', cancelled_at = datetime('now') WHERE id = ?").run(sale.id);
    }
    res.json({ ok: true, fns_data: info, local_status: sale.status });
  } catch (err) {
    res.status(500).json({ error: 'Ошибка запроса к ФНС: ' + err.message });
  }
});

// DELETE /api/receipts/:id — удалить запись из базы
router.delete('/:id', requireAuth, (req, res) => {
  const sale = db.prepare('SELECT * FROM sales WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);

  if (!sale) return res.status(404).json({ error: 'Продажа не найдена' });

  // Удаляем PNG если есть
  if (sale.receipt_png_path && fs.existsSync(sale.receipt_png_path)) {
    try { fs.unlinkSync(sale.receipt_png_path); } catch {}
  }

  db.prepare('DELETE FROM sales WHERE id = ?').run(sale.id);
  res.json({ ok: true });
});

module.exports = router;
