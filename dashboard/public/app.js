// =====================================================================
// dashboard/public/app.js -> APPLICATION LAYER (browser)
// - Membaca smart contract GarageLog langsung dari blockchain (ethers v5,
//   lewat proxy /rpc di dashboard/server.js)
// - Mencocokkan EPC/VIN dengan database internal (config/vehicles.json)
// - Menampilkan: status Kosong/Tersedia/Penuh, kendaraan di dalam, riwayat keluar-masuk,
//   dan data sensor ESP32 terbaru (MQTT, di-cache oleh server)
// =====================================================================
let provider;
let contract;
let vehicles = [];

const MAX_ROWS = 10;

// Urutan HARUS sama dengan enum EventType di contracts/GarageLog.sol
// (dan EVENT di src/garageState.js)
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

const EVENT_LABEL = {
  ENTRY_APPROVED: "Izin masuk, pintu dibuka",
  ENTRY: "Mobil masuk, pintu ditutup",
  EXIT_APPROVED: "Izin keluar, pintu dibuka",
  EXIT: "Mobil keluar, pintu ditutup",
  DENIED_UNREGISTERED: "Ditolak: tag tidak terdaftar",
  DENIED_FULL: "Ditolak: garasi penuh",
  DENIED_EXIT: "Ditolak: permintaan keluar",
  ERROR: "Error / anomali (lihat detail)",
};
const BAD_EVENTS = new Set(["DENIED_UNREGISTERED", "DENIED_FULL", "DENIED_EXIT", "ERROR"]);

// Record di kontrak bersifat append-only, jadi cukup ambil yang baru setiap refresh.
let records = [];      // records[index] = { epc, event, detail, ts, vehicleCount, txHash }
let scannedBlock = -1; // blok terakhir yang sudah dipindai event GarageEvent-nya
let insideNow = new Map(); // epc -> timestamp masuk (hasil replay ENTRY/EXIT)

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

function shortHash(h) {
  if (!h || typeof h !== "string") return "-";
  return h.slice(0, 10) + "..." + h.slice(-8);
}

function fmtTime(d) {
  return d ? new Date(d).toLocaleString("id-ID") : "-";
}

// Cari kendaraan di database internal berdasarkan EPC (masuk) atau VIN (keluar)
function vehicleOf(id) {
  return vehicles.find((v) => v.epc === id || v.vin === id) || null;
}

function vehicleText(id) {
  const v = vehicleOf(id);
  return v ? `${v.plate} (${v.owner})` : "tidak terdaftar";
}

// Status integritas dari server (/verify): VALID | TAMPERED | NO_DATA
const INTEGRITY = {
  VALID: ["✔ VALID", "ok"],
  TAMPERED: ["✖ DIUBAH", "err"],
  NO_DATA: ["? tidak ada data", "muted"],
};
function integrityCell(status) {
  const [label, cls] = INTEGRITY[status] || ["-", "muted"];
  return `<span class="${cls}">${label}</span>`;
}

function showError(msg) {
  const el = document.getElementById("chainError");
  el.style.display = "block";
  el.textContent = msg;
}

function clearError() {
  const el = document.getElementById("chainError");
  el.style.display = "none";
  el.textContent = "";
}

async function init() {
  let info;
  try {
    info = await fetch("/contract-ui.json", { cache: "no-store" }).then((r) => r.json());
  } catch (e) {
    showError("Gagal memuat info kontrak: " + e.message);
    return;
  }
  if (info.error) {
    showError("Gagal memuat info kontrak: " + info.error);
    return;
  }

  vehicles = info.vehicles || [];
  document.getElementById("contractAddr").textContent = info.address;

  provider = new ethers.providers.StaticJsonRpcProvider("/rpc");
  contract = new ethers.Contract(info.address, info.abi, provider);

  document.getElementById("shownN").textContent = String(MAX_ROWS);

  await refresh();
  setInterval(refresh, 3000);
}

async function refresh() {
  await refreshChain();  // dulu: kartu sensor butuh daftar mobil di dalam
  await refreshSensor();
}

