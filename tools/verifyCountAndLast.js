const { getEnergyContract } = require("../src/contractClient");

async function main() {
  const { contract, provider } = getEnergyContract();

  const net = await provider.getNetwork();
  console.log("🌐 chainId:", net.chainId);
  console.log("✅ Contract:", contract.address);

  const code = await provider.getCode(contract.address);
  console.log("📦 Code length:", code.length);

  const block = await provider.getBlockNumber();
  console.log("🧱 Block:", block);

  const countBN = await contract.getCount();
  const count = countBN.toNumber();
  console.log("📊 getCount():", count);

  if (count === 0) {
    console.log("ℹ️ No records yet.");
    return;
  }

  const last = count - 1;
  const rec = await contract.getRecord(last);

  console.log(`📦 getRecord(${last}):`, [
    rec[0],                 // deviceId
    rec[1],                 // dataHash
    rec[2].toString(),      // timestamp as string
  ]);
}

main().catch((e) => {
  console.error("❌ Error:", e.message || e);
  process.exit(1);
});