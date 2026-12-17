import PDFKit
import QuickLook
import SwiftUI

public struct StreamingPDFView: UIViewRepresentable {
    public let data: Data

    public init(data: Data) {
        self.data = data
    }

    public func makeCoordinator() -> PDFCoordinator {
        PDFCoordinator()
    }

    public func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.backgroundColor = .clear
        view.isOpaque = false
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        context.coordinator.lastLoadedData = data
        view.document = PDFDocument(data: data)
        return view
    }

    public func updateUIView(_ uiView: PDFView, context: Context) {
        if context.coordinator.lastLoadedData != data || uiView.document == nil {
            context.coordinator.lastLoadedData = data
            uiView.document = PDFDocument(data: data)
        }
    }

    @MainActor
    public final class PDFCoordinator {
        var lastLoadedData: Data?
    }
}

public struct QuickLookStreamView: UIViewControllerRepresentable {
    public let fileURL: URL

    public init(fileURL: URL) {
        self.fileURL = fileURL
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(fileURL: fileURL)
    }

    public func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    public func updateUIViewController(_ uiViewController: QLPreviewController, context: Context) {}

    public static func dismantleUIViewController(_ uiViewController: QLPreviewController, coordinator: Coordinator) {
        let parentDir = coordinator.fileURL.deletingLastPathComponent()
        try? FileManager.default.removeItem(at: parentDir)
    }

    public final class Coordinator: NSObject, QLPreviewControllerDataSource, Sendable {
        let fileURL: URL

        init(fileURL: URL) {
            self.fileURL = fileURL
        }

        nonisolated public func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
            1
        }

        nonisolated public func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
            fileURL as NSURL
        }
    }
}