// ---------------------------------------------------------------------
// Blockchain (GarageLog)
// ---------------------------------------------------------------------
async function refreshChain() {
  try {
    const [block, countBN, vcBN, capBN] = await Promise.all([
      provider.getBlockNumber(),
      contract.getCount(),
      contract.vehicleCount(),
      contract.capacity(),
    ]);
    const count = countBN.toNumber();
    const vehicleCount = vcBN.toNumber();
    const capacity = capBN.toNumber();

    // Hardhat node di-restart / kontrak di-deploy ulang -> mulai dari awal
    if (count < records.length || block < scannedBlock) {
      records = [];
      scannedBlock = -1;
    }

    // Ambil record baru dari event GarageEvent (sekaligus dapat tx hash-nya)
    if (count > records.length && block > scannedBlock) {
      const logs = await contract.queryFilter(contract.filters.GarageEvent(), scannedBlock + 1, block);
      for (const ev of logs) {
        const a = ev.args; // (index, epc, eventType, detail, timestamp, vehicleCount)
        records[a[0].toNumber()] = {
          epc: a[1],
          event: EVENT[a[2]] ?? `UNKNOWN(${a[2]})`,
          detail: a[3],
          ts: a[4].toNumber(),
          vehicleCount: a[5].toNumber(),
          dataHash: a[6],
          txHash: ev.transactionHash,
        };
      }
      scannedBlock = block;
    }

    clearError();

    document.getElementById("block").innerText = block;
    document.getElementById("count").innerText = count;
    document.getElementById("vehicleCount").innerText = `${vehicleCount} / ${capacity}`;
    document.getElementById("garageStatus").innerText =
      vehicleCount === 0 ? "🟢 Kosong"
      : vehicleCount >= capacity ? "🔴 Penuh"
      : `🟡 Sisa ${capacity - vehicleCount} slot`;

    // Siapa yang sedang di dalam? Putar ulang ENTRY/EXIT (sama seperti replayInside)
    const inside = new Map();
    for (const r of records) {
      if (!r) continue;
      if (r.event === "ENTRY") inside.set(r.epc, r.ts);
      if (r.event === "EXIT") inside.delete(r.epc);
    }
    insideNow = inside;
    const insideEl = document.getElementById("insideList");
    insideEl.innerHTML = inside.size
      ? [...inside.entries()]
          .map(([epc, ts]) => `<span class="pill">${esc(epc)}</span> ${esc(vehicleText(epc))}, sejak ${esc(fmtTime(ts * 1000))}`)
          .join("<br/>")
      : "<i>tidak ada kendaraan</i>";

    // Tabel riwayat
    const tbody = document.getElementById("records");
    tbody.innerHTML = "";

    if (count === 0) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td colspan="7" class="muted">Belum ada record di blockchain.</td>`;
      tbody.appendChild(tr);
      return;
    }

    const start = Math.max(0, count - MAX_ROWS);

    // Verifikasi hash: server menghitung ulang SHA-256 pesan asli dan membandingkan dengan hash on-chain
    let verify = {};
    try {
      const r = await fetch("/verify", { cache: "no-store" });
      if (r.ok) verify = (await r.json()).status || {};
    } catch {}

    for (let i = count - 1; i >= start; i--) {
      let rec = records[i];
      if (!rec) {
        // Belum terpindai lewat event (mis. baru saja ditambang): baca langsung
        const [epc, type, detail, ts, vc, dh] = await contract.getRecord(i);
        rec = { epc, event: EVENT[type], detail, ts: ts.toNumber(), vehicleCount: vc.toNumber(), dataHash: dh, txHash: null };
      }

      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${i}</td>
        <td><span class="pill">${esc(rec.epc)}</span><br/><span class="muted">${esc(vehicleText(rec.epc))}</span></td>
        <td>
          <span class="pill">${esc(rec.event)}</span><br/>
          <span class="${BAD_EVENTS.has(rec.event) ? "err" : "muted"}">${esc(EVENT_LABEL[rec.event] || "-")}</span><br/>
          <span class="muted">${esc(rec.detail || "-")} · jumlah: ${rec.vehicleCount}</span>
        </td>
        <td class="hash" title="${esc(rec.txHash || "")}">${shortHash(rec.txHash)}</td>
        <td class="hash" title="${esc(rec.dataHash || "")}">${shortHash(rec.dataHash)}</td>
        <td>${integrityCell(verify[i])}</td>
        <td>${esc(fmtTime(rec.ts * 1000))}</td>
      `;
      tbody.appendChild(tr);
    }
  } catch (err) {
    console.error("Refresh error:", err);
    showError(
      "Gagal membaca blockchain lokal. Pastikan `npx hardhat node` berjalan, kontrak sudah di-deploy " +
        "(scripts/deploy.js), lalu restart dashboard/server.js agar memakai alamat di config/contractInfo.json."
    );
  }
}

