const { getGarageContract } = require("../src/contractClient");
const { EVENT } = require("../src/garageState");

async function main() {
  const { contract, provider } = getGarageContract();

  const net = await provider.getNetwork();
  console.log("🌐 chainId:", net.chainId);
  console.log("✅ Contract:", contract.address);
  console.log("🧱 Block:", await provider.getBlockNumber());

  const count = (await contract.getCount()).toNumber();
  const vehicles = (await contract.vehicleCount()).toNumber();
  const capacity = (await contract.capacity()).toNumber();
  console.log("📊 getCount() (jumlah record):", count);
  console.log(`🚗 vehicleCount: ${vehicles}/${capacity}`);

  if (count === 0) return console.log("ℹ️ No records yet.");

  const last = count - 1;
  const [epc, type, detail, ts, vc, dataHash] = await contract.getRecord(last);
  console.log(`📦 getRecord(${last}):`, {
    epc,
    event: EVENT[type],
    detail,
    timestamp: new Date(ts.toNumber() * 1000).toISOString(),
    vehicleCountAfter: vc.toNumber(),
    dataHash,
  });
}

main().catch((e) => {
  console.error("❌ Error:", e.message || e);
  process.exit(1);
});
