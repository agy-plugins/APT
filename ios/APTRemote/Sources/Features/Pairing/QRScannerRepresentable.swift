import SwiftUI
import UIKit
import Vision
import VisionKit

public struct QRScannerRepresentable: UIViewControllerRepresentable {
    public let onScanned: @MainActor @Sendable (String) -> Void
    public let onUnavailable: @MainActor @Sendable (String) -> Void

    public init(
        onScanned: @escaping @MainActor @Sendable (String) -> Void,
        onUnavailable: @escaping @MainActor @Sendable (String) -> Void
    ) {
        self.onScanned = onScanned
        self.onUnavailable = onUnavailable
    }

    public static var isCameraScannerSupported: Bool {
        DataScannerViewController.isSupported && DataScannerViewController.isAvailable
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(onScanned: onScanned)
    }

    public func makeUIViewController(context: Context) -> UIViewController {
        guard Self.isCameraScannerSupported else {
            let fallbackVC = UIViewController()
            fallbackVC.view.backgroundColor = .clear
            let callback = onUnavailable
            Task { @MainActor in
                callback("当前设备或模拟器不支持实时相机扫码，请粘贴配对 JSON/链接或使用 8 位短码。")
            }
            return fallbackVC
        }

        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            recognizesMultipleItems: false,
            isHighFrameRateTrackingEnabled: false,
            isPinchToZoomEnabled: true,
            isGuidanceEnabled: true,
            isHighlightingEnabled: true
        )
        scanner.delegate = context.coordinator
        try? scanner.startScanning()
        return scanner
    }

    public func updateUIViewController(_ uiViewController: UIViewController, context: Context) {
        if let scanner = uiViewController as? DataScannerViewController, !scanner.isScanning {
            try? scanner.startScanning()
        }
    }

    public static func dismantleUIViewController(_ uiViewController: UIViewController, coordinator: Coordinator) {
        if let scanner = uiViewController as? DataScannerViewController {
            scanner.stopScanning()
        }
    }

    @MainActor
    public final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private let onScanned: @MainActor @Sendable (String) -> Void
        private var hasEmitted = false

        init(onScanned: @escaping @MainActor @Sendable (String) -> Void) {
            self.onScanned = onScanned
        }

        public func dataScanner(
            _ dataScanner: DataScannerViewController,
            didAdd addedItems: [RecognizedItem],
            allItems: [RecognizedItem]
        ) {
            guard !hasEmitted else { return }
            for item in addedItems {
                if case .barcode(let barcode) = item,
                   let payload = barcode.payloadStringValue,
                   !payload.isEmpty {
                    hasEmitted = true
                    dataScanner.stopScanning()
                    let generator = UINotificationFeedbackGenerator()
                    generator.notificationOccurred(.success)
                    onScanned(payload)
                    break
                }
            }
        }
    }
}
