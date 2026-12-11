// =====================================================================
// dashboard/server.js -> APPLICATION LAYER
// Membaca blockchain, mencocokkan EPC dengan database internal
// (config/vehicles.json), lalu menyajikannya ke web: kendaraan di dalam,
// riwayat keluar-masuk, dan status garasi (Kosong/Tersedia/Penuh).
// Endpoint untuk dashboard (public/index.html + public/app.js):
//   /contract-ui.json  alamat + ABI GarageLog + database kendaraan
//   /rpc               proxy JSON-RPC (HANYA baca) ke node Hardhat
//   /ethers.js         ethers v5 untuk browser
//   /latest-sensor     pesan ESP32 terbaru dari MQTT (cache di server)
//   /api/state         ringkasan JSON (versi lama, tetap tersedia)
// Buka: http://localhost:3000
// =====================================================================
const http = require("http");
const fs = require("fs");
const path = require("path");
const mqtt = require("mqtt");
const { getGarageContract } = require("./src/contractClient");
const { loadVehicles, readAllRecords, replayInside } = require("./src/garageState");
const { verifyRecords } = require("./src/verify");

const PORT = Number(process.env.PORT || 3000);
const INDEX = path.join(__dirname, "dashboard", "public", "index.html");
const APP_JS = path.join(__dirname, "dashboard", "public", "app.js");
const ETHERS_JS = path.join(__dirname, "node_modules", "ethers", "dist", "ethers.umd.min.js");
const CONTRACT_INFO = path.join(__dirname, "config", "contractInfo.json");

const BROKER_URL = process.env.BROKER_URL || "mqtt://broker.hivemq.com";
const BASE = "korompis/smart-garage"; // sama di sensor.js dan processor.js
const DEVICE_ID = "esp32-001";

// ---------------------------------------------------------------------
// Cache data sensor terbaru dari MQTT (per topik ESP32)
// ---------------------------------------------------------------------
const SENSOR_TOPICS = ["rfid", "obd", "presence", "actuator", "command"];
const sensor = { connected: false, broker: BROKER_URL, updatedAt: null, latest: null };

const mq = mqtt.connect(BROKER_URL, { connectTimeout: 10_000, reconnectPeriod: 2_000 });
mq.on("connect", () => {
  sensor.connected = true;
  mq.subscribe(`${BASE}/${DEVICE_ID}/+`, { qos: 1 }, (err) => {
    if (err) console.error("❌ Dashboard subscribe error:", err.message);
    else console.log("👂 Dashboard listening on:", `${BASE}/${DEVICE_ID}/+`);
  });
});
mq.on("close", () => (sensor.connected = false));
mq.on("error", (err) => console.error("❌ Dashboard MQTT error:", err.message));
mq.on("message", (topic, message) => {
  const kind = topic.split("/").pop();
  if (!SENSOR_TOPICS.includes(kind)) return;
  let m;
  try {
    m = JSON.parse(message.toString());
  } catch {
    return;
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) return;

  if (!sensor.latest) sensor.latest = { deviceId: DEVICE_ID };
  sensor.latest[kind] = { ...m, receivedAt: new Date().toISOString() };
  // Garasi bisa berisi >1 mobil: simpan status OBD-II per kendaraan (VIN)
  if (kind === "obd" && typeof m.vin === "string") {
    sensor.latest.obdByVin = sensor.latest.obdByVin || {};
    sensor.latest.obdByVin[m.vin] = sensor.latest.obd;
  }
  sensor.latest.lastTopic = kind;
  if (typeof m.deviceId === "string") sensor.latest.deviceId = m.deviceId;
  sensor.updatedAt = new Date().toISOString();
});

// ---------------------------------------------------------------------
// Proxy JSON-RPC: hanya method BACA. Node Hardhat punya akun yang
// ter-unlock, jadi eth_sendTransaction dkk. tidak boleh lewat dashboard.
// ---------------------------------------------------------------------
const RPC_READ_ONLY = new Set([
  "eth_chainId", "net_version", "eth_blockNumber", "eth_call", "eth_getLogs", "eth_getCode",
  "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getTransactionByHash", "eth_getTransactionReceipt",
]);

