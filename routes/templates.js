const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth } = require('./auth');

// GET /api/templates — список шаблонов пользователя
router.get('/', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT id, name, description, client_type, client_inn, client_name, created_at
    FROM templates WHERE user_id = ? ORDER BY name ASC
  `).all(req.session.userId);
  res.json(rows);
});

// POST /api/templates — создать шаблон
router.post('/', requireAuth, (req, res) => {
  const { name, description, client_type, client_inn, client_name } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Укажите название шаблона' });
  const clientType = client_type === 'LEGAL_ENTITY' ? 'LEGAL_ENTITY' : 'INDIVIDUAL';
  const cleanInn = String(client_inn || '').replace(/\D/g, '') || null;
  const cleanName = (client_name || '').trim() || null;
  const r = db.prepare(`
    INSERT INTO templates (user_id, name, description, client_type, client_inn, client_name)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(req.session.userId, name.trim(), (description || '').trim() || null, clientType, cleanInn, cleanName);
  res.json({ ok: true, id: r.lastInsertRowid });
});

// DELETE /api/templates/:id — удалить шаблон
router.delete('/:id', requireAuth, (req, res) => {
  const tpl = db.prepare('SELECT id FROM templates WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);
  if (!tpl) return res.status(404).json({ error: 'Шаблон не найден' });
  db.prepare('DELETE FROM templates WHERE id = ?').run(tpl.id);
  res.json({ ok: true });
});

module.exports = router;
