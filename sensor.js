// =====================================================================
// sensor.js -> PERCEPTION LAYER (simulasi ESP32 + RFID + OBD-II + aktuator)
// Menjalankan skenario otomatis sesuai workflow PPT:
//   MASUK : UHF RFID Reader baca tag (EPC) -> tunggu pintu terbuka -> mobil masuk
//   KELUAR: OBD-II (BLE) deteksi mesin menyala + menuju pintu -> tunggu pintu -> mobil keluar
// Semua data SIMULASI (acak/terjadwal), bukan hardware.
// =====================================================================
const mqtt = require("mqtt");

const BROKER_URL = process.env.BROKER_URL || "mqtt://broker.hivemq.com";
const BASE = "korompis/smart-garage"; // sama di sensor.js dan processor.js
const DEVICE_ID = "esp32-001";

const T = {
  rfid: `${BASE}/${DEVICE_ID}/rfid`,         // ESP32 -> gateway
  obd: `${BASE}/${DEVICE_ID}/obd`,           // ESP32 -> gateway
  presence: `${BASE}/${DEVICE_ID}/presence`, // ESP32 -> gateway (mobil di dalam/luar)
  actuator: `${BASE}/${DEVICE_ID}/actuator`, // ESP32 -> gateway (status pintu/lampu/alarm)
  command: `${BASE}/${DEVICE_ID}/command`,   // gateway -> ESP32
};

// Waktu simulasi (ms). Bisa dipercepat lewat environment variable.
const num = (name, def) => Number(process.env[name] ?? def);
const DOOR_MOVE_MS = num("DOOR_MOVE_MS", 2000);   // lama motor stepper menggerakkan pintu
const DRIVE_MS = num("DRIVE_MS", 3000);           // lama mobil melewati pintu
const GAP_MS = num("SCENARIO_GAP_MS", 8000);      // jeda antar skenario
const WAIT_DOOR_MS = num("WAIT_DOOR_MS", 5000);   // mobil menunggu pintu terbuka
const STUCK_RATE = num("STUCK_RATE", 0.1);        // peluang mobil "macet" di pintu (uji alarm)
const STUCK_HOLD_MS = num("STUCK_HOLD_MS", 20000); // lama mobil macet sebelum mesin dimatikan
const OBD_INTERVAL_MS = num("OBD_INTERVAL_MS", 10000); // OBD-II kirim status berkala (mobil parkir)

// Mobil simulasi. 3 mobil terdaftar (garasi muat 2 -> mobil ke-3 menguji "garasi penuh").
// Tag E200-9999-ZZZZ TIDAK ada di config/vehicles.json (uji penolakan).
const CARS = {
  "E200-0001-AAAA": { vin: "MHFXX0000TEST0001" },
  "E200-0002-BBBB": { vin: "MHFXX0000TEST0002" },
  "E200-0003-CCCC": { vin: "MHFXX0000TEST0003" },
  "E200-9999-ZZZZ": { vin: "MHFXX0000TEST9999" },
};
const REGISTERED = ["E200-0001-AAAA", "E200-0002-BBBB", "E200-0003-CCCC"];

// ---- State perangkat ----
let doorState = "closed"; // "open" | "closed"
let lights = "off";       // "on" | "off"
let alarm = false;
let moving = false;
let openSeq = 0;          // naik setiap perintah "open" diproses
const inside = new Set(); // mobil yang SEBENARNYA ada di dalam (kondisi dunia simulasi)
const engineOn = new Set(); // mobil yang mesinnya sedang menyala

const client = mqtt.connect(BROKER_URL, { connectTimeout: 10_000, reconnectPeriod: 2_000 });
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (arr) => arr[rand(0, arr.length - 1)];

async function waitUntil(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(100);
  }
  return fn();
}

function pub(topic, obj) {
  const payload = { deviceId: DEVICE_ID, ...obj, timestamp: new Date().toISOString() };
  client.publish(topic, JSON.stringify(payload), { qos: 1 }, (err) => {
    if (err) console.error("❌ Publish error:", err.message);
  });
  return payload;
}

// ---- OBD-II adapter (via BLE): status mesin tiap mobil ----
// movingToDoor=false -> hanya laporan status, gateway mengabaikannya.
function publishObd(epc, on, extra = {}) {
  if (on) engineOn.add(epc);
  else engineOn.delete(epc);
  return pub(T.obd, {
    vin: CARS[epc].vin,
    engineOn: on,
    movingToDoor: false,
    speedKmh: 0,
    rpm: on ? rand(700, 900) : 0,
    ...extra,
  });
}

function publishActuator(event) {
  pub(T.actuator, { doorState, lights, alarm, event });
  console.log(`🔧 Aktuator: ${event} | pintu=${doorState} lampu=${lights} alarm=${alarm}`);
}

// ---- Aktuator (motor stepper + relay), dikendalikan gateway ----
function handleCommand(cmd) {
  if (cmd.action === "alarm") {
    alarm = true;
    console.log("🚨 ALARM menyala!");
    publishActuator("alarm-on");
    setTimeout(() => {
      alarm = false;
      publishActuator("alarm-off");
    }, 3000);
    return;
  }

  const target = cmd.action === "open" ? "open" : cmd.action === "close" ? "closed" : null;
  if (!target) return console.log("❓ Perintah tidak dikenal:", cmd.action);
  if (moving) return console.log("⏳ Motor masih bergerak, perintah diabaikan");

  const newLights = cmd.lights ?? lights;
  const eventName = target === "open" ? "door-open" : "door-closed";

  if (doorState === target) {
    // Sudah di posisi itu: cukup update lampu dan konfirmasi ke gateway
    lights = newLights;
    if (target === "open") openSeq++;
    return publishActuator(eventName);
  }

  moving = true;
  console.log(`⚙️  Stepper/relay bergerak -> ${target} ...`);
  setTimeout(() => {
    doorState = target;
    lights = newLights;
    moving = false;
    if (target === "open") openSeq++;
    publishActuator(eventName);
  }, DOOR_MOVE_MS);
}

