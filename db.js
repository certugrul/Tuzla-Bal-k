/**
 * Tuzla Balık Soyak - Hibrit Veritabanı Katmanı (MySQL / JSON Fallback)
 * Hostinger MySQL ortam değişkenleri (DB_NAME, DB_USER, DB_PASSWORD, DB_HOST) varsa
 * doğrudan MySQL veritabanına bağlanır. Yoksa güvenli JSON dosya sistemine geri döner.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SALT = 'tuzla_soyak_salt_2026';

function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password) + SALT).digest('hex');
}

// Eğer .env dosyası varsa ortam değişkenlerini yükle
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  try {
    const envContent = fs.readFileSync(envPath, 'utf8');
    envContent.split(/\r?\n/).forEach(line => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0) {
          const key = trimmed.slice(0, eqIdx).trim();
          let val = trimmed.slice(eqIdx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (!process.env[key]) {
            process.env[key] = val;
          }
        }
      }
    });
  } catch (_) {}
}

const RESERVATIONS_FILE = path.join(__dirname, 'reservations.json');
const SETTINGS_FILE = path.join(__dirname, 'site-settings.json');
const USERS_FILE = path.join(__dirname, 'users.json');

let pool = null;
let isDbReady = false;

// MySQL Bağlantısını Başlat
async function initDatabase() {
  if (process.env.DB_NAME && process.env.DB_USER) {
    try {
      const mysql = require('mysql2/promise');
      pool = mysql.createPool({
        host: process.env.DB_HOST || 'localhost',
        port: parseInt(process.env.DB_PORT || '3306', 10),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
        waitForConnections: true,
        connectionLimit: 10,
        queueLimit: 0,
        charset: 'utf8mb4'
      });

      // Tabloları oluştur
      await pool.query(`
        CREATE TABLE IF NOT EXISTS reservations (
          id VARCHAR(64) PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          phone VARCHAR(64) NOT NULL,
          guests VARCHAR(32) DEFAULT '2',
          area VARCHAR(64) DEFAULT 'Fark etmez',
          date VARCHAR(32) NOT NULL,
          time VARCHAR(32) DEFAULT '20:00',
          notes TEXT,
          created_at VARCHAR(64),
          survey_scheduled_at VARCHAR(64),
          survey_status VARCHAR(32) DEFAULT 'pending',
          survey_sent_at VARCHAR(64),
          survey_sent_via VARCHAR(64),
          survey_data LONGTEXT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS site_settings (
          id INT PRIMARY KEY DEFAULT 1,
          data LONGTEXT NOT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS menu_store (
          id INT PRIMARY KEY DEFAULT 1,
          categories LONGTEXT,
          items LONGTEXT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id INT AUTO_INCREMENT PRIMARY KEY,
          username VARCHAR(64) UNIQUE NOT NULL,
          password_hash VARCHAR(128) NOT NULL,
          role VARCHAR(32) DEFAULT 'admin',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      `);

      // Yönetici Kullanıcısını Tohumla (admin / tbalik35)
      const [userRows] = await pool.query('SELECT COUNT(*) as count FROM users WHERE username = ?', ['admin']);
      if (userRows[0].count === 0) {
        const defaultHash = hashPassword('tbalik35');
        await pool.query('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)', ['admin', defaultHash, 'admin']);
        console.log('[DB] Varsayılan yönetici hesabı oluşturuldu (admin / tbalik35)');
      }

      // Menü Veritabanını Tohumla / Senkronize Et
      const menuAppPath = path.join(__dirname, 'menu-app', 'menu-data.js');
      const rootMenuPath = path.join(__dirname, 'menu-data.js');
      let diskItemsCount = 0;
      let diskCats = null;
      let diskItems = null;

      if (fs.existsSync(menuAppPath)) {
        try {
          const menuContent = fs.readFileSync(menuAppPath, 'utf8');
          const catMatch = menuContent.match(/window\.MENU_CATEGORIES\s*=\s*(\{[\s\S]*?\});/);
          const itemsMatch = menuContent.match(/window\.MENU_ITEMS\s*=\s*(\[[\s\S]*?\]);/);
          if (catMatch && itemsMatch) {
            diskCats = catMatch[1];
            diskItems = itemsMatch[1];
            const parsed = JSON.parse(diskItems);
            diskItemsCount = parsed.length;
          }
        } catch (_) {}
      }

      const [menuRows] = await pool.query('SELECT categories, items FROM menu_store WHERE id = 1');
      if (menuRows.length === 0 && diskItems) {
        await pool.query(
          'INSERT INTO menu_store (id, categories, items) VALUES (1, ?, ?) ON DUPLICATE KEY UPDATE categories = VALUES(categories), items = VALUES(items)',
          [diskCats, diskItems]
        );
        console.log('[DB] Menü verileri MySQL menu_store tablosuna aktarıldı.');
      } else if (menuRows.length > 0) {
        let dbCount = 0;
        let dbItemsRaw = menuRows[0].items || '[]';
        try {
          dbCount = JSON.parse(dbItemsRaw).length;
        } catch (_) {}

        // Eğer diskteki güncel kod/deploy sürümünde ürün sayısı farklıysa veya sıralama/içerik güncellenmişse, MySQL'i anında güncelle
        if (diskItems && (diskItemsCount !== dbCount || diskItems !== dbItemsRaw)) {
          await pool.query(
            'UPDATE menu_store SET categories = ?, items = ? WHERE id = 1',
            [diskCats, diskItems]
          );
          console.log(`[DB] MySQL menu_store güncellendi: ${diskItemsCount} ürün (mezeden meşrubata sıralı).`);
        } else if (dbCount > 0) {
          const cats = JSON.parse(menuRows[0].categories || '{}');
          const itms = JSON.parse(menuRows[0].items || '[]');
          const menuAppJs = `window.MENU_CATEGORIES = ${JSON.stringify(cats, null, 2)};\n\nwindow.MENU_ITEMS = ${JSON.stringify(itms, null, 2)};\n`;
          fs.writeFileSync(menuAppPath, menuAppJs, 'utf8');
          const rootJs = `var MENU_CATEGORIES = ${JSON.stringify(cats, null, 2)};\nvar MENU_ITEMS = ${JSON.stringify(itms, null, 2)};\nif (typeof window !== "undefined") {\n  window.MENU_CATEGORIES = MENU_CATEGORIES;\n  window.MENU_ITEMS = MENU_ITEMS;\n}\n`;
          fs.writeFileSync(rootMenuPath, rootJs, 'utf8');
        }
      }

      // Gel-Al Menü Veritabanını Tohumla (menu_store id = 2)
      const gelalDataPath = path.join(__dirname, 'gelal-menu-app', 'gelal-menu-data.js');
      if (fs.existsSync(gelalDataPath)) {
        try {
          const gelalContent = fs.readFileSync(gelalDataPath, 'utf8');
          const gCatMatch = gelalContent.match(/window\.GELAL_CATEGORIES\s*=\s*(\{[\s\S]*?\});/);
          const gItemsMatch = gelalContent.match(/window\.GELAL_ITEMS\s*=\s*(\[[\s\S]*?\]);/);
          if (gCatMatch && gItemsMatch) {
            const [gelalRows] = await pool.query('SELECT id FROM menu_store WHERE id = 2');
            if (gelalRows.length === 0) {
              await pool.query(
                'INSERT INTO menu_store (id, categories, items) VALUES (2, ?, ?)',
                [gCatMatch[1], gItemsMatch[1]]
              );
              console.log(`[DB] Gel-Al menü verileri MySQL menu_store (id=2) tablosuna aktarıldı (${JSON.parse(gItemsMatch[1]).length} ürün).`);
            }
          }
        } catch (e) {
          console.error('[DB] Gel-Al tohumlama hatası:', e.message);
        }
      }

      // İlk tohumlama veya Çift Yönlü Senkronizasyon (Hydration)
      const [rows] = await pool.query('SELECT COUNT(*) as count FROM reservations');
      if (rows[0].count === 0 && fs.existsSync(RESERVATIONS_FILE)) {
        try {
          const raw = JSON.parse(fs.readFileSync(RESERVATIONS_FILE, 'utf8'));
          for (const item of raw) {
            await pool.query(
              `INSERT INTO reservations (id, name, phone, guests, area, date, time, notes, created_at, survey_scheduled_at, survey_status, survey_sent_at, survey_sent_via, survey_data)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                item.id,
                item.name,
                item.phone,
                item.guests || '2',
                item.area || 'Fark etmez',
                item.date,
                item.time || '20:00',
                item.notes || '',
                item.created_at,
                item.survey_scheduled_at,
                item.survey_status || 'pending',
                item.survey_sent_at || null,
                item.survey_sent_via || null,
                item.survey_data ? JSON.stringify(item.survey_data) : null
              ]
            );
          }
          console.log(`[DB] MySQL başlatıldı ve ${raw.length} rezervasyon tohumlandı.`);
        } catch (e) {
          console.warn('[DB] Tohumlama uyarısı:', e.message);
        }
      } else if (rows[0].count > 0) {
        // MySQL'deki taze kayıtları yerel JSON dosyasına yazarak senkronize tut
        const [dbReservations] = await pool.query('SELECT * FROM reservations ORDER BY created_at DESC');
        const formatted = dbReservations.map(r => ({
          ...r,
          survey_data: r.survey_data ? (typeof r.survey_data === 'string' ? JSON.parse(r.survey_data) : r.survey_data) : null
        }));
        fs.writeFileSync(RESERVATIONS_FILE, JSON.stringify(formatted, null, 2), 'utf8');
      }

      // Ayarları tohumla / senkronize et
      const [setRows] = await pool.query('SELECT COUNT(*) as count FROM site_settings');
      if (setRows[0].count === 0 && fs.existsSync(SETTINGS_FILE)) {
        const setJson = fs.readFileSync(SETTINGS_FILE, 'utf8');
        await pool.query('INSERT INTO site_settings (id, data) VALUES (1, ?)', [setJson]);
      } else if (setRows[0].count > 0) {
        const [dbSetRows] = await pool.query('SELECT data FROM site_settings WHERE id = 1');
        if (dbSetRows.length > 0 && dbSetRows[0].data) {
          fs.writeFileSync(SETTINGS_FILE, dbSetRows[0].data, 'utf8');
        }
      }

      // Mevcut telefon numaralarını 05XXXXXXXXX formatına otomatik normalize et
      try {
        await pool.query(`
          UPDATE reservations 
          SET phone = CONCAT('0', phone) 
          WHERE LENGTH(phone) = 10 AND phone LIKE '5%';
        `);
      } catch (_) {}

      isDbReady = true;
      console.log(`[DB] ✅ Hostinger MySQL (${process.env.DB_NAME}) başarıyla bağlandı ve aktif!`);
    } catch (err) {
      console.warn('[DB] MySQL bağlantısı kurulamadı, JSON modunda devam ediliyor:', err.message);
      isDbReady = false;
    }
  } else {
    console.log('[DB] DB ortam değişkenleri bulunamadı. Yerel JSON modunda çalışılıyor.');
    isDbReady = false;
  }
}

// Rezervasyonları Oku
async function getReservations() {
  if (isDbReady && pool) {
    try {
      const [rows] = await pool.query('SELECT * FROM reservations ORDER BY created_at DESC');
      return rows.map(r => ({
        ...r,
        survey_data: r.survey_data ? (typeof r.survey_data === 'string' ? JSON.parse(r.survey_data) : r.survey_data) : null
      }));
    } catch (e) {
      console.error('[DB] MySQL okuma hatası:', e.message);
    }
  }

  // Fallback: JSON
  try {
    if (fs.existsSync(RESERVATIONS_FILE)) {
      return JSON.parse(fs.readFileSync(RESERVATIONS_FILE, 'utf8'));
    }
  } catch (_) {}
  return [];
}

// Rezervasyon Ekle veya Güncelle
async function upsertReservation(item) {
  if (isDbReady && pool) {
    try {
      await pool.query(
        `INSERT INTO reservations (id, name, phone, guests, area, date, time, notes, created_at, survey_scheduled_at, survey_status, survey_sent_at, survey_sent_via, survey_data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           name = VALUES(name),
           phone = VALUES(phone),
           guests = VALUES(guests),
           area = VALUES(area),
           date = VALUES(date),
           time = VALUES(time),
           notes = VALUES(notes),
           survey_scheduled_at = VALUES(survey_scheduled_at),
           survey_status = VALUES(survey_status),
           survey_sent_at = VALUES(survey_sent_at),
           survey_sent_via = VALUES(survey_sent_via),
           survey_data = VALUES(survey_data)`,
        [
          item.id,
          item.name,
          item.phone,
          item.guests || '2',
          item.area || 'Fark etmez',
          item.date,
          item.time || '20:00',
          item.notes || '',
          item.created_at,
          item.survey_scheduled_at,
          item.survey_status || 'pending',
          item.survey_sent_at || null,
          item.survey_sent_via || null,
          item.survey_data ? (typeof item.survey_data === 'string' ? item.survey_data : JSON.stringify(item.survey_data)) : null
        ]
      );
    } catch (e) {
      console.error('[DB] MySQL yazma hatası:', e.message);
    }
  }

  // Always mirror to JSON for local persistence/backups
  try {
    let list = [];
    if (fs.existsSync(RESERVATIONS_FILE)) {
      list = JSON.parse(fs.readFileSync(RESERVATIONS_FILE, 'utf8'));
    }
    const idx = list.findIndex(r => r.id === item.id);
    if (idx >= 0) list[idx] = item;
    else list.unshift(item);
    fs.writeFileSync(RESERVATIONS_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (_) {}
}

// Rezervasyon Sil
async function deleteReservation(id) {
  if (isDbReady && pool) {
    try {
      await pool.query('DELETE FROM reservations WHERE id = ?', [id]);
    } catch (e) {
      console.error('[DB] MySQL silme hatası:', e.message);
    }
  }

  try {
    if (fs.existsSync(RESERVATIONS_FILE)) {
      let list = JSON.parse(fs.readFileSync(RESERVATIONS_FILE, 'utf8'));
      list = list.filter(r => r.id !== id);
      fs.writeFileSync(RESERVATIONS_FILE, JSON.stringify(list, null, 2), 'utf8');
    }
  } catch (_) {}
}

// Tüm Listeyi Kaydet (Toplu işlem)
async function saveAllReservations(list) {
  for (const item of list) {
    await upsertReservation(item);
  }
}

// Ayarları Oku
async function getSettings() {
  if (isDbReady && pool) {
    try {
      const [rows] = await pool.query('SELECT data FROM site_settings WHERE id = 1');
      if (rows.length > 0 && rows[0].data) {
        return JSON.parse(rows[0].data);
      }
    } catch (e) {
      console.error('[DB] MySQL ayar okuma hatası:', e.message);
    }
  }

  if (fs.existsSync(SETTINGS_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    } catch (_) {}
  }
  return {};
}

// Ayarları Kaydet
async function saveSettings(settingsObj) {
  const jsonStr = JSON.stringify(settingsObj, null, 2);
  if (isDbReady && pool) {
    try {
      await pool.query(
        'INSERT INTO site_settings (id, data) VALUES (1, ?) ON DUPLICATE KEY UPDATE data = VALUES(data)',
        [jsonStr]
      );
    } catch (e) {
      console.error('[DB] MySQL ayar yazma hatası:', e.message);
    }
  }

  try {
    fs.writeFileSync(SETTINGS_FILE, jsonStr, 'utf8');
  } catch (_) {}
}

// Menü Veritabanını Oku
async function getMenuStore() {
  if (isDbReady && pool) {
    try {
      const [rows] = await pool.query('SELECT categories, items FROM menu_store WHERE id = 1');
      if (rows.length > 0 && rows[0].items) {
        return {
          categories: JSON.parse(rows[0].categories || '{}'),
          items: JSON.parse(rows[0].items || '[]')
        };
      }
    } catch (e) {
      console.error('[DB] MySQL menü okuma hatası:', e.message);
    }
  }

  // Fallback: JS dosyasını oku
  try {
    const menuAppPath = path.join(__dirname, 'menu-app', 'menu-data.js');
    if (fs.existsSync(menuAppPath)) {
      const content = fs.readFileSync(menuAppPath, 'utf8');
      const catMatch = content.match(/window\.MENU_CATEGORIES\s*=\s*(\{[\s\S]*?\});/);
      const itemsMatch = content.match(/window\.MENU_ITEMS\s*=\s*(\[[\s\S]*?\]);/);
      return {
        categories: catMatch ? JSON.parse(catMatch[1]) : {},
        items: itemsMatch ? JSON.parse(itemsMatch[1]) : []
      };
    }
  } catch (_) {}
  return { categories: {}, items: [] };
}

// Menü Veritabanını Kaydet
async function saveMenuStore(categories, items) {
  const catStr = JSON.stringify(categories, null, 2);
  const itemsStr = JSON.stringify(items, null, 2);

  if (isDbReady && pool) {
    try {
      await pool.query(
        'INSERT INTO menu_store (id, categories, items) VALUES (1, ?, ?) ON DUPLICATE KEY UPDATE categories = VALUES(categories), items = VALUES(items)',
        [catStr, itemsStr]
      );
    } catch (e) {
      console.error('[DB] MySQL menü yazma hatası:', e.message);
    }
  }

  // Dosyalara da senkronize yaz
  try {
    const menuAppPath = path.join(__dirname, 'menu-app', 'menu-data.js');
    const rootMenuPath = path.join(__dirname, 'menu-data.js');

    const menuAppJs = `/**\n * TUZLA BALIK RESTAURANT - VERIFIED MENU DATA\n * Total Active Items: ${items.length}\n */\n\nwindow.MENU_CATEGORIES = ${catStr};\n\nwindow.MENU_ITEMS = ${itemsStr};\n`;
    fs.writeFileSync(menuAppPath, menuAppJs, 'utf8');

    const rootJs = `// Tuzla Balık Soyak - Dinamik Menü Veritabanı\nvar MENU_CATEGORIES = ${catStr};\nvar MENU_ITEMS = ${itemsStr};\nif (typeof window !== "undefined") {\n  window.MENU_CATEGORIES = MENU_CATEGORIES;\n  window.MENU_ITEMS = MENU_ITEMS;\n}\n`;
    fs.writeFileSync(rootMenuPath, rootJs, 'utf8');
  } catch (_) {}
}

