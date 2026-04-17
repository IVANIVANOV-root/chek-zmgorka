/**
 * Прямые вызовы API lknpd.nalog.ru
 * Реализовано без npm-пакета для полного контроля над хранением токенов
 */

const fetch = require('node-fetch');
const { v4: uuidv4 } = require('uuid');

const BASE_URL = 'https://lknpd.nalog.ru/api/v1';

const DEFAULT_HEADERS = {
  'Content-Type': 'application/json',
  'Accept': 'application/json, text/plain, */*',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Referer': 'https://lknpd.nalog.ru/',
  'Origin': 'https://lknpd.nalog.ru'
};

function authHeaders(token) {
  return { ...DEFAULT_HEADERS, 'Authorization': `Bearer ${token}` };
}

function getNow() {
  return new Date().toISOString().replace('Z', '+03:00').slice(0, 19) + '+03:00';
}

// ─── Авторизация ─────────────────────────────────────────────────────────────

/**
 * Шаг 1: Запросить SMS-код
 * @returns {Promise<{challengeToken: string}>}
 */
async function startPhoneChallenge(phone) {
  const cleanPhone = String(phone).replace(/\D/g, '');
  const res = await fetch(`${BASE_URL}/auth/challenge/sms/start`, {
    method: 'POST',
    headers: DEFAULT_HEADERS,
    body: JSON.stringify({ phone: cleanPhone, requireTpToBeActive: true })
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`SMS start failed: ${res.status} ${text}`);
  }
  return res.json();
}

/**
 * Шаг 2: Подтвердить SMS-код
 * @returns {Promise<{token, refreshToken, tokenExpireIn, profile: {inn}}>}
 */
async function verifyPhoneChallenge(phone, challengeToken, code, deviceId) {
  const cleanPhone = String(phone).replace(/\D/g, '');
  const res = await fetch(`${BASE_URL}/auth/challenge/sms/verify`, {
    method: 'POST',
    headers: DEFAULT_HEADERS,
    body: JSON.stringify({
      phone: cleanPhone,
      challengeToken,
      code: String(code).trim(),
      deviceInfo: {
        appVersion: '1.0.0',
        metaDetails: {
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        sourceDeviceId: deviceId,
        sourceType: 'WEB'
      }
    })
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`SMS verify failed: ${res.status} ${text}`);
  }
  const data = await res.json();
  if (data.status === 'INVALID_CODE') {
    throw new Error('Неверный код из SMS');
  }
  return data;
}

/**
 * Обновить токен по refreshToken
 */
async function refreshAccessToken(refreshToken, inn, deviceId) {
  const res = await fetch(`${BASE_URL}/auth/token`, {
    method: 'POST',
    headers: DEFAULT_HEADERS,
    body: JSON.stringify({
      refreshToken,
      deviceInfo: {
        appVersion: '1.0.0',
        metaDetails: { userAgent: 'Mozilla/5.0' },
        sourceDeviceId: deviceId || inn,
        sourceType: 'WEB'
      }
    })
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token refresh failed: ${res.status} ${text}`);
  }
  return res.json();
}

// ─── Работа с доходами ────────────────────────────────────────────────────────

/**
 * Получить информацию о профиле
 */
async function getUserInfo(token) {
  const res = await fetch(`${BASE_URL}/user`, {
    headers: authHeaders(token)
  });
  if (!res.ok) throw new Error(`getUserInfo failed: ${res.status}`);
  return res.json();
}

/**
 * Зарегистрировать доход (выбить чек)
 * @param {string} token
 * @param {string} description
 * @param {number} amount
 * @param {'INDIVIDUAL'|'LEGAL_ENTITY'} clientType
 * @param {string} clientInn - ИНН юрлица (10 или 12 цифр), обязателен для LEGAL_ENTITY
 * @param {string} clientName - Название организации, обязательно для LEGAL_ENTITY
 */
async function addIncome(token, description, amount, clientType = 'INDIVIDUAL', clientInn = '', clientName = '') {
  const now = getNow();
  const amountNum = parseFloat(amount);
  const isLegal = clientType === 'LEGAL_ENTITY';

  const client = {
    contactPhone: null,
    displayName: isLegal ? clientName : null,
    incomeType: isLegal ? 'FROM_LEGAL_ENTITY' : 'FROM_INDIVIDUAL',
    inn: isLegal ? clientInn : null
  };

  const res = await fetch(`${BASE_URL}/income`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({
      operationTime: now,
      requestTime: now,
      services: [{ name: description, amount: amountNum, quantity: 1 }],
      totalAmount: amountNum,
      client,
      paymentType: 'CASH',
      ignoreMaxTotalIncomeRestriction: false
    })
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`addIncome failed: ${res.status} ${text}`);
  }
  return res.json();
}

// Допустимые причины отмены чека (строго по API ФНС)
const CANCEL_REASONS = {
  ERROR: 'Чек сформирован ошибочно',
  REFUND: 'Возврат средств'
};

/**
 * Отменить (аннулировать) чек
 * @param {string} token
 * @param {string} receiptUuid
 * @param {'ERROR'|'REFUND'} reason - причина: ERROR = ошибочный чек, REFUND = возврат
 */
async function cancelIncome(token, receiptUuid, reason = 'ERROR') {
  const now = getNow();
  const comment = CANCEL_REASONS[reason] || CANCEL_REASONS.ERROR;
  const res = await fetch(`${BASE_URL}/cancel`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({
      receiptUuid,
      comment,
      partnerCode: null,
      requestTime: now,
      operationTime: now
    })
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`cancelIncome failed: ${res.status} ${text}`);
  }
  return res.json();
}

module.exports.CANCEL_REASONS = CANCEL_REASONS;

/**
 * Получить PNG чека
 * @param {string} token
 * @param {string} inn - ИНН пользователя
 * @param {string} receiptUuid
 * @returns {Promise<Buffer>}
 */
async function getReceiptPng(token, inn, receiptUuid) {
  const res = await fetch(`${BASE_URL}/receipt/${inn}/${receiptUuid}/print`, {
    headers: authHeaders(token)
  });
  if (!res.ok) {
    throw new Error(`getReceiptPng failed: ${res.status}`);
  }
  const buf = await res.buffer();
  return buf;
}

/**
 * Получить JSON-статус чека из ФНС
 * @returns {Promise<object>} — объект с полями status, totalAmount и др.
 */
async function getReceiptInfo(token, inn, receiptUuid) {
  const res = await fetch(`${BASE_URL}/receipt/${inn}/${receiptUuid}/json`, {
    headers: authHeaders(token)
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`getReceiptInfo failed: ${res.status} ${text}`);
  }
  return res.json();
}

module.exports = {
  startPhoneChallenge,
  verifyPhoneChallenge,
  refreshAccessToken,
  getUserInfo,
  addIncome,
  cancelIncome,
  getReceiptPng,
  getReceiptInfo,
  generateDeviceId: () => uuidv4(),
  CANCEL_REASONS
};
