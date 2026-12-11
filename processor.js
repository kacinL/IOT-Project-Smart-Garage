// =====================================================================
// processor.js -> PROCESSING LAYER (Edge Gateway + integrasi blockchain)
// - Menerima pesan ESP32 lewat MQTT
// - Memvalidasi kendaraan (database internal: config/vehicles.json)
// - Mengirim perintah pintu/lampu/alarm ke ESP32
// - Mencatat setiap kejadian penting ke smart contract (GarageLog)
// Alur mengikuti flowchart PPT (masuk & keluar).
// =====================================================================
const mqtt = require("mqtt");
const { getGarageContract } = require("./src/contractClient");
const { sha256Hex } = require("./src/hash");
const { saveMessage } = require("./src/messageStore");
const { EVENT, loadVehicles, readAllRecords, replayInside } = require("./src/garageState");

const BROKER_URL = process.env.BROKER_URL || "mqtt://broker.hivemq.com";
const BASE = "korompis/smart-garage"; // sama di sensor.js dan processor.js
const DEVICE_ID = "esp32-001";
const TIMEOUT_MS = Number(process.env.GATEWAY_TIMEOUT_MS ?? 15000); // batas tunggu mobil

const T = {
  rfid: `${BASE}/${DEVICE_ID}/rfid`,
  obd: `${BASE}/${DEVICE_ID}/obd`,
  presence: `${BASE}/${DEVICE_ID}/presence`,
  actuator: `${BASE}/${DEVICE_ID}/actuator`,
  command: `${BASE}/${DEVICE_ID}/command`,
};

// Database kendaraan dibaca ULANG setiap validasi, jadi kendaraan yang baru
// ditambahkan ke config/vehicles.json langsung dikenali tanpa restart gateway.
const byEpc = (epc) => loadVehicles().find((v) => v.epc === epc);
const byVin = (vin) => loadVehicles().find((v) => v.vin === vin);

// ---- State gateway ----
// IDLE -> VALIDATING -> WAIT_PRESENCE (pintu terbuka, tunggu mobil lewat)
//      -> WAIT_CLOSED (tunggu pintu tertutup) -> LOGGING -> IDLE
let state = "IDLE";
let flow = null; // { type: "entry" | "exit", epc, timer }
let inside = new Map(); // epc -> timestamp masuk (dipulihkan dari blockchain saat start)

// ---- Antrian transaksi (hindari bentrok nonce) ----
let txChain = Promise.resolve();
function enqueue(fn) {
  const p = txChain.then(fn);
  txChain = p.catch(() => {}); // antrian lanjut walau satu transaksi gagal
  return p;                    // pemanggil tetap menerima error-nya
}

// ctx = { raw, topic, hash }: pesan MQTT asli + SHA-256-nya.
// Hash ikut disimpan di blockchain (argumen ke-4), pesan asli disimpan di
// data/messages.jsonl dengan kunci nomor record, supaya bisa diverifikasi ulang.
function logEvent(epc, type, detail = "", ctx) {
  return enqueue(async () => {
    const { contract } = getGarageContract();
    const tx = await contract.logEvent(epc, EVENT.indexOf(type), detail, ctx.hash);
    const receipt = await tx.wait(1);
    const ev = receipt.events.find((e) => e.event === "GarageEvent");
    const index = ev.args.index.toNumber();
    saveMessage({ index, topic: ctx.topic, raw: ctx.raw });
    console.log(`⛓️  [${type}] ${epc} ${detail} | #${index} | hash ${ctx.hash.slice(0, 12)}... | block ${receipt.blockNumber} | tx ${tx.hash.slice(0, 12)}...`);
  });
}

let client;
function sendCommand(cmd) {
  console.log("📨 Command ke ESP32:", JSON.stringify(cmd));
  client.publish(T.command, JSON.stringify(cmd), { qos: 1 });
}