// Gel-Al Menü Veritabanını Oku (MySQL menu_store id = 2 / Fallback JSON)
async function getGelAlMenuStore() {
  if (isDbReady && pool) {
    try {
      const [rows] = await pool.query('SELECT categories, items FROM menu_store WHERE id = 2');
      if (rows.length > 0 && rows[0].items) {
        return {
          categories: JSON.parse(rows[0].categories || '{}'),
          items: JSON.parse(rows[0].items || '[]')
        };
      }
    } catch (e) {
      console.error('[DB] MySQL Gel-Al menü okuma hatası:', e.message);
    }
  }

  try {
    const gelalPath = path.join(__dirname, 'gelal-menu-app', 'gelal-menu-data.js');
    if (fs.existsSync(gelalPath)) {
      const content = fs.readFileSync(gelalPath, 'utf8');
      const catMatch = content.match(/window\.GELAL_CATEGORIES\s*=\s*(\{[\s\S]*?\});/);
      const itemsMatch = content.match(/window\.GELAL_ITEMS\s*=\s*(\[[\s\S]*?\]);/);
      return {
        categories: catMatch ? JSON.parse(catMatch[1]) : {},
        items: itemsMatch ? JSON.parse(itemsMatch[1]) : []
      };
    }
  } catch (_) {}
  return { categories: {}, items: [] };
}

