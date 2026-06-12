# BTK Monitor — Nasıl Çalışır? (Öğretici Rehber)

Bu doküman, projenin **adım adım** nasıl çalıştığını, hangi parçanın ne iş yaptığını ve kodun arkasındaki mantığı anlatır. Hiç bilmeyen birinin de okuyup anlayabileceği şekilde yazıldı.

---

## İçindekiler

1. [Büyük Resim — Bu Program Ne Yapıyor?](#1-büyük-resim)
2. [Mimari ve Dosya Yapısı](#2-mimari)
3. [Bir Kontrolün Yaşam Döngüsü](#3-bir-kontrolün-yaşam-döngüsü)
4. [Modüller — Tek Tek Anlatım](#4-modüller)
   - [4.1 `index.js` — REPL Konsolu](#41-indexjs)
   - [4.2 `db.js` — Veritabanı Katmanı](#42-dbjs)
   - [4.3 `checker.js` — HTTP Kontrolü ve BTK Tespiti](#43-checkerjs)
   - [4.4 `scheduler.js` — Zamanlayıcı](#44-schedulerjs)
   - [4.5 `slack.js` — Slack Bildirimi](#45-slackjs)
   - [4.6 `domainsFile.js` — Dosya Tabanlı Domain Yönetimi](#46-domainsfilejs)
5. [Anahtar Kavramlar](#5-anahtar-kavramlar)
6. [Genişletme Fikirleri](#6-genişletme-fikirleri)

---

## 1. Büyük Resim

### Sorun
Türkiye'de BTK belirli domainleri engelliyor. Bir domain'in TR'den **erişilebilir** mi yoksa **engelli** mi olduğunu **periyodik** olarak öğrenmek istiyoruz. Engellendiği anda Slack'e bildirim gelsin.

### Çözüm
Bir TR residential proxy üzerinden, her N dakikada bir, listedeki tüm domainlere HTTP isteği atıyoruz. Cevabı analiz ediyoruz: gerçekten domaine ulaştık mı, yoksa BTK uyarı sayfasına mı yönlendirildik? Sonucu kaydediyoruz, durum değişikliği olduğunda veya BLOCKED kaldığında Slack'e mesaj atıyoruz.

### Bileşenler
1. **TR Proxy** (Froxy) — TR'den çıkış yapmamızı sağlar
2. **Scheduler** — periyodik olarak kontrolü tetikler
3. **HTTP Checker** — istekleri atar, cevabı sınıflandırır (OK / BLOCKED / SUSPICIOUS / ...)
4. **SQLite DB** — domain listesini ve geçmişi tutar
5. **Slack Webhook** — bildirim gönderir
6. **REPL Konsolu** — kullanıcı arayüzü (komut satırı)

---

## 2. Mimari

### Dosya yapısı
```
btk-monitor/
├── src/
│   ├── index.js         ← Giriş noktası, REPL konsol
│   ├── db.js            ← SQLite işlemleri
│   ├── checker.js       ← HTTP isteği + BTK tespiti
│   ├── scheduler.js     ← Cron tabanlı periyodik tetikleyici
│   ├── slack.js         ← Slack mesaj formatı + gönderim
│   └── domainsFile.js   ← domains.txt ↔ DB senkronizasyonu
├── domains.txt          ← İzlenen domain listesi (kullanıcı düzenler)
├── data.db              ← SQLite veritabanı (otomatik oluşur)
├── .env                 ← Proxy, Slack, schedule ayarları (gizli)
├── package.json         ← Bağımlılıklar
└── README.md
```

### Bileşenler arası ilişki
```
              ┌──────────────────┐
              │  Kullanıcı (sen) │
              └─────────┬────────┘
                        │ komut yazar
                        ▼
              ┌──────────────────┐
              │   index.js       │
              │   (REPL Konsol)  │
              └────────┬─────────┘
                       │ kullanır
       ┌───────────────┼────────────────┐
       │               │                │
       ▼               ▼                ▼
┌─────────────┐ ┌──────────────┐ ┌──────────────┐
│ Scheduler   │ │ Checker      │ │ DomainsFile  │
│ (cron)      │ │ (HTTP req.)  │ │ (txt sync)   │
└──────┬──────┘ └──────┬───────┘ └──────┬───────┘
       │ tetikler      │ kullanır       │ okur/yazar
       ▼               ▼                ▼
   ┌───────────────────────────┐   ┌──────────┐
   │     DB (SQLite)           │   │ TR Proxy │
   │  - domains tablosu        │   │ (Froxy)  │
   │  - checks tablosu         │   └──────────┘
   └─────────┬─────────────────┘
             │ değişim olunca
             ▼
        ┌─────────────┐
        │   Slack     │
        │  webhook    │
        └─────────────┘
```

---

## 3. Bir Kontrolün Yaşam Döngüsü

Diyelim ki saat 14:00 oldu ve scheduler tetiklendi (`*/10 * * * *` cron'u xx:00, xx:10, ... saatlerinde çalışır):

```
[1] Scheduler "saat geldi, kontrol başlat" der
       │
       ▼
[2] DB'den aktif domain listesi alınır
    SELECT * FROM domains WHERE active = 1
       │
       ▼
[3] Her domain için PARALEL olarak Checker çağrılır
    Promise.all([check("a.com"), check("b.com"), check("c.com")])
       │
       ▼
[4] Checker her domain için:
    a) DNS sorgusu → IP adresini çöz
    b) Froxy proxy üzerinden HTTPS GET isteği at
    c) Yanıt geldi mi?
       - HTTP 200 + içerik geldi   → OK
       - bilgilendirme.btk.gov.tr  → BLOCKED
       - HTTP 451                  → BLOCKED (yasal)
       - Bilinen sinkhole IP       → BLOCKED (DNS poison)
       - Timeout / RST             → SUSPICIOUS
       - DNS NXDOMAIN              → DNS_FAIL
       │
       ▼
[5] Sonuç DB'ye yazılır
    INSERT INTO checks (...) VALUES (...)
    UPDATE domains SET last_status = ... WHERE domain = ...
       │
       ▼
[6] Önceki durumla kıyasla:
    - prev=OK, curr=BLOCKED        → Slack'e "BLOCKED" mesajı
    - prev=BLOCKED, curr=OK        → Slack'e "OK" mesajı
    - prev=BLOCKED, curr=BLOCKED   → Slack'e "STILL BLOCKED" mesajı
    - prev=OK, curr=OK             → sessiz (mesaj yok)
       │
       ▼
[7] Konsola log basılır:
    14:00:01 [blocked] casinoslot537.com -> BLOCKED (Redirected to bilgilendirme.btk.gov.tr) [2341ms, via proxy]
       │
       ▼
[8] 10 dakika sonra → tekrar [1]
```

---

## 4. Modüller

### 4.1 `index.js`

**Görevi:** Giriş noktası. `npm start` dediğinde çalışan dosya. REPL konsolu açar, kullanıcı komutlarını işler.

#### Başlangıç adımları
```js
require('dotenv').config();   // .env dosyasını process.env'e yükle
const readline = require('readline');  // CLI input için Node built-in
```

`dotenv` paketi `.env` dosyasını okur ve içindeki `KEY=VALUE` çiftlerini `process.env.KEY` olarak erişilebilir kılar. Yani `.env`'de `PROXY_HOST=proxy.froxy.com` yazıyorsa, kodda `process.env.PROXY_HOST` derken bu değeri alırsın.

#### Proxy konfigürasyonunu hazırla
```js
const proxyConfig = {
  host: process.env.PROXY_HOST,
  port: process.env.PROXY_PORT,
  user: process.env.PROXY_USER,
  pass: process.env.PROXY_PASS,
};
```

Bu obje hem `Scheduler`'a hem `Checker`'a geçirilir.

#### REPL kurulumu
```js
const rl = readline.createInterface({
  input:  process.stdin,
  output: process.stdout,
  prompt: chalk.cyan('btk> '),
});
```

`readline` Node'un built-in modülü. Kullanıcıdan satır satır input alır, prompt gösterir. `chalk.cyan(...)` yazıyı renkli yapar.

#### Komut işleme
```js
function handleLine(line) {
  const parts = line.trim().split(/\s+/);  // boşluğa göre parçala
  const cmd   = parts[0].toLowerCase();    // ilk parça komut adı
  const arg   = parts.slice(1);            // gerisi argümanlar

  switch (cmd) {
    case 'add':    /* ... */ break;
    case 'remove': /* ... */ break;
    case 'start':  scheduler.start(); break;
    // ...
  }
}
rl.on('line', handleLine);  // her Enter'da bu fonksiyon çalışır
```

Klasik switch-case komut dispatcher'ı. Her komut için ayrı blok.

#### Log fonksiyonu (önemli ince detay)
```js
function log(tag, msg) {
  process.stdout.write('\r\x1b[K');         // o anki satırı temizle (prompt'u sil)
  console.log(`${time} ${tag} ${msg}`);     // log yaz
  rl.prompt(true);                          // prompt'u tekrar göster
}
```

`\r\x1b[K` ANSI escape kodu — imleci satır başına götürüp satırı siler. Aksi halde scheduler arka planda log basarken senin yazdığın komutla iç içe geçerdi. Bu trick sayesinde loglar üst üste, prompt en altta kalır.

---

### 4.2 `db.js`

**Görevi:** SQLite veritabanı katmanı. Tüm DB işlemleri burada.

#### Bağlantı ve şema
```js
const Database = require('better-sqlite3');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');  // performans için Write-Ahead Logging
```

`better-sqlite3` **senkron** bir kütüphane — `await` gerekmez, sorgular hemen sonuç döner. Bu küçük uygulamalar için pratik. (Production-grade büyük uygulamalarda async kütüphaneler tercih edilir.)

WAL (Write-Ahead Logging) modu, eşzamanlı okuma/yazma performansını artıran bir SQLite özelliği.

#### Şema (`CREATE TABLE`)
```sql
CREATE TABLE IF NOT EXISTS domains (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  domain          TEXT NOT NULL UNIQUE,
  active          INTEGER NOT NULL DEFAULT 1,
  last_status     TEXT,
  last_reason     TEXT,
  last_checked_at TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
```

Her domain bir satır. `last_*` alanları "en son ne durumda" snapshot'unu tutar — `list` komutu hızlı çalışsın diye. Tarih geçmişi `checks` tablosunda.

```sql
CREATE TABLE IF NOT EXISTS checks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  domain      TEXT NOT NULL,
  status      TEXT NOT NULL,
  reason      TEXT,
  http_status INTEGER,
  final_url   TEXT,
  resolved_ip TEXT,
  via_proxy   INTEGER NOT NULL,
  duration_ms INTEGER,
  error       TEXT,
  checked_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
```

Her kontrolün kaydı. Audit trail. `history` komutu buradan okuyor.

```sql
CREATE INDEX IF NOT EXISTS idx_checks_domain_time
  ON checks(domain, checked_at DESC);
```

Performans için index — "şu domain'in son N kaydını getir" sorgusu O(log n)'de çalışsın diye.

#### Prepared statements
```js
const stmts = {
  addDomain:    db.prepare('INSERT OR IGNORE INTO domains (domain) VALUES (?)'),
  removeDomain: db.prepare('DELETE FROM domains WHERE domain = ?'),
  // ...
};
```

`prepare()` SQL'i bir kere parse eder, sonra `.run(...)` ile defalarca çalıştırırsın. Hem hızlı hem SQL injection güvenli.

`?` placeholder'ları parametreler için. Asla string concat ile SQL yazma — `INSERT INTO ... VALUES ('${userInput}')` kötü, hep `prepare(...).run(userInput)` iyi.

#### Export edilen API
```js
module.exports = {
  addDomain(domain)      → bool
  removeDomain(domain)   → bool
  listDomains()          → array
  recordCheck(result)    → void  (insert + update son durum)
  recentChecks(d, limit) → array
  getSetting(key)        → string|null
  setSetting(key, value) → void
};
```

Diğer modüller bu API'yi kullanır. Eğer ileride PostgreSQL'e geçersen sadece bu dosyayı değiştirmen yeter — diğer kod aynı kalır.

---

### 4.3 `checker.js`

**Görevi:** Bir domain için HTTP isteği at, sonucu sınıflandır (OK / BLOCKED / ...).

#### BTK signature listeleri
```js
const BTK_INDICATORS = [
  'bilgilendirme.btk.gov.tr',
  'btk.gov.tr',
  // ...
];
const KNOWN_BLOCK_IPS = new Set([
  '195.175.254.2',  // BTK sinkhole
  '193.192.98.42',
]);
```

BTK engelleme yöntemleri:
1. **DNS poisoning** — ISP, domain için sahte IP döndürür (sinkhole)
2. **HTTP redirect** — istek BTK'nın bilgilendirme sayfasına yönlendirilir
3. **HTTP 451** — "yasal sebeple erişilemez" status

Bu listeler bu yöntemlerin parmak izleri. Yeni bir BTK sinkhole görürsen `KNOWN_BLOCK_IPS`'e ekle.

#### Proxy agent kurma
```js
function buildProxyAgent(cfg) {
  const auth = encodeURIComponent(cfg.user) + ':' + encodeURIComponent(cfg.pass);
  const url  = `http://${auth}@${cfg.host}:${cfg.port}`;
  return new HttpsProxyAgent(url);
}
```

`https-proxy-agent` paketi, axios isteklerini bir HTTP proxy üzerinden geçirir. **Önemli:** Froxy şifresinde `;` karakterleri var (`wifi;tr;;;`). URL'de `;` problem çıkarabildiği için `encodeURIComponent` ile encode ediyoruz.

#### DNS çözümleme
```js
const dns = require('dns').promises;
async function resolveIp(domain) {
  try {
    const addrs = await dns.resolve4(domain);
    return addrs[0] || null;
  } catch {
    return null;
  }
}
```

Domain'in IP'sini öğreniyoruz. Eğer ISP sinkhole IP'si dönüyorsa, bu en doğrudan engelleme tespiti.

`try/catch` ile DNS hatasını yutuyoruz — domain çözülemezse `null` dönüyor, kontrol devam ediyor.

#### Asıl HTTP isteği
```js
const axiosCfg = {
  method: 'get',
  url,
  timeout: timeoutMs,           // 15 saniye
  maxRedirects: 5,              // 5 yönlendirmeye kadar takip et
  validateStatus: () => true,   // 4xx/5xx'i de exception yapma, sonuç olarak gör
  headers: {
    'User-Agent': 'Mozilla/5.0 (...)',  // gerçek browser görünümü
  },
};
if (agent) {
  axiosCfg.httpAgent = agent;
  axiosCfg.httpsAgent = agent;
  axiosCfg.proxy = false;       // axios'un kendi proxy'sini kapat (agent kullanıyoruz)
}
const res = await axios(axiosCfg);
```

`maxRedirects: 5` BTK redirect'ini takip etmemizi sağlar — sonunda nereye düştüğümüze bakacağız (`finalUrl`).

`validateStatus: () => true` axios'a "ne dönerse dönsün exception atma" der. Default'ta 4xx/5xx exception atar, biz HTTP 451'i sonuç olarak görmek istiyoruz.

#### Sınıflandırma
```js
function classify({ httpStatus, finalUrl, resolvedIp, error }) {
  if (resolvedIp && KNOWN_BLOCK_IPS.has(resolvedIp))
    return { status: 'BLOCKED', reason: `DNS poisoned → ${resolvedIp}` };

  if (finalUrl && BTK_INDICATORS.some(s => finalUrl.includes(s)))
    return { status: 'BLOCKED', reason: `Redirected to BTK warning` };

  if (httpStatus === 451)
    return { status: 'BLOCKED', reason: 'HTTP 451' };

  if (error && /ETIMEDOUT|ECONNRESET/.test(error))
    return { status: 'SUSPICIOUS', reason: `Connection issue: ${error}` };

  if (httpStatus >= 200 && httpStatus < 400)
    return { status: 'OK', reason: `HTTP ${httpStatus}` };

  return { status: 'UNKNOWN', reason: `HTTP ${httpStatus}` };
}
```

Sırayla kontrol — en güvenilirden en şüpheliye doğru:
1. DNS poison? → BLOCKED kesin
2. BTK URL'sine redirect? → BLOCKED kesin
3. HTTP 451? → BLOCKED kesin
4. Timeout/RST? → SUSPICIOUS (engelli olabilir, network sorunu da olabilir)
5. 2xx-3xx? → OK
6. Hiçbiri uymadı → UNKNOWN

---

### 4.4 `scheduler.js`

**Görevi:** Belirli aralıklarla `checker.checkDomain()`'i tetikle, sonuçları DB'ye yaz, gerekiyorsa Slack'e haber ver.

#### Cron schedule
```js
const cron = require('node-cron');

this.task = cron.schedule(this.cronExpr, () => this.runOnce());
```

`node-cron` paketi cron formatındaki ifadeyi parse eder, doğru zamanda callback'i çağırır.

Cron formatı (5 alan):
```
* * * * *
│ │ │ │ │
│ │ │ │ └── haftanın günü (0-6, Pazar=0)
│ │ │ └──── ay (1-12)
│ │ └────── ayın günü (1-31)
│ └──────── saat (0-23)
└────────── dakika (0-59)

*/10 * * * *  → her 10 dakikada bir
0 * * * *     → her saat başı
0 9 * * 1-5   → hafta içi her gün 09:00
```

#### `runOnce()` — bir tur kontrol
```js
async runOnce() {
  if (this.running) return;  // çakışma önleme
  this.running = true;
  try {
    const domains = db.listDomains().filter(d => d.active);
    const results = await Promise.all(
      domains.map(d => checkDomain(d.domain, { ... }))
    );
    for (const r of results) {
      const prev = db.getDomain(r.domain);
      db.recordCheck(r);
      // status değişikliği veya STILL BLOCKED → Slack
    }
  } finally {
    this.running = false;
  }
}
```

**Çakışma önleme:** Eğer bir kontrol turu hâlâ devam ediyorken (örneğin proxy yavaşladı, 11 dakikaya çıktı) yeni tur tetiklenirse, eskisini bitmeden yenisini başlatmıyoruz. `this.running` flag'i bunu sağlar.

**Promise.all:** 5 domain'i sırayla değil, **paralel** kontrol ediyoruz. Sıralı olsaydı toplam süre `5 × 2sn = 10sn`, paralel olunca `~2sn`. Network I/O'da paralelizm bedava performans.

**Try/finally:** Hata olsa bile `running = false` yapılmazsa scheduler bir daha çalışmaz. `finally` bloğu garantili çalışır.

#### Slack tetikleme mantığı
```js
let slackMsg = null;
if (prevStatus && prevStatus !== r.status) {
  slackMsg = formatStatusChange(prevStatus, r);    // OK→BLOCKED tarzı
} else if (r.status === 'BLOCKED') {
  slackMsg = formatStillBlocked(r);                // hâlâ BLOCKED
}
if (slackMsg) await postSlack(this.slackWebhook, slackMsg);
```

Üç senaryo:
1. **Status değişti** → her durumda Slack'e at
2. **Status değişmedi ama BLOCKED** → Slack'e at (hatırlatma)
3. **Status değişmedi ve OK** → sessiz

---

### 4.5 `slack.js`

**Görevi:** Slack incoming webhook'una sade text mesaj gönder.

```js
async function postSlack(webhookUrl, text) {
  if (!webhookUrl) return { skipped: true };
  try {
    await axios.post(webhookUrl, { text }, { timeout: 8000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
```

Slack incoming webhook çok basit: webhook URL'ine `{ "text": "mesaj" }` JSON'u POST et, mesaj kanalda görünür.

`{ skipped: true }` dönüyoruz çünkü webhook ayarlı değilse hata değil — kullanıcı "Slack'i kullanmıyorum" demiş olabilir, sessizce atlamalıyız.

#### Mesaj formatları
```js
function formatStatusChange(prev, curr) {
  return [
    `[BLOCKED] ${curr.domain}`,
    `  Change: ${prev} → ${curr.status}`,
    `  Reason: ${curr.reason}`,
    // ...
  ].join('\n');
}
```

Düz metin. Slack markdown desteklemiyor incoming webhook'ta default'ta — sade format en güvenli.

---

### 4.6 `domainsFile.js`

**Görevi:** `domains.txt` dosyasını DB ile senkronize etmek.

#### Dosya formatı
```
# Yorum satırı
twitter.com
youtube.com    # satır içi yorum da ok
```

#### Parsing
```js
function parseLine(line) {
  const stripped = line.replace(/#.*$/, '').trim();  // # ve sonrasını sil
  return stripped || null;                            // boşsa null
}
```

Regex `#.*$` — satırın `#` karakterinden sonuna kadar olan kısmı siler. Satır içi yorum desteği.

#### `syncToDb()` — bidirectional sync
```js
function syncToDb() {
  const fromFile = new Set(readDomains());
  const inDb     = new Set(db.listDomains().map(d => d.domain));

  // BOOTSTRAP: dosya boş ama DB'de domain var → koruma için DB'den dosyaya yaz
  if (fromFile.size === 0 && inDb.size > 0) {
    for (const d of inDb) appendDomain(d);
    return { bootstrapped: true };
  }

  // NORMAL: dosya source of truth
  for (const d of fromFile) if (!inDb.has(d)) db.addDomain(d);
  for (const d of inDb)     if (!fromFile.has(d)) db.removeDomain(d);
}
```

İki yön karşılaştırması:
- **Dosyada var ama DB'de yok** → DB'ye ekle
- **DB'de var ama dosyada yok** → DB'den sil
- **Her ikisinde var** → değiştirme
- **Her ikisinde yok** → yapacak bir şey yok

**Bootstrap koruması:** İlk sefer çalıştığında dosya boş, DB'de domain olabilir (eski test verileri). Bu durumda DB'yi silmek yerine dosyayı doldur — veri kaybı önle.

`Set` kullanmamızın sebebi: `O(1)` lookup. Array'de `.includes()` `O(n)` olurdu, 1000 domain'de yavaşlardı.

---

## 5. Anahtar Kavramlar

### 5.1 Async / Await
```js
async function checkDomain() {
  const ip = await resolveIp(domain);     // burada bekler
  const res = await axios(...);            // burada da bekler
  return result;
}
```

`async` fonksiyonlar **Promise** döner. `await` bir Promise'ın bitmesini bekler ama **thread'i bloklamaz** — Node.js o sırada başka iş yapabilir. Bu I/O ağırlıklı uygulamalar (HTTP istekleri, DB sorguları) için ideal.

### 5.2 Promise.all (paralelizm)
```js
await Promise.all([
  checkDomain('a.com'),  // 2 saniye
  checkDomain('b.com'),  // 2 saniye
  checkDomain('c.com'),  // 2 saniye
]);
// Toplam: ~2 saniye, 6 değil
```

Tüm Promise'ları aynı anda başlatır, hepsi bitince devam eder. Bağımsız işler için bedava performans.

### 5.3 Module pattern (CommonJS)
```js
// db.js
module.exports = { addDomain, removeDomain };

// index.js
const db = require('./db');
db.addDomain('twitter.com');
```

Her dosya bir modül. `module.exports` ile dışa açtığın şey, `require` ile başka dosyada kullanılabilir.

### 5.4 .env ve gizli bilgi yönetimi
- `.env` dosyası **asla** git'e commit edilmez (`.gitignore`'a eklenir)
- `.env.example` örnek değerlerle commit edilir, böylece başkası projeyi kurarken neyi ayarlayacağını bilir
- Hassas bilgi (proxy şifresi, Slack webhook) hep `.env`'de, kodda değil

### 5.5 Cron expression
```
*/10 * * * *  → her 10 dakikada bir (xx:00, xx:10, xx:20, ...)
0 * * * *     → her saat başı
0 9 * * *     → her gün 09:00
0 9 * * 1-5   → hafta içi her gün 09:00
0 */6 * * *   → her 6 saatte bir
```

Online cron parser: https://crontab.guru — anlık doğrulama için iyi.

### 5.6 Prepared statements (SQL injection güvenliği)
```js
// ❌ Tehlikeli — kullanıcı `'; DROP TABLE domains; --` yazarsa felaket
db.exec(`INSERT INTO domains VALUES ('${userInput}')`);

// ✓ Güvenli — placeholder otomatik escape eder
db.prepare('INSERT INTO domains VALUES (?)').run(userInput);
```

---

## 6. Genişletme Fikirleri

### Kolay (1-2 saat iş)
1. **Daha fazla BTK signature** — yeni sinkhole IP'leri keşfettikçe `checker.js`'deki listeye ekle
2. **CSV export** — `export checks.csv` komutu ekleyip tüm geçmişi excel'de incele
3. **Multiple webhooks** — sadece Slack değil Discord, Telegram da
4. **HTML status page** — küçük bir Express endpoint, mevcut durumu göster

### Orta (yarım gün iş)
5. **Anomaly detection** — domain genelde 200ms cevap veriyorken birden 5sn'ye çıktıysa "şüpheli" işaretle
6. **Multiple proxy regions** — sadece TR değil, başka ülkeler için de proxy konfigürasyonu, "her ülkede engelli mi" matrix'i
7. **Web UI** — Express + React/HTMX, tarayıcıdan yönet

### İleri (1+ gün)
8. **Headless browser deepcheck** — `deepcheck` komutu Puppeteer ile gerçek sayfa açar, screenshot alır
9. **PostgreSQL geçişi** — `db.js`'in PG versiyonu
10. **Trend analysis** — son 30 gün uptime grafiği, Slack'e haftalık özet

---

## Sonuç

Bu proje **küçük ama tam** bir Node.js uygulaması:
- I/O ağırlıklı (HTTP, DB, dosya)
- Periyodik (cron)
- İnteraktif (REPL)
- Bildirimli (Slack)
- Persistan (SQLite)

Buradaki desenler — REPL pattern, prepared statements, proxy agent, async paralelizm, file-as-source-of-truth — başka projelerde de doğrudan kullanabilirsin.

Bir parçayı daha derinlemesine anlamak istersen, ilgili modülü açıp yorumları takip et. Soru olursa konuş.