function reset() {
  if (flow && flow.timer) clearTimeout(flow.timer);
  flow = null;
  state = "IDLE";
}

function armTimeout() {
  if (flow.timer) clearTimeout(flow.timer);
  const f = flow;
  f.timer = setTimeout(() => onTimeout(f), TIMEOUT_MS);
}

// Timeout: kirim alarm, catat error. Pintu TIDAK ditutup otomatis
// (mobil mungkin masih berada di pintu).
async function onTimeout(f) {
  console.log(`⏱️  Timeout (${f.type}, state=${state}) -> alarm`);
  sendCommand({ action: "alarm" });
  try {
    await logEvent(f.epc, "ERROR", `timeout-${f.type}-${state}`, f.ctx);
  } catch (e) {
    console.error("❌ Gagal mencatat ERROR:", e.message);
  }
  reset();
}

// ---------------------------------------------------------------------
// MASUK: RFID terbaca
// ---------------------------------------------------------------------
async function handleRfid(m, ctx) {
  if (state !== "IDLE") return console.log("⏳ Gateway sibuk, RFID diabaikan:", m.epc);
  state = "VALIDATING";
  try {
    const v = byEpc(m.epc);
    if (!v) {
      await logEvent(m.epc, "DENIED_UNREGISTERED", "tag-not-in-database", ctx);
      console.log("🚫 Tag tidak terdaftar -> pintu tetap tutup");
      return reset();
    }

    // Garasi muat >1 mobil: tag yang tercatat SUDAH di dalam tidak boleh "masuk" lagi
    // (kalau tidak, jumlah kendaraan bertambah padahal mobilnya sama; bisa jadi tag kloning)
    if (inside.has(m.epc)) {
      await logEvent(m.epc, "ERROR", "already-inside", ctx);
      console.log("🚫 Kendaraan ini tercatat sudah di dalam (tag ganda?) -> pintu tetap tutup");
      return reset();
    }

    const { contract } = getGarageContract();
    const [count, capacity] = await Promise.all([contract.vehicleCount(), contract.capacity()]);
    if (count.gte(capacity)) {
      await logEvent(m.epc, "DENIED_FULL", `count=${count}/${capacity}`, ctx);
      console.log("🚫 Garasi penuh -> pintu tetap tutup");
      return reset();
    }

    await logEvent(m.epc, "ENTRY_APPROVED", v.plate, ctx);
    flow = { type: "entry", epc: m.epc, timer: null, ctx };
    state = "WAIT_PRESENCE";
    sendCommand({ action: "open", lights: "on" });
    armTimeout();
  } catch (e) {
    console.error("❌ Gagal memproses RFID:", e.message);
    reset();
  }
}

// ---------------------------------------------------------------------
// KELUAR: OBD-II (mesin menyala + menuju pintu)
// ---------------------------------------------------------------------
async function handleObd(m, ctx) {
  if (!m.engineOn || !m.movingToDoor) return;
  if (state !== "IDLE") return console.log("⏳ Gateway sibuk, OBD diabaikan");
  state = "VALIDATING";
  try {
    const v = byVin(m.vin);
    if (!v) {
      await logEvent(m.vin, "DENIED_EXIT", "vin-not-in-database", ctx);
      console.log("🚫 VIN tidak dikenal -> keluar ditolak");
      return reset();
    }
    if (!inside.has(v.epc)) {
      await logEvent(v.epc, "DENIED_EXIT", "not-inside-per-records", ctx);
      console.log("🚫 ID tidak cocok dengan kendaraan di dalam -> keluar ditolak");
      return reset();
    }
    if (!m.outsideClear) {
      await logEvent(v.epc, "DENIED_EXIT", "outside-not-clear", ctx);
      console.log("🚫 Area luar tidak aman -> keluar ditolak");
      return reset();
    }

    await logEvent(v.epc, "EXIT_APPROVED", v.plate, ctx);
    flow = { type: "exit", epc: v.epc, timer: null, ctx };
    state = "WAIT_PRESENCE";
    sendCommand({ action: "open", lights: "on" });
    armTimeout();
  } catch (e) {
    console.error("❌ Gagal memproses OBD:", e.message);
    reset();
  }
}

