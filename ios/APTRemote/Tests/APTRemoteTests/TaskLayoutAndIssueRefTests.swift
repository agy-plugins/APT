import SwiftUI
import UIKit
import XCTest
@testable import APTRemote

@MainActor
final class TaskLayoutAndIssueRefTests: XCTestCase {
    // MARK: - 1. TaskIssueRefFormatter 全分支与 https:// 安全校验

    func testIssueRefFormatterTAPDGitHubGenericAndDangerousSchemes() throws {
        // 1. 空白与控制字符清洗
        XCTAssertEqual(
            TaskIssueRefFormatter.format("   \0\n\t\r\u{1F}\u{7F}  "),
            FormattedIssueRef(displayText: "", externalURL: nil)
        )

        // 2. TAPD 需求/缺陷/任务长 URL 智能精简为 TAPD-<末7位ID> 并保留完整 externalURL
        let tapdStoryRaw = "https://www.tapd.cn/52721188/prong/stories/view/1152721188001009041?from=copy"
        let tapdStoryRes = TaskIssueRefFormatter.format("  \(tapdStoryRaw)\n")
        XCTAssertEqual(tapdStoryRes.displayText, "TAPD-1009041")
        XCTAssertEqual(tapdStoryRes.externalURL, try XCTUnwrap(URL(string: tapdStoryRaw)))

        let tapdBugDetailRaw = "https://tapd.cn/tapd_fe/52721188/bug/detail/1152721188001008322"
        let tapdBugDetailRes = TaskIssueRefFormatter.format(tapdBugDetailRaw)
        XCTAssertEqual(tapdBugDetailRes.displayText, "TAPD-1008322")
        XCTAssertEqual(tapdBugDetailRes.externalURL, try XCTUnwrap(URL(string: tapdBugDetailRaw)))

        let tapdTaskShortRaw = "https://www.tapd.cn/52721188/prong/tasks/view/1009056"
        let tapdTaskShortRes = TaskIssueRefFormatter.format(tapdTaskShortRaw)
        XCTAssertEqual(tapdTaskShortRes.displayText, "TAPD-1009056")
        XCTAssertEqual(tapdTaskShortRes.externalURL, try XCTUnwrap(URL(string: tapdTaskShortRaw)))

        let tapdDetailShortRaw = "https://www.tapd.cn/52721188/prong/stories/detail/42"
        let tapdDetailShortRes = TaskIssueRefFormatter.format(tapdDetailShortRaw)
        XCTAssertEqual(tapdDetailShortRes.displayText, "TAPD-42")
        XCTAssertEqual(tapdDetailShortRes.externalURL, try XCTUnwrap(URL(string: tapdDetailShortRaw)))

        // 3. GitHub Issue / PR 精简为 owner/repo#num
        let ghIssueRaw = "https://github.com/octocat/hello-world/issues/128"
        let ghIssueRes = TaskIssueRefFormatter.format(ghIssueRaw)
        XCTAssertEqual(ghIssueRes.displayText, "octocat/hello-world#128")
        XCTAssertEqual(ghIssueRes.externalURL, try XCTUnwrap(URL(string: ghIssueRaw)))

        let ghPrRaw = "https://www.github.com/openai/codex/pull/999/files"
        let ghPrRes = TaskIssueRefFormatter.format(ghPrRaw)
        XCTAssertEqual(ghPrRes.displayText, "openai/codex#999")
        XCTAssertEqual(ghPrRes.externalURL, try XCTUnwrap(URL(string: ghPrRaw)))

        let ghUpperRaw = "https://GITHUB.COM/Octocat/Hello-World/issues/128/?tab=1#top"
        let ghUpperRes = TaskIssueRefFormatter.format(ghUpperRaw)
        XCTAssertEqual(ghUpperRes.displayText, "Octocat/Hello-World#128")
        XCTAssertEqual(ghUpperRes.externalURL, try XCTUnwrap(URL(string: ghUpperRaw)))

        // 4. 其他合法 https:// URL：剥离 https:// 与可选 www.，去除末尾 /
        let genericRaw = "https://www.linear.app/acme-team/issue/ENG-42/long-slug-title/"
        let genericRes = TaskIssueRefFormatter.format(genericRaw)
        XCTAssertEqual(genericRes.displayText, "linear.app/acme-team/issue/ENG-42/long-slug-title")
        XCTAssertEqual(genericRes.externalURL, try XCTUnwrap(URL(string: genericRaw)))

        let rootOnlyRaw = "https://www.example.com/"
        let rootOnlyRes = TaskIssueRefFormatter.format(rootOnlyRaw)
        XCTAssertEqual(rootOnlyRes.displayText, "example.com")
        XCTAssertEqual(rootOnlyRes.externalURL, try XCTUnwrap(URL(string: rootOnlyRaw)))

        // 5. 普通非 URL 短标识原样保留且 externalURL == nil
        XCTAssertEqual(
            TaskIssueRefFormatter.format("TAPD-1008322"),
            FormattedIssueRef(displayText: "TAPD-1008322", externalURL: nil)
        )
        XCTAssertEqual(
            TaskIssueRefFormatter.format("#95"),
            FormattedIssueRef(displayText: "#95", externalURL: nil)
        )
        XCTAssertEqual(
            TaskIssueRefFormatter.format("JIRA-42"),
            FormattedIssueRef(displayText: "JIRA-42", externalURL: nil)
        )

        // 6. 危险协议与非 https / 含凭据 / 非法 host 一律拒绝生成 externalURL
        let unsafeCandidates = [
            "javascript:alert(1)",
            "JaVaScRiPt:alert(document.cookie)",
            "java\nscript:alert(1)",
            "file:///etc/passwd",
            "FILE://C:/Windows/System32",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "about:blank",
            "http://www.tapd.cn/52721188/prong/stories/view/1008322",
            "http://github.com/octocat/hello-world/issues/1",
            "https://user:secret@github.com/octocat/hello-world/issues/1",
            "https://@example.com/path",
            "https:///missing-host/path",
            "https://example.com/has space/path",
        ]
        for unsafe in unsafeCandidates {
            let formatted = TaskIssueRefFormatter.format(unsafe)
            XCTAssertNil(formatted.externalURL, "Unsafe issueRef must not produce externalURL: \(unsafe)")
        }
    }

