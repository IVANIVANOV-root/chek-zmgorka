const express = require('express');
const session = require('express-session');
const path = require('path');

// Инициализируем БД при старте
require('./db');

const authRouter = require('./routes/auth');
const nalogRouter = require('./routes/nalog');
const receiptsRouter = require('./routes/receipts');
const templatesRouter = require('./routes/templates');

const app = express();
const PORT = process.env.PORT || 3026;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Сессии
app.use(session({
  secret: process.env.SESSION_SECRET || 'change-me-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: false,
    httpOnly: true,
    maxAge: 7 * 24 * 60 * 60 * 1000 // 7 дней
  }
}));

// Статика
app.use(express.static(path.join(__dirname, 'public')));

// API маршруты
app.use('/api/auth', authRouter);
app.use('/api/nalog', nalogRouter);
app.use('/api/receipts', receiptsRouter);
app.use('/api/templates', templatesRouter);

// Страницы
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/dashboard', (req, res) => {
  if (!req.session.userId) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
});

app.get('/admin', (req, res) => {
  if (!req.session.userId || !req.session.isAdmin) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`chek.zmgorka.ru запущен на порту ${PORT}`);
});