function readBody(req, limit = 100_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Body terlalu besar"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function proxyRpc(req, res) {
  let rpc;
  try {
    rpc = JSON.parse(await readBody(req));
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "JSON-RPC tidak valid" }));
  }
  const calls = Array.isArray(rpc) ? rpc : [rpc];
  const blocked = calls.find((c) => !c || !RPC_READ_ONLY.has(c.method));
  if (blocked) {
    res.writeHead(403, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      jsonrpc: "2.0", id: blocked?.id ?? null,
      error: { code: -32601, message: `Method tidak diizinkan lewat dashboard: ${blocked?.method}` },
    }));
  }

  const { networkUrl } = JSON.parse(fs.readFileSync(CONTRACT_INFO, "utf8"));
  try {
    const r = await fetch(networkUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(rpc),
    });
    res.writeHead(r.status, { "Content-Type": "application/json" });
    res.end(await r.text());
  } catch (e) {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `Node Hardhat tidak bisa dihubungi (${networkUrl}): ${e.message}` }));
  }
}

// Alamat + ABI kontrak + database kendaraan untuk app.js
function contractUi() {
  const { contract } = getGarageContract();
  return {
    address: contract.address,
    abi: JSON.parse(contract.interface.format("json")),
    deviceId: DEVICE_ID,
    vehicles: loadVehicles(),
  };
}

async function buildState() {
  const { contract } = getGarageContract();
  const [records, capacity, count] = await Promise.all([
    readAllRecords(contract),
    contract.capacity(),
    contract.vehicleCount(),
  ]);

  const vehicles = loadVehicles();
  const info = (epc) => vehicles.find((v) => v.epc === epc || v.vin === epc) || null;
  const iso = (ts) => new Date(ts * 1000).toISOString();

  const inside = [...replayInside(records).entries()].map(([epc, ts]) => ({
    epc,
    plate: info(epc)?.plate ?? "(tidak ada di database)",
    owner: info(epc)?.owner ?? "-",
    since: iso(ts),
  }));

  const history = records
    .slice(-50)
    .reverse()
    .map((r) => ({
      index: r.index,
      time: iso(r.timestamp),
      epc: r.epc,
      plate: info(r.epc)?.plate ?? "-",
      event: r.eventType,
      detail: r.detail,
      vehicleCount: r.vehicleCount,
    }));

  return {
    contract: contract.address,
    capacity: capacity.toNumber(),
    vehicleCount: count.toNumber(),
    status: count.isZero() ? "Kosong" : count.gte(capacity) ? "Penuh" : "Tersedia",
    freeSlots: capacity.sub(count).toNumber(),
    inside,
    history,
    totalRecords: records.length,
  };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === "/api/state") {
      const body = JSON.stringify(await buildState());
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(body);
    }
    if (req.url === "/verify") {
      const { contract } = getGarageContract();
      const result = verifyRecords(await readAllRecords(contract));
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify(result));
    }
    if (req.url === "/contract-ui.json") {
      let body;
      try {
        body = contractUi();
      } catch (e) {
        res.writeHead(500, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: e.message }));
      }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify(body));
    }
    if (req.url === "/rpc" && req.method === "POST") {
      return await proxyRpc(req, res);
    }
    if (req.url === "/latest-sensor") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify(sensor));
    }
    if (req.url === "/app.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(fs.readFileSync(APP_JS));
    }
    if (req.url === "/ethers.js") {
      if (!fs.existsSync(ETHERS_JS)) throw new Error("ethers.umd.min.js tidak ditemukan. Jalankan: npm install");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      return res.end(fs.readFileSync(ETHERS_JS));
    }
    if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(fs.readFileSync(INDEX));
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    res.end("Not found");
  } catch (e) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: e.message }));
  }
});

server.listen(PORT, () => console.log(`🖥️  Dashboard: http://localhost:${PORT}`));