    // MARK: - 2. UIHostingController.sizeThatFits 视口防溢出真测量（393pt / 375pt）

    func testTaskCardAndMixedListNeverOverflow393And375Viewports() throws {
        let hostId = UUID()
        let longTapdURL = "https://www.tapd.cn/52721188/prong/stories/view/1152721188001009041?workspace=52721188&payload="
            + String(repeating: "a", count: 120)
        XCTAssertGreaterThanOrEqual(longTapdURL.count, 200)

        let longGenericURL = "https://engineering-portal.internal.example.com/workspaces/antigravity/projects/mobile/issues/"
            + String(repeating: "segment/", count: 16)
        XCTAssertGreaterThanOrEqual(longGenericURL.count, 200)

        let longUnbrokenTitle = String(repeating: "SuperLongUnbrokenEnglishTaskTitleToken", count: 5)
        let longHostName = "Company-MacStudio-Ultra-Workstation-2026-Host"

        let threadLong = TaskThreadRefDTO(
            threadId: "thr-1221",
            localId: "thr-1221",
            title: String(repeating: "UnbrokenThreadTitleToken", count: 6),
            engine: "antigravity",
            runState: "RUN_STATE_RUNNING",
            branch: "thread/thr-1221-tsk-097-ios-app-very-long-branch-name"
        )

        let task016 = AggregatedTaskItem(
            hostId: hostId,
            hostName: longHostName,
            hostRole: .control,
            lsOnline: true,
            task: RemoteTaskDTO(
                taskKey: "tsk-016",
                localId: "tsk-016",
                scopeKey: "/repo/apt",
                coordinatorId: "coord-1",
                projectName: "antigravity-project-threads",
                title: "正常宽度兄弟任务卡片：不得被 tsk-031 右推偏移",
                status: .active,
                issueRef: "TAPD-1008322",
                labels: ["ios", "bugfix"],
                roadmapSummary: TaskRoadmapSummaryDTO(done: 2, total: 4, nextTodo: "验证视口零横向溢出"),
                threads: [threadLong]
            )
        )

        let task031 = AggregatedTaskItem(
            hostId: hostId,
            hostName: longHostName,
            hostRole: .control,
            lsOnline: true,
            task: RemoteTaskDTO(
                taskKey: "tsk-031",
                localId: "tsk-031",
                scopeKey: "/repo/apt",
                coordinatorId: "coord-1",
                projectName: "antigravity-project-threads",
                title: longUnbrokenTitle,
                status: .blocked,
                issueRef: longTapdURL,
                labels: ["p0", "ui-layout", "swift63"],
                roadmapSummary: TaskRoadmapSummaryDTO(done: 1, total: 4, nextTodo: "移除无界 fixedSize 并补齐测试"),
                threads: [threadLong]
            )
        )

        let task033 = AggregatedTaskItem(
            hostId: hostId,
            hostName: longHostName,
            hostRole: .control,
            lsOnline: true,
            task: RemoteTaskDTO(
                taskKey: "tsk-033",
                localId: "tsk-033",
                scopeKey: "/repo/apt",
                coordinatorId: "coord-1",
                projectName: "antigravity-project-threads",
                title: "通用超长 HTTPS issueRef 卡片：验证胶囊 middle 省略不顶破顶行",
                status: .completed,
                issueRef: longGenericURL,
                roadmapSummary: TaskRoadmapSummaryDTO(done: 3, total: 3)
            )
        )

        let task034ShortHost = AggregatedTaskItem(
            hostId: hostId,
            hostName: "公司",
            hostRole: .control,
            lsOnline: true,
            task: task033.task
        )

        // 393pt 视口内边距 16pt*2 -> 内容宽 361pt；375pt 视口内边距 16pt*2 -> 内容宽 343pt
        for contentWidth in [CGFloat(361), CGFloat(343)] {
            let card31Size = measureHostedSize(
                TaskCardView(
                    item: task031,
                    showsHostBadge: true,
                    onOpenTask: {},
                    onAdvanceNextTodo: { _ in },
                    onOpenThread: { _ in }
                ),
                targetWidth: contentWidth
            )
            XCTAssertGreaterThan(card31Size.width, 100)
            XCTAssertGreaterThan(card31Size.height, 40)
            XCTAssertLessThanOrEqual(
                card31Size.width,
                contentWidth + 0.5,
                "tsk-031 card overflowed contentWidth \(contentWidth): measured \(card31Size.width)"
            )

            let card33Size = measureHostedSize(
                TaskCardView(
                    item: task033,
                    showsHostBadge: true,
                    onOpenTask: {},
                    onAdvanceNextTodo: { _ in },
                    onOpenThread: { _ in }
                ),
                targetWidth: contentWidth
            )
            XCTAssertLessThanOrEqual(
                card33Size.width,
                contentWidth + 0.5,
                "Generic long URL card overflowed contentWidth \(contentWidth): measured \(card33Size.width)"
            )

            let card34ShortHostSize = measureHostedSize(
                TaskCardView(
                    item: task034ShortHost,
                    showsHostBadge: true,
                    onOpenTask: {},
                    onAdvanceNextTodo: { _ in },
                    onOpenThread: { _ in }
                ),
                targetWidth: contentWidth
            )
            XCTAssertLessThanOrEqual(
                card34ShortHostSize.width,
                contentWidth + 0.5,
                "Short-host generic long URL card overflowed contentWidth \(contentWidth): measured \(card34ShortHostSize.width)"
            )

            let mixedList = VStack(alignment: .leading, spacing: 0) {
                TaskCardView(
                    item: task016,
                    showsHostBadge: true,
                    onOpenTask: {},
                    onAdvanceNextTodo: { _ in },
                    onOpenThread: { _ in }
                )
                APTHairlineDivider()
                TaskCardView(
                    item: task031,
                    showsHostBadge: true,
                    onOpenTask: {},
                    onAdvanceNextTodo: { _ in },
                    onOpenThread: { _ in }
                )
                APTHairlineDivider()
                TaskCardView(
                    item: task033,
                    showsHostBadge: true,
                    onOpenTask: {},
                    onAdvanceNextTodo: { _ in },
                    onOpenThread: { _ in }
                )
            }
            let mixedSize = measureHostedSize(mixedList, targetWidth: contentWidth)
            XCTAssertGreaterThan(mixedSize.height, 120)
            XCTAssertLessThanOrEqual(
                mixedSize.width,
                contentWidth + 0.5,
                "Mixed 3-card list overflowed contentWidth \(contentWidth): measured \(mixedSize.width)"
            )
        }
    }

