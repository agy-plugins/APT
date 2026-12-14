import SwiftUI

public struct DispatchThreadSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.aptTheme) private var theme

    public let host: HostProfile
    public let context: DispatchSheetContext
    public let lsOnline: Bool
    public let store: MultiHostStore

    @State private var title: String = ""
    @State private var prompt: String = ""
    @State private var mode: ThreadDispatchMode = .worktree
    @State private var createWorktree: Bool = true
    @State private var useDefaultEngine: Bool = true
    @State private var selectedEngine: ExecutionEngine = .codex
    @State private var branch: String = ""
    @State private var baseRef: String = ""
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    public init(
        host: HostProfile,
        context: DispatchSheetContext,
        lsOnline: Bool,
        store: MultiHostStore
    ) {
        self.host = host
        self.context = context
        self.lsOnline = lsOnline
        self.store = store
    }

    public var body: some View {
        NavigationStack {
            Form {
                Section("目标范围") {
                    LabeledContent("宿主机", value: host.name)
                    LabeledContent("项目", value: context.projectName)
                    if let taskId = context.taskId, !taskId.isEmpty {
                        LabeledContent("自动关联任务") {
                            APTStatusPill(taskId, tone: .accent, isMonospaced: true)
                        }
                    }
                }
                .listRowBackground(theme.card)

                if !lsOnline {
                    Section {
                        LSOfflineBanner(
                            hostName: host.name,
                            detail: "Antigravity 引擎离线时不可用（503 LS_OFFLINE）；您仍可显式选择 Codex CLI 或 Claude Code 派发独立工作线程。"
                        )
                    }
                    .listRowBackground(theme.card)
                }

                Section("线程参数") {
                    TextField("线程标题（必填）", text: $title)
                    Picker("执行模式", selection: $mode) {
                        ForEach(ThreadDispatchMode.allCases) { m in
                            Text(m.displayName).tag(m)
                        }
                    }
                    .onChange(of: mode) { _, newValue in
                        createWorktree = newValue.defaultCreateWorktree
                    }

                    Toggle("创建隔离 Git Worktree", isOn: $createWorktree)

                    Toggle("交由宿主机模式默认引擎", isOn: $useDefaultEngine)
                    if !useDefaultEngine {
                        Picker("指定执行引擎", selection: $selectedEngine) {
                            ForEach(ExecutionEngine.allCases) { eng in
                                Text(eng == .antigravity && !lsOnline ? "\(eng.displayName)（LS 离线）" : eng.displayName)
                                    .tag(eng)
                            }
                        }
                    }
                }
                .listRowBackground(theme.card)

                Section("Git 分支（可选）") {
                    TextField("指定分支名（留空自动生成）", text: $branch)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("基准引用 baseRef（如 dev / main）", text: $baseRef)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                .listRowBackground(theme.card)

                Section("任务提示词（必填）") {
                    TextEditor(text: $prompt)
                        .frame(minHeight: 110)
                        .scrollContentBackground(.hidden)
                }
                .listRowBackground(theme.card)

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.system(size: 12.5))
                            .foregroundStyle(theme.danger)
                    }
                    .listRowBackground(theme.card)
                }
            }
            .aptThemedListSurface(theme)
            .navigationTitle("派发工作线程")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("派发") {
                        Task { await submit() }
                    }
                    .disabled(
                        isSubmitting
                            || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || (!useDefaultEngine && selectedEngine == .antigravity && !lsOnline)
                    )
                }
            }
            .onAppear {
                if !lsOnline {
                    useDefaultEngine = false
                    selectedEngine = .codex
                }
            }
        }
    }

    private func submit() async {
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }

        let req = DispatchThreadRequest(
            coordinatorId: context.coordinatorId,
            workspaceKey: context.scopeKey,
            title: title.trimmingCharacters(in: .whitespacesAndNewlines),
            taskPrompt: prompt.trimmingCharacters(in: .whitespacesAndNewlines),
            threadType: mode,
            createWorktree: createWorktree,
            engine: useDefaultEngine ? nil : selectedEngine,
            taskId: context.taskId,
            branch: branch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : branch.trimmingCharacters(in: .whitespacesAndNewlines),
            baseRef: baseRef.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : baseRef.trimmingCharacters(in: .whitespacesAndNewlines)
        )

        do {
            _ = try await store.dispatchThread(host: host, request: req)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
