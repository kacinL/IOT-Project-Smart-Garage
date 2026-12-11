const { sha256Hex } = require("./hash");
const { loadMessages } = require("./messageStore");

// Bandingkan hash on-chain dengan SHA-256 yang dihitung ulang dari pesan tersimpan.
//   VALID    : hash sama
//   TAMPERED : hash berbeda (pesan tersimpan diubah, atau tidak cocok dengan blockchain)
//   NO_DATA  : pesan asli untuk record ini tidak ditemukan
function verifyRecords(records) {
  const messages = loadMessages();
  const status = {};
  const summary = { VALID: 0, TAMPERED: 0, NO_DATA: 0 };
  for (const r of records) {
    const m = messages.get(r.index);
    const s = !m ? "NO_DATA" : sha256Hex(m.raw) === r.dataHash ? "VALID" : "TAMPERED";
    status[r.index] = s;
    summary[s]++;
  }
  return { status, summary };
}

module.exports = { verifyRecords };
