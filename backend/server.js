const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(express.json());
app.use(cors());

// Konfiguracja połączenia z MySQL
const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'task_helpdesk'
};

// Middleware do logowania
app.use((req, res, next) => {
  console.log('=== DEBUG REQUEST ===');
  console.log('URL:', req.url);
  console.log('Method:', req.method);
  console.log('Authorization header:', req.headers.authorization);
  next();
});

// Middleware do autentykacji
const authenticateToken = (req, res, next) => {
  console.log('=== AUTH MIDDLEWARE ===');
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  console.log('Token:', token);

  if (!token) {
    console.log('Brak tokena - 401');
    return res.sendStatus(401);
  }

  jwt.verify(token, process.env.JWT_SECRET || 'secret', (err, user) => {
    if (err) {
      console.log('Błąd weryfikacji tokena:', err.message);
      return res.sendStatus(403);
    }
    console.log('User z tokena:', user);
    req.user = user;
    next();
  });
};

// POŁĄCZENIE Z BAZĄ
let pool;
async function initDB() {
  try {
    pool = mysql.createPool(dbConfig);
    console.log('Połączono z MySQL');
    
    // Test połączenia i inicjalizacja domyślnych tagów
    const connection = await pool.getConnection();
    
    // Sprawdź czy tabela tags istnieje
    const [tables] = await connection.execute(`
      SELECT TABLE_NAME 
      FROM INFORMATION_SCHEMA.TABLES 
      WHERE TABLE_SCHEMA = '${dbConfig.database}' 
      AND TABLE_NAME = 'tags'
    `);
    
    if (tables.length === 0) {
      console.log('Tabela tags nie istnieje!');
    } else {
      // Sprawdź czy są tagi, jeśli nie - dodaj domyślne
      const [existingTags] = await connection.execute('SELECT * FROM tags');
      if (existingTags.length === 0) {
        console.log('Brak tagów, dodaję domyślne...');
        const defaultTags = ['bug', 'feature', 'urgent', 'ui', 'database'];
        for (const tagName of defaultTags) {
          await connection.execute('INSERT INTO tags (name) VALUES (?)', [tagName]);
        }
        console.log('Dodano domyślne tagi');
      }
    }
    
    connection.release();
  } catch (error) {
    console.error('Błąd połączenia z MySQL:', error);
  }
}

// REJESTRACJA
app.post('/register', async (req, res) => {
  try {
    const { email, password, first_name, last_name } = req.body;
    const connection = await pool.getConnection();
    
    // Sprawdź czy użytkownik już istnieje
    const [existing] = await connection.execute(
      'SELECT id FROM users WHERE email = ?', [email]
    );
    
    if (existing.length > 0) {
      return res.status(400).json({ error: 'Użytkownik już istnieje' });
    }

    // Hashowanie hasła
    const hashedPassword = await bcrypt.hash(password, 10);
    
    // Dodaj użytkownika
    const [result] = await connection.execute(
      `INSERT INTO users (email, password_hash, first_name, last_name, role, created_at) 
       VALUES (?, ?, ?, ?, 'user', NOW())`,
      [email, hashedPassword, first_name, last_name]
    );

    connection.release();
    res.status(201).json({ message: 'Użytkownik utworzony' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// LOGOWANIE
app.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const connection = await pool.getConnection();
    
    // Znajdź użytkownika
    const [users] = await connection.execute(
      'SELECT * FROM users WHERE email = ?', [email]
    );
    
    if (users.length === 0) {
      return res.status(400).json({ error: 'Nieprawidłowe dane' });
    }

    const user = users[0];
    
    // Sprawdź hasło
    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) {
      return res.status(400).json({ error: 'Nieprawidłowe dane' });
    }

    // Generuj token JWT
    const token = jwt.sign(
      { 
        id: user.id, 
        email: user.email, 
        role: user.role,
        userId: user.id // Dodaj userId dla kompatybilności
      },
      process.env.JWT_SECRET || 'secret',
      { expiresIn: '24h' }
    );

    connection.release();
    res.json({ accessToken: token });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// TICKETY - POBRANIE WSZYSTKICH
app.get('/tickets', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [tickets] = await connection.execute(`
      SELECT 
        t.*, 
        GROUP_CONCAT(tags.name) as tag_names,
        GROUP_CONCAT(tags.id) as tag_ids
      FROM tickets t
      LEFT JOIN ticket_tags tt ON t.id = tt.ticket_id
      LEFT JOIN tags ON tt.tag_id = tags.id
      GROUP BY t.id
    `);
    
    // Przekształć dane do formatu expected przez frontend
    const formattedTickets = tickets.map(ticket => ({
      ...ticket,
      tags: ticket.tag_names ? ticket.tag_names.split(',') : []
    }));
    
    connection.release();
    res.json(formattedTickets);
  } catch (error) {
    console.error('Błąd pobierania ticketów:', error);
    res.status(500).json({ error: error.message });
  }
});

// TICKETY - DODANIE
app.post('/tickets', authenticateToken, async (req, res) => {
  try {
    const { title, description, tags } = req.body;
    const connection = await pool.getConnection();
    
    console.log('Dodawanie ticketu:', { title, description, tags, userId: req.user.id });
    
    // Dodaj ticket
    const [result] = await connection.execute(
      `INSERT INTO tickets (user_id, title, description, status, created_at) 
       VALUES (?, ?, ?, 'open', NOW())`,
      [req.user.id, title, description]
    );

    const ticketId = result.insertId;

    // Dodaj tagi jeśli są
    if (tags && tags.length > 0) {
      console.log('Dodawanie tagów do ticketu:', tags);
      for (const tagId of tags) {
        await connection.execute(
          'INSERT INTO ticket_tags (ticket_id, tag_id) VALUES (?, ?)',
          [ticketId, tagId]
        );
      }
    }

    connection.release();
    res.status(201).json({ 
      id: ticketId, 
      message: 'Ticket dodany',
      title,
      description,
      tags
    });
  } catch (error) {
    console.error('Błąd dodawania ticketu:', error);
    res.status(500).json({ error: error.message });
  }
});

// TICKETY - USUNIĘCIE
app.delete('/tickets/:id', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await connection.execute('DELETE FROM ticket_tags WHERE ticket_id = ?', [req.params.id]);
    await connection.execute('DELETE FROM tickets WHERE id = ?', [req.params.id]);
    connection.release();
    res.json({ message: 'Ticket usunięty' });
  } catch (error) {
    console.error('Błąd usuwania ticketu:', error);
    res.status(500).json({ error: error.message });
  }
});

