const fs = require("fs");
const path = require("path");

// Urutan HARUS sama dengan enum EventType di GarageLog.sol
const EVENT = [
  "ENTRY_APPROVED",
  "ENTRY",
  "EXIT_APPROVED",
  "EXIT",
  "DENIED_UNREGISTERED",
  "DENIED_FULL",
  "DENIED_EXIT",
  "ERROR",
];

// "Database internal": pasangan EPC <-> kendaraan (config/vehicles.json)
function loadVehicles() {
  const p = path.join(__dirname, "..", "config", "vehicles.json");
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

// Baca semua record dari blockchain
async function readAllRecords(contract) {
  const count = (await contract.getCount()).toNumber();
  const records = [];
  for (let i = 0; i < count; i++) {
    const [epc, type, detail, ts, vehicleCount, dataHash] = await contract.getRecord(i);
    records.push({
      index: i,
      epc,
      eventType: EVENT[type],
      detail,
      timestamp: ts.toNumber(),
      vehicleCount: vehicleCount.toNumber(),
      dataHash,
    });
  }
  return records;
}

// Siapa yang sedang di dalam garasi? Putar ulang ENTRY/EXIT.
// Hasil: Map(epc -> timestamp masuk)
function replayInside(records) {
  const inside = new Map();
  for (const r of records) {
    if (r.eventType === "ENTRY") inside.set(r.epc, r.timestamp);
    if (r.eventType === "EXIT") inside.delete(r.epc);
  }
  return inside;
}

module.exports = { EVENT, loadVehicles, readAllRecords, replayInside };
