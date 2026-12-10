const { getGarageContract } = require("../src/contractClient");

const { contract } = getGarageContract();
const sigs = contract.interface.fragments
  .filter((f) => f.type === "function" && f.name === "logEvent")
  .map((f) => f.format());

console.log("logEvent signatures:");
console.log(sigs.join("\n"));
