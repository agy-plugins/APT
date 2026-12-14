import SwiftUI

public struct NewTaskSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.aptTheme) private var theme

    public let store: MultiHostStore

    @State private var selectedProjectId: String = ""
    @State private var title: String = ""
    @State private var issueRef: String = ""
    @State private var labelsText: String = ""
    @State private var summary: String = ""
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    public init(store: MultiHostStore) {
        self.store = store
    }

    private var controlProjects: [AggregatedProjectItem] {
        store.displayedProjects.filter { $0.hostRole == .control }
    }

    private var selectedItem: AggregatedProjectItem? {
        if let hit = controlProjects.first(where: { $0.id == selectedProjectId }) {
            return hit
        }
        if let activeScope = store.activeScopeKey,
           let activeHostId = store.activeHostId,
           let hit = controlProjects.first(where: { $0.hostId == activeHostId && $0.project.scopeKey == activeScope }) {
            return hit
        }
        return controlProjects.first
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section("目标宿主机与项目") {
                    if controlProjects.isEmpty {
                        Text("暂无具备控制权限的在线项目")
                            .foregroundStyle(theme.textMuted)
                    } else {
                        Picker("目标项目", selection: $selectedProjectId) {
                            ForEach(controlProjects) { item in
                                Text("\(item.hostName) / \(item.project.projectName)")
                                    .tag(item.id)
                            }
                        }
                    }
                }
                .listRowBackground(theme.card)

                Section("任务定义（LS 离线亦可创建）") {
                    TextField("任务标题（必填）", text: $title)
                    TextField("关联 Issue（如 #95）", text: $issueRef)
                    TextField("标签（逗号分隔，如 v3.x, security）", text: $labelsText)
                }
                .listRowBackground(theme.card)

                Section("背景 / 目标说明") {
                    TextEditor(text: $summary)
                        .frame(minHeight: 90)
                        .scrollContentBackground(.hidden)
                }
                .listRowBackground(theme.card)

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(theme.danger)
                            .font(.system(size: 12.5))
                    }
                    .listRowBackground(theme.card)
                }
            }
            .aptThemedListSurface(theme)
            .navigationTitle("新建任务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("创建") {
                        Task { await submit() }
                    }
                    .disabled(isSubmitting || selectedItem == nil || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear {
                if selectedProjectId.isEmpty, let initial = selectedItem {
                    selectedProjectId = initial.id
                }
            }
        }
    }

    private func submit() async {
        guard let target = selectedItem,
              let host = store.hosts.first(where: { $0.id == target.hostId }) else { return }
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }

        let parsedLabels = labelsText
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        do {
            _ = try await store.createTask(
                host: host,
                scopeKey: target.project.scopeKey,
                coordinatorId: target.project.coordinatorId,
                title: title.trimmingCharacters(in: .whitespacesAndNewlines),
                issueRef: issueRef.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : issueRef,
                labels: parsedLabels.isEmpty ? nil : parsedLabels,
                summary: summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : summary
            )
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
