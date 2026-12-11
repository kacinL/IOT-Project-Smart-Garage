// Uji integritas data (Stage 6): validasi hash, simulasi modifikasi data, dan akses non-owner.
//
//   node tools/tamperTest.js                 jalankan semua uji otomatis
//   node tools/tamperTest.js --corrupt 3     ubah pesan tersimpan record #3 (dashboard jadi DIUBAH)
//   node tools/tamperTest.js --restore       kembalikan data/messages.jsonl dari cadangan
const fs = require("fs");
const { ethers } = require("ethers");
const { getGarageContract } = require("../src/contractClient");
const { readAllRecords } = require("../src/garageState");
const { verifyRecords } = require("../src/verify");
const { sha256Hex } = require("../src/hash");
const { FILE, loadMessages } = require("../src/messageStore");

const BACKUP = FILE + ".bak";

function corrupt(index) {
  const lines = fs.readFileSync(FILE, "utf8").split("\n").filter(Boolean);
  let found = false;
  const out = lines.map((l) => {
    const m = JSON.parse(l);
    if (m.index !== index) return l;
    found = true;
    m.raw = m.raw.replace(/"(\w+)":/, '"$1_x":') + " "; // ubah isi pesan
    return JSON.stringify(m);
  });
  if (!found) throw new Error(`Record #${index} tidak ada di ${FILE}`);
  if (!fs.existsSync(BACKUP)) fs.copyFileSync(FILE, BACKUP);
  fs.writeFileSync(FILE, out.join("\n") + "\n");
  console.log(`✏️  Pesan record #${index} diubah. Buka dashboard: harus tampil DIUBAH.`);
  console.log("   Kembalikan dengan: node tools/tamperTest.js --restore");
}

function restore() {
  if (!fs.existsSync(BACKUP)) return console.log("ℹ️ Tidak ada cadangan.");
  fs.copyFileSync(BACKUP, FILE);
  fs.unlinkSync(BACKUP);
  console.log("♻️  data/messages.jsonl dikembalikan.");
}

async function runAll() {
  const { contract, provider } = getGarageContract();
  const records = await readAllRecords(contract);
  if (records.length === 0) throw new Error("Belum ada record. Jalankan sensor.js + processor.js dulu.");
  let fail = 0;
  const check = (name, ok, info = "") => {
    console.log(`${ok ? "✅" : "❌"} ${name}${info ? " | " + info : ""}`);
    if (!ok) fail++;
  };

  // 1. Validasi hash: semua record yang punya data harus VALID
  const { summary } = verifyRecords(records);
  check("Hash semua record cocok", summary.TAMPERED === 0, JSON.stringify(summary));

  // 2. Simulasi modifikasi di memori: ubah satu field pesan, hash harus berbeda
  const msgs = loadMessages();
  const target = records.find((r) => msgs.has(r.index));
  if (!target) throw new Error("Tidak ada pesan tersimpan untuk diuji.");
  const original = msgs.get(target.index).raw;
  const modified = JSON.stringify({ ...JSON.parse(original), ts: 1 });
  check("Hash asli == hash on-chain", sha256Hex(original) === target.dataHash, `record #${target.index}`);
  check("Data dimodifikasi -> hash berbeda (terdeteksi)", sha256Hex(modified) !== target.dataHash);

  // 3. Non-owner tidak boleh menulis ke kontrak
  const attacker = ethers.Wallet.fromMnemonic(
    "test test test test test test test test test test test junk",
    "m/44'/60'/0'/0/1"
  ).connect(provider);
  try {
    await contract.connect(attacker).callStatic.logEvent("EVIL", 0, "hack", sha256Hex("x"));
    check("Non-owner ditolak", false, "tidak revert");
  } catch (e) {
    check("Non-owner ditolak", /Not owner/.test(e.message), "revert: Not owner");
  }

  console.log(fail === 0 ? "\n🎉 Semua uji lulus" : `\n⚠️  ${fail} uji gagal`);
  process.exit(fail === 0 ? 0 : 1);
}

const args = process.argv.slice(2);
(async () => {
  if (args[0] === "--corrupt") return corrupt(Number(args[1]));
  if (args[0] === "--restore") return restore();
  await runAll();
})().catch((e) => {
  console.error("❌ Error:", e.message || e);
  process.exit(1);
});
