# VocalLab – Tông Chuẩn 🎤

Ứng dụng luyện hát chạy 100% offline, xử lý âm thanh hoàn toàn trên máy (Web Audio API + thuật toán YIN), đóng gói Android APK bằng Capacitor.

## Cấu trúc thư mục

```
vocallab/
├── www/                        # Mã nguồn web (webDir của Capacitor)
│   ├── index.html              # Giao diện 4 tab
│   ├── style.css               # Dark mode, mobile-first
│   ├── app.js                  # Module A–D, Synth piano, ghi âm
│   ├── pitch-processor.js      # Thuật toán YIN + tiện ích nốt nhạc
│   ├── manifest.json           # PWA manifest
│   ├── sw.js                   # Service Worker (offline khi chạy dạng PWA)
│   └── icons/                  # Icon 192/512/SVG
├── assets/icon-only.png        # Icon gốc 1024px để sinh icon Android
├── scripts/patch-android.js    # Thêm quyền RECORD_AUDIO… vào AndroidManifest
├── capacitor.config.json
├── package.json
└── .github/workflows/build-apk.yml
```

## Chức năng

| Module | Nội dung |
|---|---|
| A. Chỉnh tông | Hz, tên nốt (C2–C6), cents ±50, đồng hồ kim + thanh trượt đổi màu Xanh (<15¢) / Vàng (15–30¢) / Đỏ (>30¢), báo hát non/già |
| B. Quãng giọng | Đo nốt trầm & cao (ngân 3 giây), tính số quãng tám, phân loại Bass/Baritone/Tenor/Alto/Soprano, lưu `localStorage` |
| C. Luyện thanh | Cột hơi 4-4-20s kèm đo dB & chấm độ đều · Bắt tông ngẫu nhiên trong quãng giọng + chấm điểm · Chạy gam Đô-Rê-Mi-Pha-Son-Pha-Mi-Rê-Đô, 60–140 BPM, tự nâng nửa cung |
| D. Phòng thu | Nạp beat từ máy, đường cao độ thời gian thực, tốc độ 0.75–1.25x (giữ nguyên tông), lặp A-B, ghi âm trộn giọng + beat, nghe lại, lưu/chia sẻ |

## Build APK bằng GitHub Actions (không cần cài gì trên máy)

1. Tạo repo mới trên GitHub, đẩy toàn bộ thư mục này lên nhánh `main`.
2. Vào tab **Actions** → workflow **Build Android APK** sẽ tự chạy (hoặc bấm *Run workflow*).
3. Chạy xong (~5–8 phút), mở lượt chạy → mục **Artifacts** → tải `VocalLab-app-debug` (file zip chứa `app-debug.apk`).
4. Chép APK vào điện thoại, cho phép "Cài ứng dụng không rõ nguồn gốc" và cài đặt.

## Build trên máy tính

Yêu cầu: Node.js 18+, JDK 17, Android SDK (Android Studio).

```bash
npm install
npm run android:add      # tạo thư mục android/ + thêm quyền micro
npm run build:apk        # => android/app/build/outputs/apk/debug/app-debug.apk
```

Chạy thử trên trình duyệt: `npm run serve` rồi mở http://localhost:8080 (micro chỉ hoạt động trên `localhost` hoặc HTTPS).

## Ghi chú kỹ thuật

- **Quyền micro trong WebView:** Capacitor tự chuyển yêu cầu `getUserMedia` thành hộp thoại xin quyền Android, nhưng chỉ khi `RECORD_AUDIO` có trong `AndroidManifest.xml`. Script `scripts/patch-android.js` lo phần này (workflow tự gọi).
- **Độ chính xác:** Micro mở với `echoCancellation/noiseSuppression/autoGainControl = false` để không làm méo cao độ. Nên **đeo tai nghe** khi chạy gam và ghi âm để micro không bắt tiếng đàn/beat.
- **Lưu bản thu trên APK:** ghi vào `Documents/VocalLab/` qua plugin `@capacitor/filesystem`; nếu máy chặn thì tự mở bảng chia sẻ (`@capacitor/share`) để lưu vào Drive, Zalo, Files…
- **Định dạng bản thu:** `.webm` (Opus) trên Android; trên Safari là `.m4a`.
- APK debug dùng để cài thử. Muốn đưa lên Google Play cần build `assembleRelease`/`bundleRelease` và ký bằng keystore riêng.