    func testDecisionTriageCardWithExtremeLongIdNeverOverflowsViewports() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("apt-decision-layout-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let suiteName = "apt.decision.layout.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let cache = NonSensitiveSWRStore(directoryURL: tempDir)
        let host = HostProfile(
            id: UUID(),
            name: "Company-Workstation-Super-Long-Host-Name",
            origin: "https://workstation.tailnet.ts.net",
            role: .control,
            deviceId: "d1"
        )
        cache.saveHosts([host])

        let store = MultiHostStore(
            client: MockAPTRemoteClient(),
            tokenVault: InMemoryTokenVault(),
            cacheStore: cache,
            userDefaults: defaults
        )
        store.hydrateFromSWR()
        store.showAllHostsSummary = true

        let extremeDecisionId = "dec-" + String(repeating: "very-long-identifier-", count: 6)
        let decision = RemoteDecisionDTO(
            id: extremeDecisionId,
            source: "explicit",
            threadId: "thr-1221",
            threadLocalId: "thr-1221",
            branch: "thread/thr-1221-tsk-097-ios-app",
            aheadCount: 2,
            title: String(repeating: "UnbrokenDecisionTitleToken", count: 5),
            summary: "验证 DecisionTriageCardView 去掉无界 fixedSize 后在窄屏内稳态收缩。",
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            projectName: "antigravity-project-threads-super-long-name",
            lsOnline: true,
            canMutate: true,
            canDismiss: true,
            canSendToCoordinator: true,
            options: [
                DecisionOptionDTO(
                    id: "opt_merge",
                    label: "合入 dev 并触发 CI 验证",
                    action: "send_coordinator",
                    style: "primary"
                ),
            ]
        )
        let item = AggregatedDecisionItem(
            hostId: host.id,
            hostName: host.name,
            hostRole: .control,
            decision: decision
        )

        for contentWidth in [CGFloat(361), CGFloat(343)] {
            store.showAllHostsSummary = true
            let measuredAllHosts = measureHostedSize(
                DecisionTriageCardView(item: item, store: store, onInspectChat: {}),
                targetWidth: contentWidth
            )
            XCTAssertGreaterThan(measuredAllHosts.height, 60)
            XCTAssertLessThanOrEqual(
                measuredAllHosts.width,
                contentWidth + 0.5,
                "DecisionTriageCardView (all-hosts) overflowed contentWidth \(contentWidth): measured \(measuredAllHosts.width)"
            )

            store.showAllHostsSummary = false
            let measuredSingleHost = measureHostedSize(
                DecisionTriageCardView(item: item, store: store, onInspectChat: {}),
                targetWidth: contentWidth
            )
            XCTAssertGreaterThan(measuredSingleHost.height, 60)
            XCTAssertLessThanOrEqual(
                measuredSingleHost.width,
                contentWidth + 0.5,
                "DecisionTriageCardView (single-host) overflowed contentWidth \(contentWidth): measured \(measuredSingleHost.width)"
            )
        }
    }

