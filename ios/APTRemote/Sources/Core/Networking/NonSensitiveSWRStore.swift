import Foundation

/// 仅持久化非敏感宿主机配置与脱敏元数据快照；严禁落盘 aptr_ 令牌、Cookie 或对话正文
public final class NonSensitiveSWRStore: @unchecked Sendable {
    private let directoryURL: URL
    private let fileManager: FileManager
    private let lock = NSLock()

    public init(directoryURL: URL? = nil, fileManager: FileManager = .default) {
        self.fileManager = fileManager
        if let directoryURL {
            self.directoryURL = directoryURL
        } else {
            let appSupport = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? fileManager.temporaryDirectory
            self.directoryURL = appSupport.appendingPathComponent("APTRemote", isDirectory: true)
        }
    }

    private var hostsFileURL: URL {
        directoryURL.appendingPathComponent("hosts.json", isDirectory: false)
    }

    private var snapshotsFileURL: URL {
        directoryURL.appendingPathComponent("snapshots.json", isDirectory: false)
    }

    public func loadHosts() -> [HostProfile] {
        lock.withLock {
            guard let data = try? Data(contentsOf: hostsFileURL) else { return [] }
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .iso8601
            return (try? decoder.decode([HostProfile].self, from: data)) ?? []
        }
    }

    public func saveHosts(_ hosts: [HostProfile]) {
        lock.withLock {
            ensureDirectory()
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .iso8601
            encoder.outputFormatting = [.sortedKeys]
            guard let data = try? encoder.encode(hosts) else { return }
            assertNoSecrets(in: data)
            try? data.write(to: hostsFileURL, options: [.atomic, .completeFileProtection])
        }
    }

    public func loadSnapshots() -> [UUID: HostRuntimeSnapshot] {
        lock.withLock {
            guard let data = try? Data(contentsOf: snapshotsFileURL) else { return [:] }
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .iso8601
            guard let list = try? decoder.decode([HostRuntimeSnapshot].self, from: data) else {
                return [:]
            }
            return Dictionary(uniqueKeysWithValues: list.map { ($0.hostId, $0) })
        }
    }

    public func saveMetadataSnapshots(_ snapshotsByHostId: [UUID: HostRuntimeSnapshot]) {
        lock.withLock {
            ensureDirectory()
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .iso8601
            encoder.outputFormatting = [.sortedKeys]
            let sorted = snapshotsByHostId.values.sorted { $0.hostId.uuidString < $1.hostId.uuidString }
            guard let data = try? encoder.encode(sorted) else { return }
            assertNoSecrets(in: data)
            try? data.write(to: snapshotsFileURL, options: [.atomic, .completeFileProtection])
        }
    }

    public func clearAll() {
        lock.withLock {
            try? fileManager.removeItem(at: hostsFileURL)
            try? fileManager.removeItem(at: snapshotsFileURL)
        }
    }

    private func ensureDirectory() {
        if !fileManager.fileExists(atPath: directoryURL.path) {
            try? fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
        }
    }

    private func assertNoSecrets(in data: Data) {
        if let text = String(data: data, encoding: .utf8) {
            assert(!text.contains("aptr_"), "NonSensitiveSWRStore must never persist device tokens")
        }
    }
}
