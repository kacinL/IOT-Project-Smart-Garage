const fs = require("fs");
const path = require("path");

// Penyimpanan off-chain untuk pesan MQTT asli. Blockchain hanya menyimpan hash-nya;
// teks pesan disimpan di sini, per nomor record. Format: satu JSON per baris.
const DIR = path.join(__dirname, "..", "data");
const FILE = path.join(DIR, "messages.jsonl");

function saveMessage({ index, topic, raw }) {
  fs.mkdirSync(DIR, { recursive: true });
  const line = JSON.stringify({ index, topic, raw, savedAt: new Date().toISOString() });
  fs.appendFileSync(FILE, line + "\n");
}

// Hasil: Map(index -> { index, topic, raw, savedAt })
function loadMessages() {
  const map = new Map();
  if (!fs.existsSync(FILE)) return map;
  for (const line of fs.readFileSync(FILE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      map.set(m.index, m);
    } catch {
      // baris rusak dilewati; record terkait akan tampil NO_DATA
    }
  }
  return map;
}

module.exports = { FILE, saveMessage, loadMessages };