    // MARK: - 3. APTHostProjectFilterBar 哑光语义色板、浅色强边界辨识度与窄屏防溢出

    func testMatteHostProjectFilterBarContrastLightStrongBorderAndLongNameBoundedWidth() throws {
        for (name, palette) in APTThemePalette.allVerifiedPalettes {
            XCTAssertEqual(
                APTHostProjectFilterBar.usesStrongBorder(for: palette),
                !palette.isDark,
                "Light themes must enable strongBorder on APTHostProjectFilterBar (\(name))"
            )

            let primaryRatio = try XCTUnwrap(
                APTContrastMath.contrastRatio(hexA: palette.textPrimaryHex, hexB: palette.cardHex),
                "Invalid textPrimary/card hex pair in \(name)"
            )
            XCTAssertGreaterThanOrEqual(
                primaryRatio,
                4.5,
                "APTHostProjectFilterBar textPrimary on card failed WCAG AA in \(name): \(primaryRatio)"
            )

            let mutedRatio = try XCTUnwrap(
                APTContrastMath.contrastRatio(hexA: palette.textMutedHex, hexB: palette.cardHex),
                "Invalid textMuted/card hex pair in \(name)"
            )
            XCTAssertGreaterThanOrEqual(
                mutedRatio,
                4.5,
                "APTHostProjectFilterBar textMuted on card failed WCAG AA in \(name): \(mutedRatio)"
            )
        }

        // 验证浅色模式 strongBorder 在胶囊 card 与画布 canvas 边界处满足 >= 1.25:1 可辨识对比度
        let adaptiveLight = APTThemePreset.systemAdaptive.palette(for: .light)
        let adaptiveLightBorderRatio = try XCTUnwrap(
            APTContrastMath.contrastRatioOnTintedSurface(
                foregroundHex: adaptiveLight.canvasHex,
                tintHex: "#0F172A",
                tintAlpha: 0.14,
                baseBackgroundHex: adaptiveLight.cardHex
            )
        )
        XCTAssertGreaterThanOrEqual(adaptiveLightBorderRatio, 1.25)

        let t3Light = APTThemePreset.t3Light.palette
        let t3LightBorderRatio = try XCTUnwrap(
            APTContrastMath.contrastRatioOnTintedSurface(
                foregroundHex: t3Light.canvasHex,
                tintHex: "#18181B",
                tintAlpha: 0.18,
                baseBackgroundHex: t3Light.cardHex
            )
        )
        XCTAssertGreaterThanOrEqual(t3LightBorderRatio, 1.25)

        let longHostName = "Company-Workstation-Ultra-Long-Hostname-2026-MacStudio"
        let longProjectName = "antigravity-project-threads-super-long-repository-name"
        let bar = APTHostProjectFilterBar(
            hostLabel: longHostName,
            hostStatus: .online,
            isHostPulsing: true,
            projects: [
                APTHostProjectFilterOption(scopeKey: "/repo/long", projectName: longProjectName),
                APTHostProjectFilterOption(scopeKey: "/repo/short", projectName: "APT"),
            ],
            selectedProjectScopeFilter: .constant("/repo/long"),
            onTapHostSwitcher: {}
        )

        for palette in [APTThemePreset.t3Dark.palette, adaptiveLight, t3Light] {
            for contentWidth in [CGFloat(361), CGFloat(343)] {
                let measured = measureHostedSize(bar, targetWidth: contentWidth, theme: palette)
                XCTAssertGreaterThanOrEqual(measured.height, 44.0)
                XCTAssertLessThanOrEqual(
                    measured.width,
                    contentWidth + 0.5,
                    "APTHostProjectFilterBar (\(palette.preset.rawValue)) overflowed contentWidth \(contentWidth): measured \(measured.width)"
                )
            }
        }
    }

