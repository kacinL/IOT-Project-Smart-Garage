// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title GarageLog
/// @notice Log kejadian Smart Garage: kode EPC mobil, timestamp, dan jumlah kendaraan.
///         Hanya gateway (owner) yang boleh menulis. Data tidak bisa diubah (append-only).
contract GarageLog {
    enum EventType {
        ENTRY_APPROVED,      // 0 izin masuk diberikan, pintu dibuka (jumlah tidak berubah)
        ENTRY,               // 1 mobil sudah di dalam, pintu tutup (jumlah +1)
        EXIT_APPROVED,       // 2 izin keluar diberikan, pintu dibuka (jumlah tidak berubah)
        EXIT,                // 3 mobil sudah di luar, pintu tutup (jumlah -1)
        DENIED_UNREGISTERED, // 4 tag/kendaraan tidak terdaftar
        DENIED_FULL,         // 5 garasi penuh
        DENIED_EXIT,         // 6 permintaan keluar ditolak
        ERROR                // 7 error/timeout (alarm)
    }

    struct Record {
        string epc;
        EventType eventType;
        string detail;
        uint256 timestamp;
        uint256 vehicleCount; // jumlah kendaraan SETELAH event ini
        bytes32 dataHash;     // SHA-256 dari pesan MQTT asli yang memicu event ini
    }

    address public owner;
    uint256 public immutable capacity;
    uint256 public vehicleCount;
    Record[] private records;

    event GarageEvent(
        uint256 indexed index,
        string epc,
        EventType eventType,
        string detail,
        uint256 timestamp,
        uint256 vehicleCount,
        bytes32 dataHash
    );

    modifier onlyOwner() {
        require(msg.sender == owner, "Not owner");
        _;
    }

    constructor(uint256 _capacity) {
        require(_capacity > 0, "capacity must be > 0");
        owner = msg.sender;
        capacity = _capacity;
    }

    function logEvent(
        string calldata epc,
        EventType eventType,
        string calldata detail,
        bytes32 dataHash
    ) external onlyOwner returns (uint256 index) {
        if (eventType == EventType.ENTRY) {
            require(vehicleCount < capacity, "Garage full");
            vehicleCount += 1;
        } else if (eventType == EventType.EXIT) {
            require(vehicleCount > 0, "Garage empty");
            vehicleCount -= 1;
        }

        index = records.length;
        records.push(Record(epc, eventType, detail, block.timestamp, vehicleCount, dataHash));
        emit GarageEvent(index, epc, eventType, detail, block.timestamp, vehicleCount, dataHash);
    }

    function getRecord(uint256 index)
        external
        view
        returns (string memory, uint8, string memory, uint256, uint256, bytes32)
    {
        require(index < records.length, "Index out of range");
        Record storage r = records[index];
        return (r.epc, uint8(r.eventType), r.detail, r.timestamp, r.vehicleCount, r.dataHash);
    }

    function getCount() external view returns (uint256) {
        return records.length;
    }

    function isFull() external view returns (bool) {
        return vehicleCount >= capacity;
    }
}
