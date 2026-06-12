# BTK Monitor

Domainleri Froxy TR residential proxy üzerinden **çıplak TLS handshake** ile periyodik kontrol eder ve BTK engellemesini **SNI-diferansiyel** yöntemiyle tespit eder. Amaç: Slack'e **sıfır yanlış pozitif** ile alarm üretmek.

Modern BTK engellemesi (2025+) TLS ClientHello içindeki SNI'yı okuyup TCP RST enjekte ederek yapılıyor. Sorun şu: tek bir `ECONNRESET` gözlemi, gerçek bir BTK RST'i mi yoksa proxy/şebeke gürültüsü mü olduğunu söyleyemez. Eski sürüm bu yüzden ya çok alarm üretiyordu ya da (gürültüyü bastırınca) gerçek engellemeyi kaçırıyordu.

**Çözüm — kontrollü deney.** Tek gözlemden çıkarım yapmak yerine, her şüpheli için aynı turda küçük bir deney koşuyoruz: aynı hedefe hem gerçek SNI hem zararsız bir kontrol SNI'sı gönderiyoruz, ayrıca o anda proxy/yolun sağlığını kanıtlayan bir kontrol akışı çalıştırıyoruz. Gerçek bir SNI-RST engellemesi, **yalnızca engelli SNI'da RST üretip zararsız SNI'da sunucuya ulaşan** tek olaydır. Taşıma gürültüsü SNI'dan bağımsızdır (ya ikisini de keser ya hiçbirini), bu yüzden bu deseni asla taklit edemez. İşte yanlış pozitifi sıfıra iten asimetri budur.

## Mimari

```
Her ~10 dk (±jitter) → proxy sağlık kapısı (1 kontrol handshake)
  └─ sağlıksızsa: tur atlanır; N tur üst üste sağlıksızsa → [MONITOR DEGRADED] Slack
  └─ sağlıklıysa, her domain için (karışık sırada, aralıklı):

     Tier 0 — Canlılık: tek çıplak-TLS handshake (gerçek SNI)
        ├─ ServerHello → OK            (sunucuya ulaşıldı, engel yok)
        ├─ TLS alert   → OK            (sunucu cevap verdi = ulaşıldı, RST değil)
        ├─ BTK cert    → BLOCKED       (sinkhole/MITM sertifikası)
        ├─ TLS-katmanı RST → Tier 1'e yüksel
        └─ timeout/dns/diğer → SUSPICIOUS (sessiz)

     Tier 1 — Doğrulama matrisi (yalnızca RST şüphelisi için):
        p4: kontrol host + kendi SNI'sı   → ulaşılamazsa TRANSPORT_FAIL (sessiz)
        p2: hedef + zararsız SNI           → ulaşıldıysa SNI'ya özgü RST kanıtlandı
        p3: kontrol host + engelli SNI     → o da RST ise güven = "certain"
        → BLOCKED  ⇔  p1=RST ∧ p2=ulaştı ∧ p4=ulaştı

State değişimi → CONFIRM_ROUNDS tur üst üste doğrulanınca Slack
Canary (bilinen-engelli) her tur → engel okumazsa → [DETECTOR BLIND] Slack
Her gün 09:00 → hâlâ BLOCKED özeti + monitör canlılık satırı → Slack
```

## Neden çıplak TLS (HEAD değil)?

- BTK RST'i TLS handshake'in ortasında gelir; HTTP katmanına hiç ulaşılmaz. Bu yüzden HTTP isteğine gerek yok — sadece handshake sonucuna bakıyoruz.
- Handshake `ServerHello`/`RST` anında soketi kapatıyoruz: **HTTP isteği göndermiyoruz, gövde indirmiyoruz.** Engelli prob ~1 KB, OK prob ~4-5 KB.
- HEAD isteği bir tarayıcıda görülmez — tarayıcı GET yapar. Çıplak bir TLS handshake "kullanıcı sayfadan ayrıldı" gibi görünür: hem daha ucuz hem daha az dikkat çekici.