// Gel-Al Menü Veritabanını Kaydet (MySQL menu_store id = 2 + Disk senkronizasyonu)
async function saveGelAlMenuStore(categories, items) {
  const catStr = JSON.stringify(categories || {}, null, 2);
  const itemsStr = JSON.stringify(items || [], null, 2);

  if (isDbReady && pool) {
    try {
      await pool.query(
        'INSERT INTO menu_store (id, categories, items) VALUES (2, ?, ?) ON DUPLICATE KEY UPDATE categories = VALUES(categories), items = VALUES(items)',
        [catStr, itemsStr]
      );
    } catch (e) {
      console.error('[DB] MySQL Gel-Al menü yazma hatası:', e.message);
    }
  }

  try {
    const gelalPath = path.join(__dirname, 'gelal-menu-app', 'gelal-menu-data.js');
    const jsOut = `/**\n * Tuzla Balık Soyak - Gel-Al Özel Menü Verisi (DB Senkronize)\n */\nwindow.GELAL_CATEGORIES = ${catStr};\n\nwindow.GELAL_ITEMS = ${itemsStr};\n`;
    fs.writeFileSync(gelalPath, jsOut, 'utf8');
  } catch (_) {}
}

// Kullanıcı Doğrulama (Login)
async function verifyUser(username, password) {
  const hash = hashPassword(password);

  if (isDbReady && pool) {
    try {
      const [rows] = await pool.query('SELECT * FROM users WHERE username = ?', [username]);
      if (rows.length > 0 && rows[0].password_hash === hash) {
        return {
          id: rows[0].id,
          username: rows[0].username,
          role: rows[0].role || 'admin'
        };
      }
    } catch (e) {
      console.error('[DB] MySQL kullanıcı doğrulama hatası:', e.message);
    }
  }

  // Fallback: JSON / Default
  try {
    if (fs.existsSync(USERS_FILE)) {
      const list = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      const u = list.find(user => user.username === username && user.password_hash === hash);
      if (u) return { username: u.username, role: u.role || 'admin' };
    }
  } catch (_) {}

  // Built-in default user (admin / tbalik35)
  if (username === 'admin' && hash === hashPassword('tbalik35')) {
    return { username: 'admin', role: 'admin' };
  }

  return null;
}

// Şifre Değiştirme
async function changePassword(username, newPassword) {
  const hash = hashPassword(newPassword);
  if (isDbReady && pool) {
    try {
      await pool.query('UPDATE users SET password_hash = ? WHERE username = ?', [hash, username]);
    } catch (e) {
      console.error('[DB] Şifre güncelleme hatası:', e.message);
    }
  }

  try {
    let list = [];
    if (fs.existsSync(USERS_FILE)) {
      list = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    }
    const idx = list.findIndex(u => u.username === username);
    if (idx >= 0) list[idx].password_hash = hash;
    else list.push({ username, password_hash: hash, role: 'admin' });
    fs.writeFileSync(USERS_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (_) {}
}

module.exports = {
  initDatabase,
  getReservations,
  upsertReservation,
  deleteReservation,
  saveAllReservations,
  getSettings,
  saveSettings,
  getMenuStore,
  saveMenuStore,
  getGelAlMenuStore,
  saveGelAlMenuStore,
  verifyUser,
  changePassword,
  hashPassword,
  isDatabaseActive: () => isDbReady
};
