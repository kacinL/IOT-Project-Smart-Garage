const crypto = require("crypto");

// SHA-256 dari sebuah string. Hasil berbentuk "0x" + 64 karakter hex,
// sehingga langsung cocok dengan tipe bytes32 di smart contract.
function sha256Hex(text) {
  return "0x" + crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

module.exports = { sha256Hex };
