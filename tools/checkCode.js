const { getGarageContract } = require("../src/contractClient");

async function main() {
  const { provider, contract } = getGarageContract();
  const code = await provider.getCode(contract.address);
  console.log("Contract:", contract.address);
  console.log("Code length:", code.length);
  console.log(code === "0x" ? "❌ No contract at this address" : "✅ Contract bytecode exists");
}

main().catch((e) => console.error("❌", e.message || e));