## Bant genişliği bütçesi (1 GB/ay kotası)

Katmanlı yapı sayesinde maliyet düşük: OK domain'ler turun çoğunda tek handshake'le kapanır; yalnızca RST şüphelileri 4-prob matrisi öder.

- Tier 0: 5 domain × ~4 KB × 4.320 tur/ay ≈ **~86 MB/ay** (kotanın ~%8.6'sı)
- Tier 1 yükseltmeler + Tier 2 + canary: birkaç MB
- **Toplam ≈ ~100 MB/ay** — 5 dk aralığa insen bile (~200 MB) bol pay var.

Asıl kısıt kota değil, sinyal ayrıştırmaydı; bütçe diferansiyel deneyi rahatça karşılıyor.

## Kurulum

```powershell
cd C:\Users\Aras-Work\btk-monitor
npm install
```

`.env.example` dosyasını `.env` olarak kopyala ve doldur. Önemli değişkenler:

```
PROXY_HOST / PROXY_PORT / PROXY_USER / PROXY_PASS   # Froxy TR residential
SCHEDULE_CRON=*/10 * * * *      # kontrol aralığı (her tetik jitter'lı)
SLACK_WEBHOOK_URL=...           # boş bırakılırsa Slack kapalı
CONTROL_HOST=www.cloudflare.com # yol sağlığı kontrolü (kendi SNI'sıyla)
CONTROL_SNI=www.wikipedia.org   # hedefe gönderilen zararsız SNI
CANARY_DOMAIN=                  # bilinen-engelli sentinel (üretimde ŞİDDETLE önerilir)
CONFIRM_ROUNDS=2                # alarm öncesi üst üste doğrulama turu
SCHEDULE_JITTER_MS=120000       # her tetiğe rastgele gecikme
PROBE_GAP_MS / INTER_PROBE_MS   # prob aralıkları (burst imzasından kaçın)
PROXY_DOWN_ALERT_ROUNDS=3       # kaç sağlıksız turdan sonra degraded alarmı
PROXY_SESSION_FORMAT=           # Froxy sticky-session şablonu ({sid}/{min}) — boşsa quorum modu
QUORUM_SAMPLES=5               # quorum modunda domain başına tur başına örnek sayısı
QUORUM_WINDOW=12              # quorum kayan pencere (tur)
QUORUM_BLOCK_THRESHOLD=2     # blok onayı için penceredeki pozitif tur sayısı
AUTO_START=false                # açılışta scheduler'ı otomatik başlat
WEB_PORT=3000
```

> **CANARY_DOMAIN'i ayarla.** Bilinen-engelli bir domain (ör. eski bir mahkeme kararlı site) gir. Her tur kontrol edilir; "engelli" okumayı bırakırsa BTK yöntem değiştirmiş ya da TR vantaj noktamız bozulmuş demektir → `[DETECTOR BLIND]` alarmı. Aynı zamanda canlılık nabzıdır.

## Kullanım

```powershell
npm start
```

Aynı anda iki arayüz açılır:

- **Web panel**: `http://127.0.0.1:3000` — localhost-only.
- **REPL**: aynı terminalde interaktif konsol.

Scheduler açılışta **otomatik başlamaz** (gözetimsiz dağıtımda `AUTO_START=true` yap). Aksi halde `start` yaz.

### REPL komutları

| Komut | Açıklama |
|---|---|
| `add <domain>` | İzleme listesine domain ekle |
| `remove <domain>` | Domain çıkar |
| `list` | Tüm domainleri ve son durumlarını göster |
| `check <domain>` | Manuel SNI-diferansiyel prob (yalnızca geçmişe yazar, last_status'u değiştirmez) |
| `checkall` | Tüm domainleri hemen kontrol et |
| `history <domain>` | Son 20 kontrol kaydını göster |
| `start` / `stop` | Scheduler'ı başlat/durdur |
| `proxy on\|off` | Proxy'yi aç/kapat |
| `interval <cron>` | Aralığı değiştir (geçersizse reddedilir) |
| `slack set <url>` / `slack test` | Slack webhook ayarı / test |
| `status` | Mevcut ayarları (canary dahil) göster |
| `quit` | Çıkış |

### Web panel API

| Endpoint | Açıklama |
|---|---|
| `GET /api/status` | Scheduler + proxy + slack + canary durumu |
| `GET /api/domains` | Tüm domainler ve son durumlar |
| `POST /api/domains` `{domain}` / `DELETE /api/domains/:domain` | Ekle / sil |
| `POST /api/domains/:domain/check` | Manuel diferansiyel prob |
| `GET /api/domains/:domain/history?limit=20` | Geçmiş |
| `POST /api/scheduler/start` \| `/stop` \| `/run` | Scheduler kontrolü |
| `POST /api/scheduler/interval` `{cron}` | Aralık değiştir (geçersizse 400) |
| `POST /api/proxy` `{enabled}` / `POST /api/slack/webhook` `{url}` / `POST /api/slack/test` | Ayarlar |
| `POST /api/reload` / `GET /api/logs` | domains.txt yeniden oku / son loglar |

## Slack mesaj kuralları

| Durum | Slack |
|---|---|
| `OK → BLOCKED` (CONFIRM_ROUNDS doğrulandı) | Anında bildirim (confidence + evidence ile) |
| `BLOCKED → OK` (recovery doğrulandı) | Anında bildirim |
| Hâlâ BLOCKED | Sadece günde 1 kez (09:00 özet) |
| `SUSPICIOUS` / `TRANSPORT_FAIL` | Sessiz (alarm üretmez) |
| Proxy N tur sağlıksız | `[MONITOR DEGRADED]` — "tespit şu an kör" |
| Canary engel okumuyor | `[DETECTOR BLIND]` — yöntem/vantaj bozulmuş olabilir |

Sessizlik artık anlamlıdır: monitör kendini izleyemez hale gelirse (proxy çöküşü, kör canary) bunu ayrı bir meta-alarmla bildirir.

## Tespit yöntemi — neden sıfır yanlış pozitif

Bir alarm yalnızca **çarpımsal bir kapıdan** geçerse ateşlenir:

1. **SNI'ya özgü.** Engelli SNI RST alırken zararsız SNI aynı hedefe ulaşıyor. Taşıma gürültüsü SNI'dan bağımsızdır → bu deseni üretemez.
2. **Kontrol sağlıklı.** Aynı anda kontrol host'una ulaşılıyor → RST'in nedeni proxy/yol çöküşü değil.
3. **Zamansal debounce.** Geçiş, `CONFIRM_ROUNDS` tur üst üste tekrar etmeden last_status değişmez, Slack atılmaz.

Her kapı bağımsız bir yanlış-pozitif sınıfını eler. Ayrıca **TLS alert ≠ RST**: bir sunucu tanımadığı SNI'ya düzgün bir TLS alert ile cevap verir (sunucuya *ulaşıldı* = engel yok); sansür ise iyi biçimli alert göndermez, RST enjekte eder. Bu ayrım kodun yaptığı en kritik karardır.

**İkincil sinyal — cert anomalisi.** Handshake tamamlanıp sunulan sertifika BTK bilgilendirme host'larına işaret ediyorsa (sinkhole/MITM) → doğrudan BLOCKED.

### Vantaj modu — TR ISP'leri tutarsız uyguluyor

BTK engellemesi ISP bazında uygulanıyor; gerçekten engelli bir domain, rastgele bir TR exit'inden ancak **~%5-15** oranında BLOCKED okunur (ölçüldü). İki mod var:

- **Pinned (canary-gated)** — `PROXY_SESSION_FORMAT` ayarlıysa: her tur, canary BLOCKED okuyana kadar Froxy sticky session'ları döndürülür, sonra o **doğrulanmış-uygulayan exit** sabitlenip tüm domainler oradan kontrol edilir. En isabetli, en az bant genişliği. Froxy planında sticky session gerekir.
- **Quorum (fallback)** — `PROXY_SESSION_FORMAT` boşsa: exit sabitlenemediği için domain başına tur başına `QUORUM_SAMPLES` rastgele exit örneklenir; diferansiyel sıfır-FP olduğundan **tek bir SNI-RST gözlemi = en az bir TR ISP'de engelli**. Domain, kayan pencerede `QUORUM_BLOCK_THRESHOLD` turda pozitifse BLOCKED; pencere tümüyle pozitifsiz olunca recovery. ~600 MB/ay (kotanın içinde).

> **Froxy notu (2026-06-05):** Bu hesapta sticky session formatı `wifi;tr;;;sessid-{sid};sesstime-{min}` doğru ama backend "unable to get suitable node" (HTTP 500) dönüyor — sticky plan tarafında etkin değil. Etkinleştirilince `PROXY_SESSION_FORMAT`'ı set et, otomatik pinned moda geçer. O zamana kadar quorum modu çalışır.

### Dürüst sınırlar

- "Sıfır" yapısaldır, ispatlanabilir değil: test edebildiğimiz hiçbir başarısızlık modundan alarm çıkmaz, ama değişen bir ağ her zaman sürpriz yapabilir.
- Küçük bir **yanlış negatif** riski takas edilir: BTK SNI'dan bağımsız topyekûn RST'e geçerse diferansiyel bunu taşıma hatası sanar. Bunu **canary** yakalar (engel okumayı bırakırsa meta-alarm).
- Quorum modunda tespit gecikmesi pencere boyutuna bağlıdır (varsayılan ~2-5 tur ile blok onayı; recovery tam pencere ~2 saat).

### Neden proxy zorunlu?

TR ISP recursive resolver'ları ve SNI inspection altyapısı yalnızca TR şebekesinden görünür. Yurt dışından çalışan monitör için Froxy exit'i TR'de olduğundan ISP'nin gördüğünü görür. Projeyi TR'deki bir VPS'e taşırsan proxy'siz (bandwidth ≈ 0) çalışabilir.

## Veri saklama

`data.db` (SQLite) proje kökünde: `domains` (son durumlar), `checks` (tüm geçmiş, ham sinyal — `canary:` önekli kayıtlar dahil), `settings`. Tek-tablo şeması PostgreSQL göçünü kolaylaştırmak için korunuyor. **Not:** `checks` tablosu sınırsız büyür; ileride bir saklama/budama politikası eklenebilir.

## Üretim — pm2 (otomatik restart + reboot)

Detached çalışırken REPL kapanır (TTY yok); kontrol **web panel** (`http://127.0.0.1:3000`) veya `pm2` üzerinden.

```powershell
pm2 start ecosystem.config.js   # başlat (cwd .env için ecosystem'de ayarlı)
pm2 save                        # süreç listesini kaydet (resurrect bunu kullanır)
pm2 status                      # durum
pm2 logs btk-monitor            # canlı log
pm2 restart btk-monitor         # .env veya kod değişince GEREKLİ (.env boot'ta okunur)
pm2 stop btk-monitor            # durdur
```

**Reboot'ta otomatik başlatma (Windows):** `pm2-windows-startup` ile login'de `pm2 resurrect` çalışır:

```powershell
npm install -g pm2-windows-startup
pm2-startup install
pm2 save
```

> **Notlar.** (1) Bu **login** tabanlıdır (HKCU Run), boot-öncesi değil — kimse login olmazsa başlamaz. Gerçek headless/servis için `pm2-installer` (Windows Service) veya `nssm` kullan. (2) Süreç listesini her değiştirdiğinde `pm2 save` çalıştır, yoksa resurrect eski listeyi geri yükler. (3) nvm-for-windows: startup yolu aktif node sürümüne (v20.18.0) bağlı; nvm ile sürüm değiştirirsen `pm2-startup install` + `pm2 save` tekrar gerekir.

## Başka makineye taşıma

Tüm klasörü kopyala (`node_modules` hariç), hedefte `npm install`. `.env`'i yeni makinede ayarla.
