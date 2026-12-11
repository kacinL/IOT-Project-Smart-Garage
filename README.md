# Smart Garage (IoT + Blockchain, simulasi software)

Mobil pemilik terdeteksi → pintu garasi terbuka dan lampu menyala → mobil masuk →
pintu tertutup. Setiap kejadian penting dicatat di smart contract (blockchain lokal Hardhat).

## Arsitektur (sesuai PPT)

| Layer | File | Peran |
|---|---|---|
| Perception | `sensor.js` | Simulasi ESP32: UHF RFID (mobil masuk), OBD-II/BLE (mobil keluar), motor stepper + relay (pintu, lampu), alarm |
| Network | MQTT (`BROKER_URL`) | Pesan ESP32 ⇄ gateway. mDNS tidak disimulasikan |
| Processing | `processor.js`, `contracts/GarageLog.sol` | Gateway: validasi, perintah aktuator, catat ke blockchain (EPC, timestamp, jumlah kendaraan) |
| Application | `dashboard/` | Web: kendaraan di dalam, riwayat keluar-masuk, status Kosong/Penuh |

Database internal kendaraan: `config/vehicles.json` (EPC ⇄ VIN ⇄ plat).

## Menjalankan (5 terminal, dari root project)

```
npm install
npx hardhat compile
```

1. `npx hardhat node` (biarkan terbuka)
2. `npx hardhat run scripts/deploy.js --network localhost` (alamat otomatis masuk `config/contractInfo.json`)
3. `node processor.js`
4. `node sensor.js`
5. `node server.js` lalu buka http://localhost:3000

Cek cepat: `node tools/verifyCountAndLast.js`

## Integritas data (SHA-256)

- `processor.js` menghitung SHA-256 dari teks pesan MQTT yang diterima, lalu menyimpannya di blockchain sebagai `dataHash` (argumen ke-4 `logEvent`).
- Pesan asli disimpan di `data/messages.jsonl` (off-chain, per nomor record). File ini dibuat otomatis dan tidak ikut git.
- `GET /verify` pada server dashboard menghitung ulang hash dan membandingkannya dengan hash di blockchain. Hasil: VALID, TAMPERED, atau NO_DATA. Dashboard menampilkannya di kolom Integritas.
- Uji otomatis: `node tools/tamperTest.js`
- Simulasi data dimodifikasi: `node tools/tamperTest.js --corrupt 3`, lihat dashboard, lalu `node tools/tamperTest.js --restore`.
- Kontrak berubah (ada parameter `dataHash`), jadi deploy ulang: `npx hardhat run scripts/deploy.js --network localhost`.

Restart `npx hardhat node` mengosongkan chain: deploy ulang, lalu jalankan ulang `processor.js`.

## Event di blockchain

`ENTRY_APPROVED`, `ENTRY` (+1), `EXIT_APPROVED`, `EXIT` (-1), `DENIED_UNREGISTERED`,
`DENIED_FULL`, `DENIED_EXIT`, `ERROR` (timeout/alarm).

## Topik MQTT (`korompis/smart-garage/esp32-001/...`)

`rfid`, `obd`, `presence`, `actuator` (ESP32 → gateway) dan `command` (gateway → ESP32).
