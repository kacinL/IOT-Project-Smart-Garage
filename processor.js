const mqtt = require("mqtt");
const crypto = require("crypto");
const { getEnergyContract } = require("./src/contractClient");

// MQTT config
const BROKER_URL = "mqtt://broker.hivemq.com";
const TOPIC = "jaliko/smart-energy/energy/data";

const client = mqtt.connect(BROKER_URL, {
  connectTimeout: 10_000,
  reconnectPeriod: 2_000,
});

// ---- TX queue to avoid nonce issues ----
let txQueue = Promise.resolve();
function enqueueTx(fn) {
  txQueue = txQueue.then(fn).catch((err) => {
    console.error("❌ storeData tx failed:", err.message || err);
  });
  return txQueue;
}

async function storeOnChain(payload) {
  const { contract } = getEnergyContract();

  console.log("📌 Using contract:", contract.address);
  console.log("🚀 Sending to blockchain:", payload);

  // ✅ storeData(string,string) ONLY (no trailing comma!)
  const tx = await contract.storeData(payload.deviceId, payload.dataHash);
  console.log("✅ TX sent:", tx.hash);

  const receipt = await tx.wait(1);
  console.log("⛏️ TX mined block:", receipt.blockNumber, "status:", receipt.status);
}

client.on("connect", () => {
  console.log("✅ Backend connected to MQTT broker:", BROKER_URL);

  client.subscribe(TOPIC, (err) => {
    if (err) console.error("❌ Subscribe error:", err.message);
    else console.log("👂 Backend listening on topic:", TOPIC);
  });
});

client.on("message", (topic, message) => {
  try {
    const raw = message.toString();
    const data = JSON.parse(raw);

    const hash = crypto
      .createHash("sha256")
      .update(JSON.stringify(data))
      .digest("hex");

    const blockchainReadyPayload = {
      deviceId: data.deviceId,
      dataHash: hash,
      receivedAt: new Date().toISOString(), // optional off-chain metadata
    };

    console.log("\n📥 Data received:");
    console.log(data);
    console.log("🔐 SHA256 hash:", hash);
    console.log("📦 Payload:", blockchainReadyPayload);

    // ✅ auto-store (no manual script)
    enqueueTx(() => storeOnChain(blockchainReadyPayload));
  } catch (err) {
    console.error("❌ Error processing message:", err.message);
    console.error("Raw message:", message.toString());
  }
});

client.on("reconnect", () => console.log("🔄 Reconnecting to broker..."));
client.on("error", (err) => console.error("❌ MQTT error:", err.message));
client.on("close", () => console.log("🔌 Connection closed"));