    func testHostStatusRowAndThreadInboxRowNarrowViewportBounds() throws {
        let host = HostProfile(
            id: UUID(),
            name: "Company-MacStudio-Ultra-Workstation-2026",
            origin: "https://company-macstudio-very-long-tailnet-hostname.tail12345.ts.net:8443",
            role: .readonly,
            deviceId: "dev-1"
        )
        let snapshot = HostRuntimeSnapshot(
            hostId: host.id,
            hostName: host.name,
            status: .lsOffline,
            lsOnline: false,
            apiRevision: 47,
            role: .readonly,
            latencyMs: 128,
            projectCount: 12,
            pendingDecisionCount: 2,
            projects: []
        )
        let projectSummary = ProjectSummaryDTO(
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            projectName: "antigravity-project-threads-super-long-repository-name",
            defaultBranch: "thread/thr-1221-tsk-097-ios-app",
            updatedAt: "2026-12-23T07:00:00Z",
            activeThreadCount: 4,
            runningThreadCount: 2,
            openTodoCount: 3
        )
        let inboxItem = AggregatedProjectItem(
            hostId: host.id,
            hostName: host.name,
            hostRole: .readonly,
            lsOnline: false,
            project: projectSummary
        )

        for contentWidth in [CGFloat(361), CGFloat(343)] {
            let hostRowSize = measureHostedSize(
                HostStatusRow(host: host, snapshot: snapshot, isActive: true),
                targetWidth: contentWidth
            )
            XCTAssertGreaterThan(hostRowSize.height, 40)
            XCTAssertLessThanOrEqual(
                hostRowSize.width,
                contentWidth + 0.5,
                "HostStatusRow overflowed contentWidth \(contentWidth): measured \(hostRowSize.width)"
            )

            let inboxRowSize = measureHostedSize(
                ThreadInboxRowView(item: inboxItem, showsHostSubtitle: true),
                targetWidth: contentWidth
            )
            XCTAssertGreaterThan(inboxRowSize.height, 40)
            XCTAssertLessThanOrEqual(
                inboxRowSize.width,
                contentWidth + 0.5,
                "ThreadInboxRowView overflowed contentWidth \(contentWidth): measured \(inboxRowSize.width)"
            )
        }
    }

    private func measureHostedSize<V: View>(
        _ view: V,
        targetWidth: CGFloat,
        theme: APTThemePalette = APTThemePreset.t3Dark.palette
    ) -> CGSize {
        let root = view.environment(\.aptTheme, theme)
        let controller = UIHostingController(rootView: root)
        controller.view.bounds = CGRect(x: 0, y: 0, width: targetWidth, height: 2_000)
        controller.view.setNeedsLayout()
        controller.view.layoutIfNeeded()
        return controller.sizeThatFits(
            in: CGSize(width: targetWidth, height: UIView.layoutFittingExpandedSize.height)
        )
    }
}