// ---------------------------------------------------------------------
// Sensor ESP32 terbaru (MQTT, di-cache oleh dashboard/server.js)
// ---------------------------------------------------------------------
async function refreshSensor() {
  const latestEl = document.getElementById("latestSensor");
  const updEl = document.getElementById("latestUpdatedAt");

  try {
    const s = await fetch("/latest-sensor", { cache: "no-store" }).then((r) => r.json());
    const mqttState = s.connected ? "terhubung" : "terputus";

    if (!s.latest) {
      latestEl.innerHTML = `<i>Belum ada pesan dari ESP32...</i><br/><b>MQTT:</b> ${mqttState} (${esc(s.broker)})`;
      updEl.textContent = "-";
      return;
    }

    const { deviceId, actuator, rfid, presence, command } = s.latest;
    const lines = [
      `<b>Device:</b> <span class="pill">${esc(deviceId)}</span> · MQTT ${mqttState}`,
    ];

    if (actuator) {
      lines.push(
        `<b>Pintu:</b> ${actuator.doorState === "open" ? "Terbuka" : "Tertutup"} · ` +
          `<b>Lampu:</b> ${actuator.lights === "on" ? "Nyala" : "Mati"} · ` +
          `<b>Alarm:</b> ${actuator.alarm ? '<span class="err">🚨 AKTIF</span>' : "Mati"}`
      );
    }
    if (rfid) {
      lines.push(
        `<b>RFID terakhir:</b> <span class="pill">${esc(rfid.epc)}</span> ${esc(vehicleText(rfid.epc))}, ` +
          `RSSI ${esc(rfid.rssi)} dBm (${esc(fmtTime(rfid.timestamp))})`
      );
    }
    // Status mesin (OBD-II) untuk SETIAP mobil yang sedang di dalam garasi
    const obdByVin = s.latest.obdByVin || {};
    if (insideNow.size === 0) {
      lines.push("<b>Mesin (OBD-II):</b> tidak ada kendaraan di dalam");
    } else {
      const rows = [...insideNow.keys()].map((epc) => {
        const v = vehicleOf(epc);
        const o = v ? obdByVin[v.vin] : null;
        let st;
        if (!o) st = "belum ada data OBD";
        else if (!o.engineOn) st = "mesin OFF (parkir)";
        else
          st =
            `mesin ON, ${esc(o.speedKmh)} km/jam, ${esc(o.rpm)} rpm` +
            (o.movingToDoor
              ? `, menuju pintu, area luar ${o.outsideClear ? "aman" : '<span class="err">tidak aman</span>'}`
              : "");
        return `<span class="pill">${esc(v ? v.plate : epc)}</span> ${st}`;
      });
      lines.push("<b>Mesin (OBD-II):</b><br/>" + rows.join("<br/>"));
    }
    if (presence) {
      lines.push(
        `<b>Posisi mobil:</b> ${presence.zone === "inside" ? "di dalam garasi" : "di luar garasi"} ` +
          `(${esc(fmtTime(presence.timestamp))})`
      );
    }
    if (command) {
      lines.push(
        `<b>Perintah gateway:</b> ${esc(command.action)}` +
          (command.lights ? `, lampu ${esc(command.lights)}` : "")
      );
    }

    latestEl.innerHTML = lines.join("<br/>");
    updEl.textContent = fmtTime(s.updatedAt);
  } catch (err) {
    console.error("Sensor refresh error:", err);
    latestEl.innerHTML = '<span class="err">Gagal membaca data sensor dari server.</span>';
    updEl.textContent = "-";
  }
}

init();