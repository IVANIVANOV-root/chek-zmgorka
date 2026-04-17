const express = require('express');
const router = express.Router();
const db = require('../db');
const nalogApi = require('../nalog-api');
const { requireAuth } = require('./auth');

// Временное хранилище challenge токенов (в памяти, живут 5 минут)
const challengeStore = new Map();

/**
 * Получить актуальный токен ФНС для пользователя.
 * Автоматически обновляет если истёк.
 */
async function getValidToken(userId) {
  const session = db.prepare('SELECT * FROM nalog_sessions WHERE user_id = ?').get(userId);
  if (!session) return null;

  const expireIn = new Date(session.token_expire_in);
  const now = new Date();
  const fiveMinutes = 5 * 60 * 1000;

  if (expireIn - now > fiveMinutes) {
    return session.token;
  }

  // Токен истекает — обновляем
  try {
    const refreshed = await nalogApi.refreshAccessToken(
      session.refresh_token,
      session.inn,
      session.device_id
    );
    db.prepare(`
      UPDATE nalog_sessions SET
        token = ?,
        refresh_token = ?,
        token_expire_in = ?,
        updated_at = datetime('now')
      WHERE user_id = ?
    `).run(
      refreshed.token,
      refreshed.refreshToken || session.refresh_token,
      refreshed.tokenExpireIn,
      userId
    );
    return refreshed.token;
  } catch (err) {
    console.error('Token refresh error:', err.message);
    // Токен невалиден — удаляем сессию
    db.prepare('DELETE FROM nalog_sessions WHERE user_id = ?').run(userId);
    return null;
  }
}

module.exports.getValidToken = getValidToken;

// GET /api/nalog/status
router.get('/status', requireAuth, (req, res) => {
  const session = db.prepare('SELECT phone, inn FROM nalog_sessions WHERE user_id = ?').get(req.session.userId);
  if (!session) {
    return res.json({ connected: false });
  }
  res.json({ connected: true, phone: session.phone, inn: session.inn });
});

// POST /api/nalog/phone-start — запросить SMS
router.post('/phone-start', requireAuth, async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Укажите номер телефона' });

  const cleanPhone = String(phone).replace(/\D/g, '');
  if (cleanPhone.length < 10) return res.status(400).json({ error: 'Неверный формат номера' });

  try {
    const data = await nalogApi.startPhoneChallenge(cleanPhone);
    if (!data.challengeToken) {
      return res.status(400).json({ error: 'Не удалось отправить SMS. Возможно, номер не зарегистрирован в системе самозанятых.' });
    }

    // Сохраняем challenge на 5 минут
    const key = `${req.session.userId}:${cleanPhone}`;
    challengeStore.set(key, {
      challengeToken: data.challengeToken,
      phone: cleanPhone,
      expireAt: Date.now() + 5 * 60 * 1000
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('phone-start error:', err.message);
    res.status(500).json({ error: 'Ошибка при отправке SMS: ' + err.message });
  }
});

// POST /api/nalog/phone-verify — подтвердить SMS-код
router.post('/phone-verify', requireAuth, async (req, res) => {
  const { phone, code } = req.body;
  if (!phone || !code) return res.status(400).json({ error: 'Укажите телефон и код' });

  const cleanPhone = String(phone).replace(/\D/g, '');
  const key = `${req.session.userId}:${cleanPhone}`;
  const challenge = challengeStore.get(key);

  if (!challenge || Date.now() > challenge.expireAt) {
    challengeStore.delete(key);
    return res.status(400).json({ error: 'Срок действия кода истёк. Запросите SMS повторно.' });
  }

  const deviceId = nalogApi.generateDeviceId();

  try {
    const authData = await nalogApi.verifyPhoneChallenge(
      cleanPhone,
      challenge.challengeToken,
      code,
      deviceId
    );

    if (!authData.token) {
      return res.status(400).json({ error: 'Не удалось авторизоваться. Проверьте код.' });
    }

    const inn      = authData.profile?.inn      || authData.inn      || '';
    let   lastName = authData.profile?.lastName || authData.lastName || '';

    // Если фамилия не пришла в verify — запрашиваем профиль отдельно
    if (!lastName) {
      try {
        const userInfo = await nalogApi.getUserInfo(authData.token);
        lastName = userInfo.lastName || userInfo.profile?.lastName || '';
      } catch (e) {
        console.error('getUserInfo error:', e.message);
      }
    }

    // Сохраняем/обновляем сессию ФНС
    const existing = db.prepare('SELECT id FROM nalog_sessions WHERE user_id = ?').get(req.session.userId);
    if (existing) {
      db.prepare(`
        UPDATE nalog_sessions SET
          phone = ?, inn = ?, token = ?, refresh_token = ?,
          token_expire_in = ?, device_id = ?, last_name = ?, updated_at = datetime('now')
        WHERE user_id = ?
      `).run(cleanPhone, inn, authData.token, authData.refreshToken, authData.tokenExpireIn, deviceId, lastName || null, req.session.userId);
    } else {
      db.prepare(`
        INSERT INTO nalog_sessions (user_id, phone, inn, token, refresh_token, token_expire_in, device_id, last_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(req.session.userId, cleanPhone, inn, authData.token, authData.refreshToken, authData.tokenExpireIn, deviceId, lastName || null);
    }

    challengeStore.delete(key);
    res.json({ ok: true, phone: cleanPhone, inn });
  } catch (err) {
    console.error('phone-verify error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// POST /api/nalog/disconnect — отключить ФНС сессию
router.post('/disconnect', requireAuth, (req, res) => {
  db.prepare('DELETE FROM nalog_sessions WHERE user_id = ?').run(req.session.userId);
  res.json({ ok: true });
});

router.getValidToken = getValidToken;
module.exports = router;
