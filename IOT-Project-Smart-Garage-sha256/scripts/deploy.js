const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");

const CAPACITY = 1; // garasi muat 1 mobil ("Kosong/Penuh" di PPT)

async function main() {
  const GarageLog = await ethers.getContractFactory("GarageLog");
  const contract = await GarageLog.deploy(CAPACITY);
  await contract.deployed();

  console.log("✅ GarageLog deployed to:", contract.address);

  // Tulis alamat baru otomatis ke config/contractInfo.json
  const cfgPath = path.join(__dirname, "..", "config", "contractInfo.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.address = contract.address;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  console.log("📝 Updated config/contractInfo.json");
}

main().catch((error) => {
  console.error("❌ Deploy failed:", error);
  process.exitCode = 1;
});
