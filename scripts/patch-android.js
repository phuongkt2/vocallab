/*
 * patch-android.js
 * Thêm quyền Micro + lưu file vào AndroidManifest.xml sau khi chạy `npx cap add android`.
 * Capacitor tự chuyển yêu cầu getUserMedia của WebView thành hộp thoại xin quyền RECORD_AUDIO,
 * nhưng chỉ khi quyền đó được khai báo trong manifest.
 */
const fs = require('fs');
const path = require('path');

const manifestPath = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
if (!fs.existsSync(manifestPath)) {
  console.error('Không tìm thấy ' + manifestPath + ' — hãy chạy `npx cap add android` trước.');
  process.exit(1);
}

let xml = fs.readFileSync(manifestPath, 'utf8');

const permissions = [
  '<uses-permission android:name="android.permission.RECORD_AUDIO" />',
  '<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />',
  '<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="29" />',
  '<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />',
  '<uses-permission android:name="android.permission.READ_MEDIA_AUDIO" />',
  '<uses-feature android:name="android.hardware.microphone" android:required="false" />'
];

const missing = permissions.filter((line) => {
  const name = line.match(/android:name="([^"]+)"/)[1];
  return !xml.includes('"' + name + '"');
});

if (missing.length) {
  xml = xml.replace('</manifest>', '    ' + missing.join('\n    ') + '\n</manifest>');
}

if (!xml.includes('requestLegacyExternalStorage')) {
  xml = xml.replace('<application', '<application\n        android:requestLegacyExternalStorage="true"');
}

fs.writeFileSync(manifestPath, xml);
console.log('AndroidManifest.xml đã được cập nhật (' + missing.length + ' quyền mới).');