// ---- Skenario: mobil MASUK (UHF RFID Reader baca tag EPC) ----
async function carArrives(epc) {
  const before = openSeq;
  const p = pub(T.rfid, { epc, rssi: rand(-70, -40) });
  console.log("📡 RFID terbaca:", p.epc);

  const opened = await waitUntil(() => openSeq > before && doorState === "open" && !moving, WAIT_DOOR_MS);
  if (!opened) return console.log("🚗 Pintu tidak terbuka, mobil pergi");

  console.log("🚗 Mobil masuk ...");
  await sleep(DRIVE_MS);
  inside.add(epc);
  publishObd(epc, true, { speedKmh: rand(3, 6) }); // masuk jangkauan BLE, mesin masih menyala
  pub(T.presence, { zone: "inside" });
  console.log("🅿️  Mobil sudah di dalam");
  await waitUntil(() => doorState === "closed" && !moving, WAIT_DOOR_MS * 2);
  publishObd(epc, false);
  console.log("🔑 Mesin dimatikan (parkir)");
}

// ---- Skenario: mobil KELUAR (OBD-II via BLE: mesin menyala, menuju pintu) ----
async function carLeaves() {
  const before = openSeq;
  // 10%: yang meminta keluar ternyata mobil lain (uji penolakan "ID tidak cocok")
  const leaver = pick([...inside]);
  const other = REGISTERED.find((e) => !inside.has(e));
  const requester = Math.random() < 0.1 && other ? other : leaver;

  publishObd(requester, true, {
    movingToDoor: true,
    speedKmh: rand(3, 8),
    rpm: rand(800, 1500),
    outsideClear: Math.random() > 0.1, // 10%: area luar tidak aman
  });
  console.log("🔌 OBD-II: mesin menyala, menuju pintu. VIN:", CARS[requester].vin);

  const opened = await waitUntil(() => openSeq > before && doorState === "open" && !moving, WAIT_DOOR_MS);
  if (!opened) {
    publishObd(requester, false);
    return console.log("🚗 Pintu tidak terbuka, mesin dimatikan, mobil tetap di dalam");
  }

  if (Math.random() < STUCK_RATE) {
    console.log("🛑 Mobil macet di pintu (simulasi, uji alarm timeout)");
    await sleep(STUCK_HOLD_MS);
    publishObd(requester, false);
    console.log("🔑 Pengemudi mematikan mesin, mobil tetap di dalam");
    return;
  }

  console.log("🚗 Mobil keluar ...");
  await sleep(DRIVE_MS);
  inside.delete(requester);
  engineOn.delete(requester); // sudah di luar jangkauan BLE
  pub(T.presence, { zone: "outside" });
  console.log("🛣️  Mobil sudah di luar");
  await waitUntil(() => doorState === "closed" && !moving, WAIT_DOOR_MS * 2);
}

// ---- Penjadwal skenario ----
async function runOnce() {
  // Ada mobil di dalam: 50% salah satunya keluar
  if (inside.size > 0 && Math.random() < 0.5) return carLeaves();

  // Mobil datang: 25% tag tidak terdaftar, 5% tag mobil yang sudah di dalam (uji tag ganda),
  // sisanya mobil terdaftar yang sedang di luar (kalau garasi sudah 2 mobil -> uji "garasi penuh")
  const r = Math.random();
  const outside = REGISTERED.filter((e) => !inside.has(e));
  let epc;
  if (r < 0.25 || outside.length === 0) epc = "E200-9999-ZZZZ";
  else if (r < 0.3 && inside.size > 0) epc = pick([...inside]);
  else epc = pick(outside);
  return carArrives(epc);
}

let loopStarted = false;
async function loop() {
  for (;;) {
    await sleep(GAP_MS);
    try {
      await runOnce();
    } catch (e) {
      console.error("❌ Skenario error:", e.message);
    }
  }
}

client.on("connect", () => {
  console.log(`✅ ESP32 (${DEVICE_ID}) connected to broker:`, BROKER_URL);

  client.subscribe(T.command, { qos: 1 }, (err) => {
    if (err) console.error("❌ Subscribe error:", err.message);
    else console.log("👂 Menunggu perintah di:", T.command);
  });

  publishActuator("boot");

  if (!loopStarted) {
    loopStarted = true; // cegah loop ganda saat reconnect
    loop();
    // Laporan berkala status mesin mobil yang sedang parkir
    setInterval(() => {
      for (const epc of inside) if (!engineOn.has(epc)) publishObd(epc, false);
    }, OBD_INTERVAL_MS);
  }
});

client.on("message", (topic, message) => {
  if (topic !== T.command) return;
  try {
    const cmd = JSON.parse(message.toString());
    console.log("📥 Command diterima:", JSON.stringify(cmd));
    handleCommand(cmd);
  } catch {
    console.error("❌ Command bukan JSON valid");
  }
});

client.on("reconnect", () => console.log("🔄 Reconnecting..."));
client.on("error", (err) => console.error("❌ MQTT error:", err.message));
client.on("close", () => console.log("🔌 Connection closed"));