// Mobil sudah di dalam (masuk) / sudah di luar (keluar) -> tutup pintu
function handlePresence(m) {
  if (state !== "WAIT_PRESENCE" || !flow) return;
  const want = flow.type === "entry" ? "inside" : "outside";
  if (m.zone !== want) return;

  state = "WAIT_CLOSED";
  // Masuk: lampu tetap menyala. Keluar: lampu dimatikan.
  sendCommand({ action: "close", lights: flow.type === "entry" ? "on" : "off" });
  armTimeout();
}

// Pintu sudah tertutup -> catat ENTRY/EXIT (jumlah kendaraan berubah di kontrak)
async function handleActuator(m, ctx) {
  if (state !== "WAIT_CLOSED" || !flow) return;
  if (m.event !== "door-closed") return;

  const f = flow;
  clearTimeout(f.timer);
  state = "LOGGING";
  try {
    const detail = `door=closed;lights=${m.lights}`;
    if (f.type === "entry") {
      await logEvent(f.epc, "ENTRY", detail, ctx);
      inside.set(f.epc, Math.floor(Date.now() / 1000));
    } else {
      await logEvent(f.epc, "EXIT", detail, ctx);
      inside.delete(f.epc);
    }
    console.log(`✅ ${f.type === "entry" ? "Masuk" : "Keluar"} selesai. Di dalam sekarang: ${inside.size}`);
  } catch (e) {
    console.error("❌ Gagal mencatat ENTRY/EXIT:", e.message);
  } finally {
    reset();
  }
}

// ---------------------------------------------------------------------
async function main() {
  // Pulihkan "siapa di dalam" dari blockchain (gagal cepat bila chain belum siap)
  try {
    const { contract } = getGarageContract();
    inside = replayInside(await readAllRecords(contract));
    console.log(`⛓️  Terhubung ke kontrak ${contract.address}. Di dalam garasi: ${inside.size}`);
    console.log(`🚗 Kendaraan terdaftar: ${loadVehicles().map((v) => v.plate).join(", ")}`);
  } catch (e) {
    console.error("❌ Tidak bisa membaca blockchain:", e.message);
    console.error("   Pastikan: (1) npx hardhat node berjalan, (2) kontrak sudah di-deploy.");
    process.exit(1);
  }

  client = mqtt.connect(BROKER_URL, { connectTimeout: 10_000, reconnectPeriod: 2_000 });

  client.on("connect", () => {
    console.log("✅ Gateway connected to MQTT broker:", BROKER_URL);
    client.subscribe([T.rfid, T.obd, T.presence, T.actuator], { qos: 1 }, (err) => {
      if (err) console.error("❌ Subscribe error:", err.message);
      else console.log("👂 Gateway listening on:", `${BASE}/${DEVICE_ID}/{rfid,obd,presence,actuator}`);
    });
  });

  client.on("message", (topic, message) => {
    const raw = message.toString();
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return console.error("❌ Payload bukan JSON valid:", raw);
    }
    // SHA-256 dihitung dari teks pesan persis seperti diterima (sebelum diolah)
    const ctx = { raw, topic, hash: sha256Hex(raw) };
    if (topic === T.rfid) handleRfid(m, ctx);
    else if (topic === T.obd) handleObd(m, ctx);
    else if (topic === T.presence) handlePresence(m);
    else if (topic === T.actuator) handleActuator(m, ctx);
  });

  client.on("reconnect", () => console.log("🔄 Reconnecting to broker..."));
  client.on("error", (err) => console.error("❌ MQTT error:", err.message));
  client.on("close", () => console.log("🔌 Connection closed"));
}

main();