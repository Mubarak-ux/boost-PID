/* Pengaturan dashboard online. Boleh di-upload ke GitHub: tidak ada password di sini.
 * mqttHost  : "Address" deployment EMQX Cloud Serverless (halaman Overview), tanpa mqtts:// dan tanpa port.
 *             Kalau dikosongkan, alamat diisi manual di form login.
 * mqttWsPort: port WebSocket TLS (EMQX Serverless: 8084, path /mqtt).
 * topicPrefix harus sama dengan MQTT_PREFIX di firmware ESP32 (secrets.h).
 */
window.BOOST_CONFIG = {
  mqttHost: 'q3a13aff.ala.asia-southeast1.emqxsl.com',
  mqttWsPort: 8084,
  topicPrefix: 'boost',
};
