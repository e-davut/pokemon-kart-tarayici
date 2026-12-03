# Pokémon Kart Tarayıcı

Telefon kamerasıyla Pokémon kartlarını tanıyan, koleksiyonunu ve piyasa fiyatlarını
takip eden, **tamamen tarayıcıda çalışan** (sunucusuz) web uygulaması.

A serverless browser app that recognizes Pokémon cards with your phone camera,
tracks your collection, and shows market prices.

### ▶ [Canlı Demo](https://e-davut.github.io/pokemon-kart-tarayici/)

<p align="center">
  <img src="screenshots/tara.png" width="240" alt="Canlı tarama ekranı" />
  <img src="screenshots/koleksiyon.png" width="240" alt="Koleksiyon ekranı" />
  <img src="screenshots/desteler.png" width="240" alt="Desteler ekranı" />
</p>

## Özellikler

- **Canlı kamera ile deklanşörsüz tarama** — kart otomatik bulunur, perspektifi
  düzeltilir ve tanınır.
- **9'lu binder sayfası** — tek fotoğrafta 9 kart birlikte algılanır ve eşlenir.
- **20.800+ kartlık veritabanı** — görsel embedding ile eşleştirme; model
  eğitimi gerekmez.
- **Varyant seçimi** — Normal / Holo / Reverse Holo / 1st Ed. / Unlimited gibi
  TCGplayer varyantları; koleksiyonda sonradan değiştirilebilir.
- **Koleksiyon yönetimi** — adet takibi, Pokémon veya sete göre gruplama,
  set özeti ve tahmini değer.
- **Fiyatlar** — TCGplayer (USD) ve Cardmarket (EUR) piyasa verileri; eBay'de
  arama bağlantısı.
- **Yedekleme** — JSON dışa/içe aktarım (taşınabilir biçim) ve Excel uyumlu CSV.
- **Deste kurucu** — 60 kart sayacı, 4 kopya kuralı uyarısı, kart başına varyant
  seçimi, “en ucuz baskı / seçili baskı” fiyatı, kategori ve set özeti; deste
  listesini metin olarak dışa/içe aktarma.
- **Otomatik tema destesi** — bir Pokémon ya da tür seç; uygulama 60 kartlık
  tahmini bir liste üretip piyasa fiyatını çıkarır. Kaydedip elle düzenleyebilirsin.
- **Özel desteler** — kendi listelerini oluştur, kart arayıp ekle.
- **PWA** — "Ana ekrana ekle" ile tam ekran uygulama gibi kullanılır; veriler
  yüklendikten sonra tarama internet olmadan da çalışır.

## Nasıl çalışır?

1. Kameradan gelen kare, **OpenCV.js** ile işlenir: kenarlar, konturlar ve kart
   dörtgenleri bulunur; perspektif düzeltilir.
2. Düzeltilmiş kart görüntüsü, **MobileNetV3** modeli (ONNX, onnxruntime-web,
   WASM) ile 960 boyutlu bir vektöre çevrilir.
3. Vektör, **int8** sıkıştırılmış referans indeksinde (20.758 kart) kosinüs
   benzerliğiyle aranır.
4. Aynı çizime sahip yeniden baskıları (reprint) ayırmak için kartın alt şeridi
   (set sembolü/numara bölgesi) ayrı bir indeksle yeniden sıralamada kullanılır.
5. Eşleşen kartın set/numara bilgisi ve fiyatları paket verisinden gösterilir.

Tüm hesaplama cihazda yapılır; tanıma için sunucu gerekmez.

## Teknolojiler

- **Arayüz:** Vanilla JavaScript, CSS (mobil öncelikli, PWA)
- **Görüntü işleme:** OpenCV.js 4.12
- **Çıkarım:** onnxruntime-web 1.31 (WASM) + MobileNetV3 (PyTorch → ONNX)
- **Arama:** NumPy ile üretilen int8 indeks üzerinde JavaScript kNN
- **Veri üretimi (Python):** katalog indirme, görsel embedding üretimi,
  int8 paketleme

## Veri kaynakları

- Kart kataloğu: [pokemontcg.io](https://pokemontcg.io) (20.811 kart, 177 set)
- Fiyatlar: TCGplayer ve Cardmarket (pokemontcg.io üzerinden, snapshot)
- Kart görselleri depoda **yer almaz**; yalnızca URL'leri saklanır. Referans
  vektörler resmi kart görsellerinden üretilmiştir.

> Bu proje Pokémon ile bağlantılı değildir; bir hayran projesidir. Pokémon ve
> ilgili markalar Nintendo / Creatures Inc. / GAME FREAK'e aittir.

## Çalıştırma

Statik site; herhangi bir web sunucusu yeterlidir:

```bash
python -m http.server 8001 --directory .
```

Ardından `http://localhost:8001` adresini açın. İlk açılışta ~95 MB veri
indirilir (Wi-Fi önerilir); sonraki açılışlar tarayıcı önbelleğinden hızlıdır.

## Bilinen sınırlar ve yol haritası

- Aynı sanatı paylaşan reprint'lerde (ör. Base Set / Legendary Collection)
  set ayrımı bazen karışabilir — OCR ile numara/sembol doğrulaması planlı.
- Fiyatlar üretim tarihindeki snapshot'tır; tazelemek için veri paketi yenilenir.
- Hesap/senkron yok; koleksiyon cihazda tutulur ve JSON yedeğiyle taşınabilir.
- 53 kartın resmi kaynakta görseli yoktur; eşleşemez.
- Otomatik tema destesi bir başlangıç noktası ve fiyat tahminidir; evrim
  zincirleri ve format legalitesi (Standard/Expanded) hesaba katılmaz. Üretilen
  listeyi düzenleyerek kendi destenizi kurun.