// TAGI - POBRANIE WSZYSTKICH (Z FALLBACK)
app.get('/tags', async (req, res) => {
  try {
    console.log('Pobieranie tagów...');
    const connection = await pool.getConnection();
    
    try {
      const [tags] = await connection.execute('SELECT * FROM tags ORDER BY name');
      connection.release();
      
      console.log('Znalezione tagi:', tags);
      
      if (tags.length === 0) {
        // Jeśli brak tagów, zwróć domyślne
        const defaultTags = [
          { id: 1, name: 'bug' },
          { id: 2, name: 'feature' },
          { id: 3, name: 'urgent' },
          { id: 4, name: 'ui' },
          { id: 5, name: 'database' }
        ];
        return res.json(defaultTags);
      }
      
      res.json(tags);
    } catch (dbError) {
      console.log('Błąd bazy przy pobieraniu tagów, zwracam domyślne...');
      // Jeśli błąd (tabela nie istnieje), zwróć domyślne tagi
      const defaultTags = [
        { id: 1, name: 'bug' },
        { id: 2, name: 'feature' },
        { id: 3, name: 'urgent' },
        { id: 4, name: 'ui' },
        { id: 5, name: 'database' }
      ];
      res.json(defaultTags);
    }
  } catch (error) {
    console.error('Błąd pobierania tagów:', error);
    // Zawsze zwróć przynajmniej domyślne tagi
    res.json([
      { id: 1, name: 'bug' },
      { id: 2, name: 'feature' },
      { id: 3, name: 'urgent' },
      { id: 4, name: 'ui' },
      { id: 5, name: 'database' }
    ]);
  }
});

// HEALTH CHECK - test połączenia z bazą
app.get('/health', async (req, res) => {
  try {
    const connection = await pool.getConnection();
    const [result] = await connection.execute('SELECT 1 as test');
    connection.release();
    res.json({ 
      status: 'OK', 
      database: 'connected',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ 
      status: 'ERROR', 
      database: 'disconnected',
      error: error.message 
    });
  }
});

// URUCHOM SERVER
const PORT = process.env.PORT || 5000;
app.listen(PORT, async () => {
  await initDB();
  console.log(`Serwer działa na http://localhost:${PORT}`);
  console.log('Endpointy:');
  console.log(`  GET  http://localhost:${PORT}/health - Status serwera`);
  console.log(`  GET  http://localhost:${PORT}/tags - Lista tagów`);
  console.log(`  POST http://localhost:${PORT}/login - Logowanie`);
  console.log(`  POST http://localhost:${PORT}/register - Rejestracja`);
  console.log(`  GET  http://localhost:${PORT}/tickets - Lista ticketów (wymaga auth)`);
  console.log(`  POST http://localhost:${PORT}/tickets - Dodaj ticket (wymaga auth)`);
});