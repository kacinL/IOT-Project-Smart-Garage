const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers"); // ethers v5

// Mnemonic bawaan Hardhat (PUBLIK, hanya untuk blockchain lokal!)
const DEFAULT_HARDHAT_MNEMONIC =
  "test test test test test test test test test test test junk";

function loadContractInfo() {
  const infoPath = path.join(__dirname, "..", "config", "contractInfo.json");
  return JSON.parse(fs.readFileSync(infoPath, "utf8"));
}

function loadAbi(abiJsonPath) {
  const p = path.join(__dirname, "..", abiJsonPath);
  if (!fs.existsSync(p)) {
    throw new Error(`ABI tidak ditemukan: ${abiJsonPath}. Jalankan: npx hardhat compile`);
  }
  return JSON.parse(fs.readFileSync(p, "utf8")).abi;
}

let cached = null;

// Dibuat sekali lalu dipakai ulang (provider + wallet + kontrak)
function getGarageContract() {
  if (cached) return cached;

  const { address, abiPath, networkUrl } = loadContractInfo();
  if (!ethers.utils.isAddress(address)) {
    throw new Error(
      "Alamat kontrak belum diisi di config/contractInfo.json. Jalankan: npx hardhat run scripts/deploy.js --network localhost"
    );
  }
  const abi = loadAbi(abiPath);

  const provider = new ethers.providers.JsonRpcProvider(networkUrl);
  const wallet = ethers.Wallet.fromMnemonic(DEFAULT_HARDHAT_MNEMONIC).connect(provider);
  const contract = new ethers.Contract(address, abi, wallet);

  cached = { contract, provider, wallet };
  return cached;
}

module.exports = { getGarageContract };
